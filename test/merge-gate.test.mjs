import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyWatchState, dedupeCheckRuns, dedupeStatuses, evaluateMergeGate } from '../skills/jsk-pr/scripts/merge-gate.mjs'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const script = join(rootDir, 'skills/jsk-pr/scripts/merge-gate.mjs')

const BASE = '1111111111111111111111111111111111111111'
const HEAD = '2222222222222222222222222222222222222222'
const MERGE = '3333333333333333333333333333333333333333'
const TREE = '4444444444444444444444444444444444444444'

test('merge-gate discovers a GitHub remote without origin and prefers a GitHub origin', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'jsk-merge-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
  }
  git('init')
  git('remote', 'add', 'github', 'git@github.com:org/project.git')
  writeFileSync(join(cwd, 'gh'), '#!/bin/sh\necho "$2" >&2\nexit 1\n', { mode: 0o755 })
  const firstRequest = () => spawnSync(process.execPath, [script, '42', '--remote-only'], {
    cwd, encoding: 'utf8', env: { ...process.env, PATH: cwd + ':' + process.env.PATH }
  }).stderr
  assert.match(firstRequest(), /repos\/org\/project\/pulls\/42/)
  git('remote', 'add', 'origin', 'https://github.com/org/primary.git')
  assert.match(firstRequest(), /repos\/org\/primary\/pulls\/42/)
})

function makeSnapshot(overrides = {}) {
  return {
    pr: {
      number: 1279,
      state: 'open',
      draft: false,
      mergeable: true,
      base: { ref: 'main', sha: BASE },
      head: { sha: HEAD },
      merge_commit_sha: MERGE,
      ...overrides.pr
    },
    remoteBaseSha: BASE,
    localHead: HEAD,
    dirty: false,
    remoteOnly: false,
    mergeCommit: {
      sha: MERGE,
      parents: [{ sha: BASE }, { sha: HEAD }],
      commit: { tree: { sha: TREE } }
    },
    checkRuns: [
      { id: 1, name: 'ci/build', status: 'completed', conclusion: 'success', started_at: '2026-12-29T01:00:00Z' }
    ],
    statuses: [
      { id: 10, context: 'review/gate', state: 'success', updated_at: '2026-12-29T01:05:00Z' }
    ],
    requiredChecks: [],
    ...overrides
  }
}

test('passes when PR is open, aligned, zero base drift, exact 2-parent merge tree and checks are green', () => {
  const res = evaluateMergeGate(makeSnapshot({ requiredChecks: ['ci/build', 'review/gate'] }))
  assert.equal(res.ok, true)
  assert.deepEqual(res.blocks, [])
  assert.equal(res.treeSha, TREE)
  assert.equal(res.mergeCommand, `gh pr merge 1279 --match-head-commit ${HEAD}`)
  assert.equal(res.checks.passedRuns, 1)
  assert.equal(res.checks.passedStatuses, 1)
})

test('blocks closed and draft PRs', () => {
  const closed = evaluateMergeGate(makeSnapshot({ pr: { number: 1, state: 'closed', draft: false, mergeable: true, base: { ref: 'main', sha: BASE }, head: { sha: HEAD }, merge_commit_sha: MERGE } }))
  assert.equal(closed.ok, false)
  assert.match(closed.blocks.join('\n'), /closed/)

  const draft = evaluateMergeGate(makeSnapshot({ pr: { number: 1, state: 'open', draft: true, mergeable: true, base: { ref: 'main', sha: BASE }, head: { sha: HEAD }, merge_commit_sha: MERGE } }))
  assert.equal(draft.ok, false)
  assert.match(draft.blocks.join('\n'), /Draft/)
})

test('blocks dirty worktree and mismatched local HEAD unless --remote-only', () => {
  const dirty = evaluateMergeGate(makeSnapshot({ dirty: true }))
  assert.equal(dirty.ok, false)
  assert.match(dirty.blocks.join('\n'), /未提交变更/)

  const mismatch = evaluateMergeGate(makeSnapshot({ localHead: '9999999999999999999999999999999999999999' }))
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.blocks.join('\n'), /本地 HEAD/)

  const remoteOk = evaluateMergeGate(makeSnapshot({ dirty: true, localHead: null, remoteOnly: true }))
  assert.equal(remoteOk.ok, true)
})

