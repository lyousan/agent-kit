import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(process.cwd(), 'skills/jsk-retro/scripts/eval-flow.mjs')
const sha256 = s => createHash('sha256').update(s).digest('hex')

function makeFixtureRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'jsk-eval-repo-'))
  const outDir = mkdtempSync(join(tmpdir(), 'jsk-eval-out-'))
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  })
  spawnSync('git', ['init'], { cwd: root })
  const sessionsDir = join(root, '.git', 'jsk-sessions')
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(join(root, 'skills-lock.json'), JSON.stringify({
    version: 2,
    skills: {
      'jsk-workflow-orca': { computedHash: 'deadbeef0123456789abcdef', commit: 'abc123' }
    }
  }))
  const events = [
    { ts: new Date().toISOString(), kind: 'guard_denied', client: 'codex', rule: 'heavy_build', sessionKey: sha256('coord-1') },
    { ts: new Date().toISOString(), kind: 'handoff', ok: true, agent: 'codex', sessionKey: sha256('coord-1') }
  ]
  writeFileSync(join(sessionsDir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n')
  return { root, outDir }
}

function makeBundle(repoRoot, deletedWt, { badRun = false } = {}) {
  return {
    catalog: {
      projects: [{ id: 'proj-1', name: 'demo', path: repoRoot }],
      workspaces: [{ id: 'wt-1', projectId: 'proj-1', path: deletedWt }]
    },
    runs: {
      totalRunsCount: 1,
      runs: [{
        runId: 'run_test_1',
        source: 'orca',
        objective: 'Test wave',
        startedAt: Date.now() - 600_000,
        endedAt: Date.now(),
        workerCount: 2,
        exactCount: 2,
        inferredCount: 0,
        unlinkedCount: 0,
        workspacePaths: [deletedWt]
      }]
    },
    sessions: {
      items: [
        {
          sessionId: 'coord-1',
          runId: 'run_test_1',
          totalTokens: 150_000
        },
        {
          sessionId: 'solo-eng-1',
          title: 'Standalone fix',
          status: 'completed',
          turnCount: 6,
          requestCount: 18,
          totalTokens: 180_000,
          wallMs: 120_000,
          llmMs: 80_000,
          toolMs: 40_000,
          inTurnWaitMs: 0,
          cacheHitRate: 0.85,
          peakContextPct: 32,
          toolErrorCount: 0,
          consecutiveToolErrorMax: 0,
          compactionCount: 0,
          abortedCount: 0
        },
        {
          sessionId: 'solo-chat-1',
          title: 'Quick Q&A',
          status: 'completed',
          turnCount: 1,
          requestCount: 2,
          totalTokens: 4000,
          wallMs: 3000,
          llmMs: 3000,
          toolMs: 0
        }
      ],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    scopeRetro: { facts: { costCoveragePct: 100 } },
    runRetros: {
      run_test_1: {
        subject: {
          id: 'run_test_1',
          label: 'Test wave',
          linkCounts: { exact: 2, inferred: 0, unlinked: 0 },
          coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact', compactionCount: badRun ? 2 : 0 }
        },
        facts: {
          totalTokens: 260_000,
          estimatedCostUsd: 1.5,
          costCoveragePct: 100,
          wallMs: 300_000,
          llmMs: 180_000,
          toolMs: 100_000,
          waitMs: 20_000,
          waitBreakdown: { humanGateMs: 0, workerWaitMs: 20_000 },
          sessionCount: 2,
          requestCount: 30,
          taskCount: 2,
          dispatchCount: 2,
          followUpCount: 0,
          retryCount: 0,
          reworkTotal: 0,
          maxChainDepth: 1,
          toolErrorCount: 0,
          consecutiveToolErrorMax: 0,
          errorSessionCount: 0,
          abortedCount: 0,
          compactionCount: badRun ? 4 : 0,
          peakContextPct: badRun ? 95 : 40,
          cacheHitRate: badRun ? 0.15 : 0.88,
          parallelismRatio: 1.9
        },
        breakdowns: {
          byRole: [{ key: 'implementer', dispatches: 2 }],
          bottlenecks: [{ sessionId: 'coord-1', wallMs: 150_000, sharePct: 50 }],
          topSessions: [{ sessionId: 'coord-1', sharePct: 50 }]
        },
        eventGraphSummary: { loopCount: badRun ? 2 : 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
        findings: [],
        codeOutput: { attribution: 'unavailable', filesChanged: 0, insertions: 0, deletions: 0 },
        contextSamples: []
      }
    }
  }
}

test('eval-flow CLI joins events.jsonl via sha256, handles deleted worktree, writes ledger, and returns exit 0 / 2', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const deletedWt = join(root, 'does-not-exist-worktree')
  const bundleOk = join(outDir, 'bundle-ok.json')
  writeFileSync(bundleOk, JSON.stringify(makeBundle(root, deletedWt, { badRun: false })))

  const okRes = spawnSync(process.execPath, [
    script, '--worktree', deletedWt, '--bundle', bundleOk, '--out', outDir, '--no-gh', '--json'
  ], { encoding: 'utf8' })
  assert.equal(okRes.status, 0, okRes.stderr)
  const okJson = JSON.parse(okRes.stdout)
  assert.equal(okJson.alert.exitCode, 0)
  assert.equal(okJson.flowCohort.count, 1)
  assert.equal(okJson.standaloneCohort.count, 1)
  assert.equal(okJson.excludedTrivialCount, 1)
  assert.equal(okJson.skillsLock.primaryHash, 'deadbeef0123456789abcdef')
  assert.ok(okJson.positiveEndorsements.some(e => e.code === 'guard_saved'))
  assert.ok(okJson.confidence.blindSpots.includes('target_worktree_deleted_using_main_repo_fallback'))
  assert.ok(existsSync(okJson.paths.ledger))

  const bundleBad = join(outDir, 'bundle-bad.json')
  writeFileSync(bundleBad, JSON.stringify(makeBundle(root, deletedWt, { badRun: true })))
  const badRes = spawnSync(process.execPath, [
    script, '--worktree', deletedWt, '--bundle', bundleBad, '--out', outDir, '--no-gh', '--json'
  ], { encoding: 'utf8' })
  assert.equal(badRes.status, 2, badRes.stderr)
  const badJson = JSON.parse(badRes.stdout)
  assert.equal(badJson.alert.triggered, true)
  assert.ok(badJson.paths.report && existsSync(badJson.paths.report))
  const ledgerLines = readFileSync(okJson.paths.ledger, 'utf8').trim().split('\n')
  assert.equal(ledgerLines.length, 2)
  assert.match(readFileSync(badJson.paths.report, 'utf8'), /# \/jsk-retro Flow 健康度复盘/)
})

test('eval-flow CLI exits 1 on invalid args', () => {
  for (const args of [
    ['--range', '7d'],
    ['--project', 'demo', '--until-hours', '24'],
    ['--project', 'demo', '--since-hours', '24', '--until-hours', '24'],
    ['--project', 'demo', '--since-hours', '12', '--until-hours', '24'],
    ['--project', 'demo', '--since-hours', '-5'],
    ['--project', 'demo', '--since-hours', 'abc'],
    ['--project', 'demo', '--range', '7d', '--since-hours', '24']
  ]) {
    const res = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    assert.equal(res.status, 1, `expected exit 1 for ${args.join(' ')}`)
  }
})

test('eval-flow --run without --project/--worktree infers projectMeta & repoRoot from workspacePaths[0]', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const deletedWt = join(root, 'deleted-run-wt')
  const bundle = makeBundle(root, deletedWt, { badRun: false })
  bundle.runRetros.run_test_1.subject.workspacePaths = [deletedWt]
  bundle.runRetros.run_test_1.breakdowns.roleModelMatrix = [
    { key: 'scout::AGY::gemini-4-neon-xhigh', label: 'scout · AGY / gemini-4-neon-xhigh', sublabel: 'gemini-4-neon-xhigh', estimatedCostUsd: 3.5 }
  ]
  const bundlePath = join(outDir, 'bundle-run-only.json')
  writeFileSync(bundlePath, JSON.stringify(bundle))

  const res = spawnSync(process.execPath, [
    script, '--run', 'run_test_1', '--bundle', bundlePath, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.target.project, 'demo')
  assert.equal(data.target.projectId, 'proj-1')
  assert.equal(data.skillsLock.primaryHash, 'deadbeef0123456789abcdef')
  assert.ok(data.positiveEndorsements.some(e => e.code === 'guard_saved'))
  assert.ok(data.confidence.blindSpots.includes('target_worktree_deleted_using_main_repo_fallback'))
  // FLAGSHIP_MODEL_RE alignment: gemini-4-neon-xhigh matched as flagship scout spend (> $2)
  assert.ok(data.anomalies.some(a => a.code === 'process_overkill_or_tier_mismatch'))
})

test('eval-flow sliding windows [0..24h) and [24..48h) partition runs, sessions, events, and git commits strictly', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const now = Date.now()
  const h6 = now - 6 * 3600_000
  const h36 = now - 36 * 3600_000
  const sessionsDir = join(root, '.git', 'jsk-sessions')

  // Write two git commits at 36h ago and 6h ago
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root })
  writeFileSync(join(root, 'a.txt'), 'line1\nline2\n')
  spawnSync('git', ['add', 'a.txt'], { cwd: root })
  spawnSync('git', ['commit', '-m', 'commit 36h ago'], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: new Date(h36).toISOString(), GIT_COMMITTER_DATE: new Date(h36).toISOString() }
  })
  writeFileSync(join(root, 'b.txt'), 'line1\n')
  spawnSync('git', ['add', 'b.txt'], { cwd: root })
  spawnSync('git', ['commit', '-m', 'commit 6h ago'], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: new Date(h6).toISOString(), GIT_COMMITTER_DATE: new Date(h6).toISOString() }
  })

  // Write events at 36h ago (coord-old) and 6h ago (coord-new)
  writeFileSync(join(sessionsDir, 'events.jsonl'), [
    JSON.stringify({ ts: new Date(h36).toISOString(), kind: 'guard_denied', client: 'codex', rule: 'heavy_build', sessionKey: sha256('coord-old') }),
    JSON.stringify({ ts: new Date(h6).toISOString(), kind: 'handoff', ok: true, agent: 'codex', sessionKey: sha256('coord-new') })
  ].join('\n') + '\n')

  const base = makeBundle(root, root, { badRun: false })
  const runNew = structuredClone(base.runRetros.run_test_1)
  runNew.subject.id = 'run_new_6h'
  runNew.subject.startedAt = h6 - 300_000
  runNew.subject.endedAt = h6
  runNew.subject.coordinatorLink = { sessionId: 'coord-new', status: 'bound_exact', compactionCount: 0 }
  runNew.breakdowns.bottlenecks = [{ sessionId: 'coord-new', wallMs: 150_000, sharePct: 50 }]
  runNew.breakdowns.topSessions = [{ sessionId: 'coord-new', sharePct: 50 }]

  const runOld = structuredClone(base.runRetros.run_test_1)
  runOld.subject.id = 'run_old_36h'
  runOld.subject.startedAt = h36 - 300_000
  runOld.subject.endedAt = h36
  runOld.subject.coordinatorLink = { sessionId: 'coord-old', status: 'bound_exact', compactionCount: 0 }
  runOld.breakdowns.bottlenecks = [{ sessionId: 'coord-old', wallMs: 150_000, sharePct: 50 }]
  runOld.breakdowns.topSessions = [{ sessionId: 'coord-old', sharePct: 50 }]

  const dualBundle = {
    catalog: base.catalog,
    runs: {
      totalRunsCount: 2,
      runs: [
        { runId: 'run_new_6h', source: 'orca', startedAt: h6 - 300_000, endedAt: h6, workerCount: 2, exactCount: 2, inferredCount: 0, unlinkedCount: 0 },
        { runId: 'run_old_36h', source: 'orca', startedAt: h36 - 300_000, endedAt: h36, workerCount: 2, exactCount: 2, inferredCount: 0, unlinkedCount: 0 }
      ]
    },
    sessions: {
      items: [
        { ...base.sessions.items[1], sessionId: 'solo-new', startedAt: h6 - 120_000, endedAt: h6 },
        { ...base.sessions.items[1], sessionId: 'solo-old', startedAt: h36 - 120_000, endedAt: h36 }
      ],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    scopeRetro: null,
    runRetros: { run_new_6h: runNew, run_old_36h: runOld }
  }
  const bundleFile = join(outDir, 'dual-window.json')
  writeFileSync(bundleFile, JSON.stringify(dualBundle))

  const r0 = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0',
    '--bundle', bundleFile, '--out', outDir, '--no-gh', '--report', '--json'
  ], { encoding: 'utf8' })
  assert.equal(r0.status, 0, r0.stderr)
  const d0 = JSON.parse(r0.stdout)
  assert.equal(d0.target.windowLabel, '24h..0h')
  assert.ok(d0.target.windowStart && d0.target.windowEnd)
  assert.deepEqual(d0.units.map(u => u.id).sort(), ['run_new_6h', 'session:solo-new'])
  assert.equal(d0.jskSummary.handoffOkCount, 1)
  assert.equal(d0.jskSummary.guardDeniedCount, 0)
  assert.equal(d0.gitSummary.commitsCount, 1)
  assert.equal(d0.gitSummary.insertions, 1)
  const md0 = readFileSync(d0.paths.report, 'utf8')
  assert.match(md0, /24h\.\.0h/)
  assert.match(md0, /评估时间窗/)

  const r1 = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '48', '--until-hours', '24',
    '--bundle', bundleFile, '--out', outDir, '--no-gh', '--report', '--json'
  ], { encoding: 'utf8' })
  assert.equal(r1.status, 0, r1.stderr)
  const d1 = JSON.parse(r1.stdout)
  assert.equal(d1.target.windowLabel, '48h..24h')
  assert.deepEqual(d1.units.map(u => u.id).sort(), ['run_old_36h', 'session:solo-old'])
  assert.equal(d1.jskSummary.guardDeniedCount, 1)
  assert.equal(d1.jskSummary.handoffOkCount, 0)
  assert.equal(d1.gitSummary.commitsCount, 1)
  assert.equal(d1.gitSummary.insertions, 2)

  // Ledger preserves windowLabel / windowStart / windowEnd
  const ledgerRows = readFileSync(d1.paths.ledger, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(ledgerRows.length, 2)
  assert.equal(ledgerRows[0].windowLabel, '24h..0h')
  assert.equal(ledgerRows[1].windowLabel, '48h..24h')
  assert.ok(ledgerRows[0].windowStart && ledgerRows[0].windowEnd)
  assert.ok(ledgerRows[1].windowStart && ledgerRows[1].windowEnd)
})

