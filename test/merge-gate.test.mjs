import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

test('R13: CLI merge-gate writes 0 events on watch pending, 1 event with sessionKey on terminal, distinguishes non-watch pending/blocked, and respects JSK_HOOK_NO_RECORD=1', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'jsk-mg-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  assert.equal(spawnSync('git', ['init'], { cwd }).status, 0)
  assert.equal(spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/org/demo.git'], { cwd }).status, 0)

  const eventsFile = join(cwd, '.git', 'jsk-sessions', 'events.jsonl')
  const stateFile = join(cwd, 'gh-state.json')
  const pendingCountFile = join(cwd, 'pending-events-count.txt')
  const fakeGh = join(cwd, 'gh')

  writeFileSync(fakeGh, `#!/usr/bin/env node
const fs = require('node:fs')
const apiPath = process.argv[3] || ''
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'))
const mode = state.mode
const BASE = ${JSON.stringify(BASE)}
const HEAD = ${JSON.stringify(HEAD)}
const MERGE = ${JSON.stringify(MERGE)}
const TREE = ${JSON.stringify(TREE)}

if (apiPath.endsWith('/pulls/42')) {
  state.poll = (state.poll || 0) + 1
  if (mode === 'watch_pending_then_pass' && state.poll === 2) {
    const evPath = ${JSON.stringify(eventsFile)}
    const count = fs.existsSync(evPath) ? fs.readFileSync(evPath, 'utf8').trim().split('\\n').filter(Boolean).length : 0
    fs.writeFileSync(${JSON.stringify(pendingCountFile)}, String(count))
  }
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state))
  console.log(JSON.stringify({
    number: 42,
    state: 'open',
    draft: false,
    mergeable: true,
    base: { ref: 'main', sha: BASE },
    head: { sha: HEAD },
    merge_commit_sha: MERGE
  }))
  process.exit(0)
}
if (apiPath.includes('/git/ref/heads/')) {
  console.log(JSON.stringify({ object: { sha: BASE } }))
  process.exit(0)
}
if (apiPath.includes('/commits/' + MERGE) && !apiPath.includes('/check-runs')) {
  console.log(JSON.stringify({ sha: MERGE, parents: [{ sha: BASE }, { sha: HEAD }], commit: { tree: { sha: TREE } } }))
  process.exit(0)
}
if (apiPath.includes('/check-runs')) {
  let run
  if (mode === 'watch_pending_then_pass') {
    run = state.poll === 1
      ? { id: 1, name: 'ci/build', status: 'in_progress', conclusion: null }
      : { id: 2, name: 'ci/build', status: 'completed', conclusion: 'success' }
  } else if (mode === 'blocked') {
    run = { id: 1, name: 'ci/build', status: 'completed', conclusion: 'failure' }
  } else if (mode === 'pending') {
    run = { id: 1, name: 'ci/build', status: 'in_progress', conclusion: null }
  } else {
    run = { id: 1, name: 'ci/build', status: 'completed', conclusion: 'success' }
  }
  console.log(JSON.stringify([{ check_runs: [run] }]))
  process.exit(0)
}
if (apiPath.includes('/statuses')) {
  console.log(JSON.stringify([[]]))
  process.exit(0)
}
console.error('unexpected apiPath: ' + apiPath)
process.exit(1)
`, { mode: 0o755 })

  const baseEnv = {
    ...process.env,
    PATH: `${cwd}:${process.env.PATH}`,
    CODEX_SESSION_ID: 'mg-sess-42',
    JSK_HOOK_NO_RECORD: ''
  }
  delete baseEnv.ORCA_ACP_DIRECT_MCP_AGENT
  const expectedKey = createHash('sha256').update('mg-sess-42').digest('hex')

  const readEvents = () => existsSync(eventsFile)
    ? readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : []

  // 1. --watch: poll 1 pending writes 0 events (verified at poll 2 entry); poll 2 pass writes exactly 1 terminal event with sessionKey
  writeFileSync(stateFile, JSON.stringify({ mode: 'watch_pending_then_pass', poll: 0 }))
  const watchRes = spawnSync(process.execPath, [
    script, '42', '--remote-only', '--watch', '--interval', '5', '--timeout', '20'
  ], { cwd, encoding: 'utf8', env: baseEnv })
  assert.equal(watchRes.status, 0, watchRes.stderr)
  assert.equal(readFileSync(pendingCountFile, 'utf8'), '0', 'pending poll must write 0 events')
  let events = readEvents()
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'merge_gate')
  assert.equal(events[0].pr, 42)
  assert.equal(events[0].outcome, 'pass')
  assert.equal(events[0].hardFail, false)
  assert.equal(events[0].pending, false)
  assert.equal(events[0].sessionKey, expectedKey)

  // 2. Non-watch hard failure writes 1 event with outcome=blocked, hardFail=true, sessionKey
  writeFileSync(stateFile, JSON.stringify({ mode: 'blocked', poll: 0 }))
  const failRes = spawnSync(process.execPath, [script, '42', '--remote-only'], { cwd, encoding: 'utf8', env: baseEnv })
  assert.equal(failRes.status, 1)
  events = readEvents()
  assert.equal(events.length, 2)
  assert.equal(events[1].outcome, 'blocked')
  assert.equal(events[1].hardFail, true)
  assert.equal(events[1].pending, false)
  assert.equal(events[1].sessionKey, expectedKey)

  // 3. Non-watch pending writes 1 event with outcome=pending, hardFail=false, pending=true (never misclassified as hard block)
  writeFileSync(stateFile, JSON.stringify({ mode: 'pending', poll: 0 }))
  const pendRes = spawnSync(process.execPath, [script, '42', '--remote-only'], { cwd, encoding: 'utf8', env: baseEnv })
  assert.equal(pendRes.status, 1)
  events = readEvents()
  assert.equal(events.length, 3)
  assert.equal(events[2].outcome, 'pending')
  assert.equal(events[2].hardFail, false)
  assert.equal(events[2].pending, true)
  assert.equal(events[2].sessionKey, expectedKey)

  // 4. JSK_HOOK_NO_RECORD=1 suppresses all event writes
  writeFileSync(stateFile, JSON.stringify({ mode: 'pass', poll: 0 }))
  const noRecRes = spawnSync(process.execPath, [script, '42', '--remote-only'], {
    cwd, encoding: 'utf8', env: { ...baseEnv, JSK_HOOK_NO_RECORD: '1' }
  })
  assert.equal(noRecRes.status, 0, noRecRes.stderr)
  assert.equal(readEvents().length, 3)
})