test('blocks base drift and invalid mergeable or parent topology', () => {
  const drift = evaluateMergeGate(makeSnapshot({ remoteBaseSha: '5555555555555555555555555555555555555555' }))
  assert.equal(drift.ok, false)
  assert.match(drift.blocks.join('\n'), /已推进/)

  const pendingMerge = evaluateMergeGate(makeSnapshot({ pr: { number: 1, state: 'open', draft: false, mergeable: null, base: { ref: 'main', sha: BASE }, head: { sha: HEAD }, merge_commit_sha: MERGE } }))
  assert.equal(pendingMerge.ok, false)
  assert.match(pendingMerge.blocks.join('\n'), /正在计算合并树/)

  const conflict = evaluateMergeGate(makeSnapshot({ pr: { number: 1, state: 'open', draft: false, mergeable: false, base: { ref: 'main', sha: BASE }, head: { sha: HEAD }, merge_commit_sha: MERGE } }))
  assert.equal(conflict.ok, false)
  assert.match(conflict.blocks.join('\n'), /合并冲突/)

  const singleParent = evaluateMergeGate(makeSnapshot({ mergeCommit: { parents: [{ sha: HEAD }] } }))
  assert.equal(singleParent.ok, false)
  assert.match(singleParent.blocks.join('\n'), /双父校验失败/)

  const wrongParent = evaluateMergeGate(makeSnapshot({ mergeCommit: { parents: [{ sha: HEAD }, { sha: BASE }] } }))
  assert.equal(wrongParent.ok, false)
  assert.match(wrongParent.blocks.join('\n'), /双父校验失败/)
})

test('blocks in-progress, queued, failed check-runs and pending/error statuses', () => {
  const badRuns = evaluateMergeGate(makeSnapshot({
    checkRuns: [
      { id: 1, name: 'a', status: 'in_progress', conclusion: null },
      { id: 2, name: 'b', status: 'queued', conclusion: null },
      { id: 3, name: 'c', status: 'completed', conclusion: 'failure' }
    ]
  }))
  assert.equal(badRuns.ok, false)
  assert.equal(badRuns.blocks.length, 3)

  const badStatuses = evaluateMergeGate(makeSnapshot({
    statuses: [
      { id: 1, context: 's1', state: 'pending' },
      { id: 2, context: 's2', state: 'error' },
      { id: 3, context: 's3', state: 'failure' }
    ]
  }))
  assert.equal(badStatuses.ok, false)
  assert.equal(badStatuses.blocks.length, 3)
})

test('dedupes rerun check-runs and statuses correctly including queued rerun without started_at', () => {
  const reranPass = dedupeCheckRuns([
    { id: 1, name: 'ci/test', status: 'completed', conclusion: 'failure', started_at: '2026-12-29T01:00:00Z' },
    { id: 2, name: 'ci/test', status: 'completed', conclusion: 'success', started_at: '2026-12-29T01:10:00Z' }
  ])
  assert.equal(reranPass.length, 1)
  assert.equal(reranPass[0].conclusion, 'success')
  assert.equal(evaluateMergeGate(makeSnapshot({
    checkRuns: [
      { id: 1, name: 'ci/test', status: 'completed', conclusion: 'failure', started_at: '2026-12-29T01:00:00Z' },
      { id: 2, name: 'ci/test', status: 'completed', conclusion: 'success', started_at: '2026-12-29T01:10:00Z' }
    ]
  })).ok, true)

  const reranQueued = evaluateMergeGate(makeSnapshot({
    checkRuns: [
      { id: 10, name: 'ci/test', status: 'completed', conclusion: 'success', started_at: '2026-12-29T01:00:00Z' },
      { id: 11, name: 'ci/test', status: 'queued', conclusion: null, started_at: null, completed_at: null }
    ]
  }))
  assert.equal(reranQueued.ok, false)
  assert.match(reranQueued.blocks.join('\n'), /queued/)

  const dedupedSt = dedupeStatuses([
    { id: 1, context: 'gate', state: 'failure', updated_at: '2026-12-29T01:00:00Z' },
    { id: 2, context: 'gate', state: 'success', updated_at: '2026-12-29T01:02:00Z' }
  ])
  assert.equal(dedupedSt.length, 1)
  assert.equal(dedupedSt[0].state, 'success')
})

test('requiredChecks rejects missing, skipped and neutral and accepts success', () => {
  const res = evaluateMergeGate(makeSnapshot({
    checkRuns: [
      { id: 1, name: 'skip-job', status: 'completed', conclusion: 'skipped' },
      { id: 2, name: 'neut-job', status: 'completed', conclusion: 'neutral' },
      { id: 3, name: 'ok-job', status: 'completed', conclusion: 'success' }
    ],
    requiredChecks: ['missing-job', 'skip-job', 'neut-job', 'ok-job']
  }))
  assert.equal(res.ok, false)
  assert.equal(res.blocks.length, 3)
  assert.match(res.blocks.join('\n'), /missing-job.*缺失/)
  assert.match(res.blocks.join('\n'), /skip-job.*skipped/)
  assert.match(res.blocks.join('\n'), /neut-job.*neutral/)
})