test('eval-flow degrades deleted-worktree uncommitted_only/zero-window codeOutput, ignores small initialOverheadTokens, and exempts session:* runs from Orca inbox blindSpot', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const missingWt = join(root, 'gone-worktree')
  const bundle = makeBundle(root, missingWt, { badRun: false })
  // Mixed existing main repo (from --extra-repo) + deleted worker worktree should still degrade empty/uncommitted_only codeOutput
  bundle.runRetros.run_test_1.subject.workspacePaths = [root, missingWt]
  bundle.runRetros.run_test_1.codeOutput = { attribution: 'uncommitted_only', commitsCount: 0, filesChanged: 7, insertions: 100, deletions: 20, costPer100LinesUsd: 18 }
  bundle.runRetros.run_test_1.contextSamples = [
    { sessionId: 'coord-1', initialOverheadTokens: 24_000, initialOverheadPct: 34.3, toolOutputSharePct: 55 }
  ]
  const sessRun = structuredClone(bundle.runRetros.run_test_1)
  sessRun.subject.id = 'session:subagent-run-1'
  sessRun.eventGraphSummary = { loopCount: 0, coverage: { inboxAvailable: false, hasLegacyV6Files: false, truncated: false } }
  sessRun.codeOutput = { attribution: 'worktree_window', commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0 }
  bundle.runRetros['session:subagent-run-1'] = sessRun

  const bundleFile = join(outDir, 'calibration-edge.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))
  const res = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.flowCohort.dimensions.roi, 100)
  assert.ok(!data.anomalies.some(a => a.code === 'high_spend_low_yield'))
  assert.ok(!data.anomalies.some(a => a.code === 'initial_overhead_bloat'))
  assert.ok(!data.anomalies.some(a => a.code === 'tool_io_flood'))
  assert.ok(!data.confidence.blindSpots.includes('event_graph_inbox_unavailable'))
})