test('A05 & P14: merge-gate events record full 40-char SHAs, repo, prNumber, mode, result, drift, timeout, and never duplicate terminal events', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'jsk-mg-a05-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  assert.equal(spawnSync('git', ['init'], { cwd }).status, 0)
  assert.equal(spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/org/sample-app.git'], { cwd }).status, 0)

  const eventsFile = join(cwd, '.git', 'jsk-sessions', 'events.jsonl')
  const stateFile = join(cwd, 'gh-state.json')
  const fakeGh = join(cwd, 'gh')
  const MOVED_BASE = '5555555555555555555555555555555555555555'

  writeFileSync(fakeGh, `#!/usr/bin/env node
const fs = require('node:fs')
const apiPath = process.argv[3] || ''
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'))
const BASE = ${JSON.stringify(BASE)}
const MOVED = ${JSON.stringify(MOVED_BASE)}
const HEAD = ${JSON.stringify(HEAD)}
const MERGE = ${JSON.stringify(MERGE)}
const TREE = ${JSON.stringify(TREE)}

if (apiPath.endsWith('/pulls/99')) {
  console.log(JSON.stringify({
    number: 99,
    state: 'open',
    draft: false,
    mergeable: true,
    base: { ref: 'release/v1', sha: BASE },
    head: { sha: HEAD },
    merge_commit_sha: MERGE
  }))
  process.exit(0)
}
if (apiPath.includes('/git/ref/heads/')) {
  const sha = state.mode === 'drift' ? MOVED : BASE
  console.log(JSON.stringify({ object: { sha } }))
  process.exit(0)
}
if (apiPath.includes('/commits/' + MERGE) && !apiPath.includes('/check-runs')) {
  console.log(JSON.stringify({
    sha: MERGE,
    parents: [{ sha: BASE }, { sha: HEAD }],
    commit: { tree: { sha: TREE } }
  }))
  process.exit(0)
}
if (apiPath.includes('/check-runs')) {
  const run = state.mode === 'timeout'
    ? { id: 1, name: 'ci/build', status: 'in_progress', conclusion: null }
    : state.mode === 'fail'
      ? { id: 1, name: 'ci/build', status: 'completed', conclusion: 'failure' }
      : { id: 1, name: 'ci/build', status: 'completed', conclusion: 'success' }
  console.log(JSON.stringify([{ check_runs: [run] }]))
  process.exit(0)
}
if (apiPath.includes('/statuses')) {
  console.log(JSON.stringify([[]]))
  process.exit(0)
}
console.error('unexpected apiPath: ' + apiPath)
process.exit(1)
`, { mode: 0o755 })

  const env = { ...process.env, PATH: `${cwd}:${process.env.PATH}`, CODEX_SESSION_ID: 'mg-a05', JSK_HOOK_NO_RECORD: '' }
  delete env.ORCA_ACP_DIRECT_MCP_AGENT
  const readEvents = () => readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))

  // Single pass: full 40-char SHAs, repo, prNumber, mode=single, result=pass
  writeFileSync(stateFile, JSON.stringify({ mode: 'pass' }))
  const singlePass = spawnSync(process.execPath, [script, '99', '--remote-only', '--json'], { cwd, encoding: 'utf8', env })
  assert.equal(singlePass.status, 0, singlePass.stderr)
  const jsonOut = JSON.parse(singlePass.stdout)
  assert.equal(jsonOut.treeSha, TREE)
  let events = readEvents()
  assert.equal(events.length, 1)
  assert.equal(events[0].mode, 'single')
  assert.equal(events[0].repo, 'org/sample-app')
  assert.equal(events[0].prNumber, 99)
  assert.equal(events[0].pr, 99)
  assert.equal(events[0].baseRef, 'release/v1')
  assert.equal(events[0].baseSha, BASE)
  assert.equal(events[0].remoteBaseSha, BASE)
  assert.equal(events[0].headSha, HEAD)
  assert.equal(events[0].headSha.length, 40)
  assert.equal(events[0].mergeCommitSha, MERGE)
  assert.equal(events[0].treeSha, TREE)
  assert.equal(events[0].result, 'pass')
  assert.equal(events[0].outcome, 'pass')

  // Watch drift: exit 2, exactly 1 event with result=drift and both baseSha & remoteBaseSha
  writeFileSync(stateFile, JSON.stringify({ mode: 'drift' }))
  const watchDrift = spawnSync(process.execPath, [script, '99', '--remote-only', '--watch', '--interval', '5', '--timeout', '15'], { cwd, encoding: 'utf8', env })
  assert.equal(watchDrift.status, 2)
  events = readEvents()
  assert.equal(events.length, 2)
  assert.equal(events[1].mode, 'watch')
  assert.equal(events[1].result, 'drift')
  assert.equal(events[1].outcome, 'drift')
  assert.equal(events[1].drift, true)
  assert.equal(events[1].baseSha, BASE)
  assert.equal(events[1].remoteBaseSha, MOVED_BASE)
  assert.equal(events[1].headSha, HEAD)
  assert.equal(events[1].treeSha, TREE)

  // Watch fail: exit 1, result=fail, outcome=blocked
  writeFileSync(stateFile, JSON.stringify({ mode: 'fail' }))
  const watchFail = spawnSync(process.execPath, [script, '99', '--remote-only', '--watch', '--interval', '5', '--timeout', '15'], { cwd, encoding: 'utf8', env })
  assert.equal(watchFail.status, 1)
  events = readEvents()
  assert.equal(events.length, 3)
  assert.equal(events[2].mode, 'watch')
  assert.equal(events[2].result, 'fail')
  assert.equal(events[2].outcome, 'blocked')
  assert.equal(events[2].hardFail, true)
  assert.equal(events[2].waiting, false)
  assert.equal(events[2].treeSha, TREE)

  // Watch timeout: exit 1, result=timeout, waiting=false, preserves last observed SHAs
  writeFileSync(stateFile, JSON.stringify({ mode: 'timeout' }))
  const watchTimeout = spawnSync(process.execPath, [script, '99', '--remote-only', '--watch', '--interval', '5', '--timeout', '1'], { cwd, encoding: 'utf8', env })
  assert.equal(watchTimeout.status, 1)
  assert.match(watchTimeout.stdout, /timeout after 1s/)
  events = readEvents()
  assert.equal(events.length, 4)
  assert.equal(events[3].mode, 'watch')
  assert.equal(events[3].repo, 'org/sample-app')
  assert.equal(events[3].prNumber, 99)
  assert.equal(events[3].result, 'timeout')
  assert.equal(events[3].outcome, 'timeout')
  assert.equal(events[3].waiting, false)
  assert.equal(events[3].pending, false)
  assert.equal(events[3].headSha, HEAD)
  assert.equal(events[3].mergeCommitSha, MERGE)
  assert.equal(events[3].treeSha, TREE)
})