test('classifyWatchState distinguishes pass, drift, hard fail, head change and pending', () => {
  const pass = evaluateMergeGate(makeSnapshot({ requiredChecks: ['ci/build', 'review/gate'] }))
  assert.equal(pass.drift, false)
  assert.equal(pass.hardFail, false)
  assert.equal(pass.pending, false)
  assert.equal(classifyWatchState(pass).code, 0)
  assert.equal(classifyWatchState(pass).action, 'pass')

  // Drift wins even when checks are still queued.
  const drift = evaluateMergeGate(makeSnapshot({
    remoteBaseSha: '5555555555555555555555555555555555555555',
    checkRuns: [{ id: 1, name: 'ci/build', status: 'queued', conclusion: null }]
  }))
  assert.equal(drift.drift, true)
  assert.equal(classifyWatchState(drift).action, 'drift')
  assert.equal(classifyWatchState(drift).code, 2)

  // Head SHA change aborts watch with exit 1.
  const headChanged = classifyWatchState(drift, { initialHeadSha: '9999999999999999999999999999999999999999' })
  assert.equal(headChanged.action, 'fail')
  assert.equal(headChanged.code, 1)
  assert.match(headChanged.line, /head changed/)

  // Hard failures: failed check-run, conflict, draft, skipped required check.
  for (const snap of [
    makeSnapshot({ checkRuns: [{ id: 1, name: 'ci/build', status: 'completed', conclusion: 'failure' }] }),
    makeSnapshot({ pr: { number: 1279, state: 'open', draft: false, mergeable: false, base: { ref: 'main', sha: BASE }, head: { sha: HEAD }, merge_commit_sha: MERGE } }),
    makeSnapshot({ pr: { number: 1279, state: 'open', draft: true, mergeable: true, base: { ref: 'main', sha: BASE }, head: { sha: HEAD }, merge_commit_sha: MERGE } }),
    makeSnapshot({ checkRuns: [{ id: 1, name: 'ci/build', status: 'completed', conclusion: 'skipped' }], requiredChecks: ['ci/build'] })
  ]) {
    const res = evaluateMergeGate(snap)
    assert.equal(res.hardFail, true)
    assert.equal(classifyWatchState(res).action, 'fail')
    assert.equal(classifyWatchState(res).code, 1)
  }

  // Pending states keep polling with code null.
  for (const snap of [
    makeSnapshot({ checkRuns: [{ id: 1, name: 'ci/build', status: 'in_progress', conclusion: null }] }),
    makeSnapshot({ pr: { number: 1279, state: 'open', draft: false, mergeable: null, base: { ref: 'main', sha: BASE }, head: { sha: HEAD }, merge_commit_sha: MERGE } }),
    makeSnapshot({ statuses: [{ id: 10, context: 'review/gate', state: 'pending' }] }),
    makeSnapshot({ checkRuns: [], requiredChecks: ['ci/build'] })
  ]) {
    const res = evaluateMergeGate(snap)
    assert.equal(res.pending, true)
    assert.equal(classifyWatchState(res).action, 'pending')
    assert.equal(classifyWatchState(res).code, null)
  }
})

test('watch rejects a green replacement head or a rebuilt merge tree on a new base', () => {
  const green = evaluateMergeGate(makeSnapshot({ remoteOnly: true }))
  const initial = { initialHeadSha: HEAD, initialBaseSha: BASE }
  assert.equal(classifyWatchState(green, initial).code, 0)
  assert.equal(classifyWatchState(green, { ...initial, initialHeadSha: 'previous-head' }).code, 1)
  const moved = classifyWatchState(green, { ...initial, initialBaseSha: 'previous-base' })
  assert.equal(moved.code, 2)
  assert.match(moved.line, /previous-bas/)
})

test('CLI --help exits 0', () => {
  const res = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /merge-gate\.mjs <pr-number>/)
  assert.match(res.stdout, /--require-check/)
  assert.match(res.stdout, /--watch/)
  assert.match(res.stdout, /--interval/)
  assert.match(res.stdout, /--timeout/)
})

test('merge-gate appends terminal event only via appendJskEvent wiring', () => {
  const src = spawnSync(process.execPath, ['-e', "import('node:fs').then(fs => console.log(fs.readFileSync(process.argv[1],'utf8')))", script], { encoding: 'utf8' }).stdout
  assert.match(src, /JSK_HOOK_NO_RECORD/)
  assert.match(src, /kind:\s*'merge_gate'/)
  assert.match(src, /outcome:\s*'timeout'/)
  // Ensure watch block only appends on terminal states (2 calls, none on pending) and non-watch appends once
  const watchStart = src.indexOf('if (values.watch)')
  const nonWatchStart = src.lastIndexOf('const result = inspectOnce({ cwd, repo, prNumber')
  assert.ok(watchStart >= 0 && nonWatchStart > watchStart)
  const watchBlock = src.slice(watchStart, nonWatchStart)
  assert.equal((watchBlock.match(/appendJskEvent\(/g) || []).length, 2)
  const nonWatchBlock = src.slice(nonWatchStart)
  assert.equal((nonWatchBlock.match(/appendJskEvent\(/g) || []).length, 1)
})
