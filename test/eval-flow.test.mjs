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

test('R2: --bundle with --run isolates target Run & its sessions, and exits 1 when Run ID is missing', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })
  const bad = makeBundle(root, root, { badRun: true })
  const runB = structuredClone(bad.runRetros.run_test_1)
  runB.subject.id = 'run_B'
  runB.subject.coordinatorLink = { sessionId: 'coord-B', status: 'bound_exact', compactionCount: 3 }
  const multiBundle = {
    ...base,
    runs: {
      totalRunsCount: 2,
      runs: [
        { ...base.runs.runs[0], runId: 'run_A' },
        { ...base.runs.runs[0], runId: 'run_B' }
      ]
    },
    runRetros: {
      run_A: { ...base.runRetros.run_test_1, subject: { ...base.runRetros.run_test_1.subject, id: 'run_A' } },
      run_B: runB
    }
  }
  const bundleFile = join(outDir, 'multi-run.json')
  writeFileSync(bundleFile, JSON.stringify(multiBundle))

  // Target run_A must NOT include run_B's P0 or unrelated standalone sessions
  const resA = spawnSync(process.execPath, [
    script, '--run', 'run_A', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(resA.status, 0, resA.stderr)
  const dataA = JSON.parse(resA.stdout)
  assert.equal(dataA.flowCohort.count, 1)
  assert.equal(dataA.standaloneCohort.count, 0)
  assert.equal(dataA.excludedTrivialCount, 0)
  assert.deepEqual(dataA.units.map(u => u.id), ['run_A'])

  // Missing Run ID must fail with exit 1
  const resMissing = spawnSync(process.execPath, [
    script, '--run', 'run_does_not_exist', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(resMissing.status, 1)
  assert.match(resMissing.stderr, /未找到目标 Run/)
})

test('R3: sliding windows reject missing/invalid timestamps from all windows and report counts in blindSpots', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const now = Date.now()
  const h6 = now - 6 * 3600_000
  const sessionsDir = join(root, '.git', 'jsk-sessions')
  writeFileSync(join(sessionsDir, 'events.jsonl'), [
    JSON.stringify({ ts: new Date(h6).toISOString(), kind: 'handoff', ok: true, sessionKey: sha256('coord-valid') }),
    JSON.stringify({ ts: 'not-a-timestamp', kind: 'guard_denied', rule: 'heavy_build', sessionKey: sha256('coord-valid') })
  ].join('\n') + '\n')

  const base = makeBundle(root, root, { badRun: false })
  const validRun = structuredClone(base.runRetros.run_test_1)
  validRun.subject.id = 'run_valid_iso'
  validRun.subject.startedAt = new Date(h6 - 60_000).toISOString()
  validRun.subject.endedAt = new Date(h6).toISOString()
  validRun.subject.coordinatorLink = { sessionId: 'coord-valid', status: 'bound_exact', compactionCount: 0 }

  const badTsRun = structuredClone(base.runRetros.run_test_1)
  badTsRun.subject.id = 'run_missing_ts'
  delete badTsRun.subject.startedAt
  delete badTsRun.subject.endedAt

  const bundle = {
    catalog: base.catalog,
    runs: {
      totalRunsCount: 2,
      runs: [
        { runId: 'run_valid_iso', source: 'orca', startedAt: new Date(h6 - 60_000).toISOString(), endedAt: new Date(h6).toISOString(), exactCount: 2 },
        { runId: 'run_missing_ts', source: 'orca', startedAt: 'bad-date', endedAt: null, exactCount: 2 }
      ]
    },
    sessions: {
      items: [
        { ...base.sessions.items[1], sessionId: 'solo-valid-iso', startedAt: new Date(h6 - 60_000).toISOString(), endedAt: new Date(h6).toISOString() },
        { ...base.sessions.items[1], sessionId: 'solo-no-ts', startedAt: null, endedAt: undefined }
      ],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    scopeRetro: null,
    runRetros: { run_valid_iso: validRun, run_missing_ts: badTsRun }
  }
  const bundleFile = join(outDir, 'bad-ts-bundle.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  const r0 = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0',
    '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(r0.status, 0, r0.stderr)
  const d0 = JSON.parse(r0.stdout)
  assert.deepEqual(d0.units.map(u => u.id).sort(), ['run_valid_iso', 'session:solo-valid-iso'])
  assert.ok(d0.confidence.blindSpots.some(b => /invalid_timestamp_excluded:.*runs=1.*sessions=1.*events=1/.test(b)), JSON.stringify(d0.confidence.blindSpots))

  const r1 = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '48', '--until-hours', '24',
    '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(r1.status, 0, r1.stderr)
  const d1 = JSON.parse(r1.stdout)
  assert.deepEqual(d1.units, [])
  assert.ok(d1.confidence.blindSpots.some(b => /invalid_timestamp_excluded:.*runs=1.*sessions=1.*events=1/.test(b)), JSON.stringify(d1.confidence.blindSpots))
})

test('R4: deleted --worktree recovered run with empty report.workspacePaths degrades zero-commit codeOutput to unavailable', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const deletedWt = join(root, 'already-deleted-wt')
  const bundle = makeBundle(root, deletedWt, { badRun: false })
  bundle.runRetros.run_test_1.subject.workspacePaths = []
  bundle.runRetros.run_test_1.facts.totalTokens = 160_000
  bundle.runRetros.run_test_1.codeOutput = { attribution: 'worktree_window', commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0 }
  const bundleFile = join(outDir, 'r4-deleted-wt.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  const res = spawnSync(process.execPath, [
    script, '--worktree', deletedWt, '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.flowCohort.dimensions.roi, 100)
  assert.equal(data.units[0].rawMetrics.codeAttribution, 'unavailable')
  assert.ok(data.confidence.blindSpots.includes('code_output_unavailable:run_test_1'))
})

test('R5: live --run with --extra-repo retries with deduplicated inferred main repo before degrading', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const extraRepo = mkdtempSync(join(tmpdir(), 'jsk-extra-repo-'))
  t.after(() => rmSync(extraRepo, { recursive: true, force: true }))
  const deletedWt = join(root, 'deleted-wt-r5')
  const callsLog = join(outDir, 'insighter-calls.jsonl')
  const fakeBin = join(outDir, 'fake-insighter.mjs')
  writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n')
if (args[0] === 'catalog') {
  console.log(JSON.stringify({
    projects: [{ id: 'proj-1', name: 'demo', path: ${JSON.stringify(root)} }],
    workspaces: [{ id: 'wt-1', projectId: 'proj-1', path: ${JSON.stringify(deletedWt)} }]
  }))
  process.exit(0)
}
const extras = []
for (let i = 0; i < args.length; i++) if (args[i] === '--extra-repo') extras.push(args[i + 1])
const hasMain = extras.includes(${JSON.stringify(root)})
const codeOutput = hasMain
  ? { attribution: 'worktree_window', commitsCount: 2, filesChanged: 3, insertions: 80, deletions: 10, costPer100LinesUsd: 1.0 }
  : { attribution: 'uncommitted_only', commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0 }
console.log(JSON.stringify({
  subject: {
    id: 'run_r5',
    label: 'R5 Run',
    workspacePaths: [${JSON.stringify(deletedWt)}],
    linkCounts: { exact: 2, inferred: 0, unlinked: 0 },
    coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact', compactionCount: 0 }
  },
  facts: {
    totalTokens: 200_000, estimatedCostUsd: 1.0, costCoveragePct: 100,
    wallMs: 200_000, llmMs: 120_000, toolMs: 60_000, waitMs: 20_000,
    sessionCount: 2, requestCount: 20, taskCount: 2, dispatchCount: 2,
    reworkTotal: 0, maxChainDepth: 1, cacheHitRate: 0.85, parallelismRatio: 1.8
  },
  breakdowns: { byRole: [{ key: 'implementer', dispatches: 2 }], bottlenecks: [], topSessions: [] },
  eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
  findings: [],
  codeOutput,
  contextSamples: []
}))
`, { mode: 0o755 })

  const res = spawnSync(process.execPath, [
    script, '--run', 'run_r5', '--extra-repo', extraRepo, '--insighter-bin', fakeBin,
    '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.units[0].rawMetrics.filesChanged, 3)
  assert.equal(data.units[0].rawMetrics.codeAttribution, 'worktree_window')
  assert.equal(data.flowCohort.dimensions.roi, 100)

  const calls = readFileSync(callsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const retroCalls = calls.filter(c => c[0] === 'retro')
  assert.equal(retroCalls.length, 2)
  const retryExtras = retroCalls[1].filter((_, i, a) => a[i - 1] === '--extra-repo')
  assert.deepEqual(retryExtras.sort(), [root, extraRepo].sort())
})

test('R6: live scope distinguishes real empty window (exit 0), all deep-fetch failed (exit 1), and partial failure (blindSpot)', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const fakeBin = join(outDir, 'fake-insighter-r6.mjs')
  writeFileSync(fakeBin, `#!/usr/bin/env node
const args = process.argv.slice(2)
const mode = process.env.R6_MODE
const now = Date.now()
if (args[0] === 'catalog') {
  console.log(JSON.stringify({ projects: [{ id: 'proj-1', name: 'demo', path: ${JSON.stringify(root)} }], workspaces: [] }))
  process.exit(0)
}
if (args[0] === 'runs') {
  const runs = mode === 'empty' ? [] : [
    { runId: 'run_ok', source: 'orca', startedAt: now - 300_000, endedAt: now - 60_000, workerCount: 2, exactCount: 2 },
    { runId: 'run_fail', source: 'orca', startedAt: now - 300_000, endedAt: now - 60_000, workerCount: 2, exactCount: 2 }
  ]
  console.log(JSON.stringify({ totalRunsCount: runs.length, runs }))
  process.exit(0)
}
if (args[0] === 'sessions') {
  console.log(JSON.stringify({
    totalMatched: mode === 'empty' ? 0 : 1,
    items: mode === 'empty' ? [] : [{ sessionId: 'coord-1', runId: 'run_fail', startedAt: now - 300_000, endedAt: now - 60_000 }],
    linkCoverage: { orcaSourceStatus: 'available' }
  }))
  process.exit(0)
}
if (args[0] === 'retro' && args.includes('--run')) {
  const rid = args[args.indexOf('--run') + 1]
  if (mode === 'all_fail' || (mode === 'partial' && rid === 'run_fail')) {
    console.error('upstream crash for ' + rid)
    process.exit(1)
  }
  console.log(JSON.stringify({
    subject: { id: rid, label: rid, startedAt: now - 300_000, endedAt: now - 60_000, linkCounts: { exact: 2, inferred: 0, unlinked: 0 }, coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact', compactionCount: 0 } },
    facts: { totalTokens: 120_000, estimatedCostUsd: 0.8, costCoveragePct: 100, wallMs: 120_000, llmMs: 80_000, toolMs: 40_000, waitMs: 0, sessionCount: 2, requestCount: 15, taskCount: 2, dispatchCount: 2, reworkTotal: 0, cacheHitRate: 0.85, parallelismRatio: 1.8 },
    breakdowns: { byRole: [{ key: 'implementer', dispatches: 2 }], bottlenecks: [], topSessions: [] },
    eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
    findings: [],
    codeOutput: { attribution: 'worktree_window', commitsCount: 1, filesChanged: 2, insertions: 30, deletions: 5, costPer100LinesUsd: 2.0 },
    contextSamples: []
  }))
  process.exit(0)
}
console.log(JSON.stringify({}))
`, { mode: 0o755 })

  const runMode = mode => spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0',
    '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, R6_MODE: mode } })

  // 1. Real empty window -> exit 0
  const emptyRes = runMode('empty')
  assert.equal(emptyRes.status, 0, emptyRes.stderr)
  assert.equal(JSON.parse(emptyRes.stdout).flowCohort.count, 0)

  // 2. All selected runs failed deep-fetch -> exit 1
  const allFailRes = runMode('all_fail')
  assert.equal(allFailRes.status, 1)
  assert.match(allFailRes.stderr, /全部深拉失败/)

  // 3. Partial deep-fetch failure -> exit 0 with explicit blindSpot (count & runId)
  const partialRes = runMode('partial')
  assert.equal(partialRes.status, 0, partialRes.stderr)
  const partialData = JSON.parse(partialRes.stdout)
  assert.equal(partialData.flowCohort.count, 1)
  assert.ok(partialData.confidence.blindSpots.some(b => b.includes('run_deep_fetch_failed:1/2(run_fail)')), JSON.stringify(partialData.confidence.blindSpots))
})

test('R7 & R8: checkpoint/merge-gate events attribute by sessionKey only and never penalize pending/timeout', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const sessionsDir = join(root, '.git', 'jsk-sessions')
  const nowIso = new Date().toISOString()
  writeFileSync(join(sessionsDir, 'events.jsonl'), [
    // Attributed to coord-A: 2 checkpoint conflicts -> -8 on run_A only
    JSON.stringify({ ts: nowIso, kind: 'checkpoint', action: 'conflict', ok: false, sessionKey: sha256('coord-A') }),
    JSON.stringify({ ts: nowIso, kind: 'checkpoint', action: 'conflict', ok: false, sessionKey: sha256('coord-A') }),
    // Unattributed historical conflicts -> project jskSummary only, never deducted from run_A or run_B
    JSON.stringify({ ts: nowIso, kind: 'checkpoint', action: 'conflict', ok: false, sessionKey: null }),
    JSON.stringify({ ts: nowIso, kind: 'checkpoint', action: 'conflict', ok: false }),
    // Attributed to coord-B: 2 pending + 2 timeout + 2 legacy hardFail:false -> 0 deduction!
    JSON.stringify({ ts: nowIso, kind: 'merge_gate', outcome: 'pending', hardFail: false, pending: true, sessionKey: sha256('coord-B') }),
    JSON.stringify({ ts: nowIso, kind: 'merge_gate', outcome: 'pending', hardFail: false, pending: true, sessionKey: sha256('coord-B') }),
    JSON.stringify({ ts: nowIso, kind: 'merge_gate', outcome: 'timeout', hardFail: false, sessionKey: sha256('coord-B') }),
    JSON.stringify({ ts: nowIso, kind: 'merge_gate', outcome: 'timeout', hardFail: false, sessionKey: sha256('coord-B') }),
    JSON.stringify({ ts: nowIso, kind: 'merge_gate', outcome: 'blocked', hardFail: false, sessionKey: sha256('coord-B') }),
    JSON.stringify({ ts: nowIso, kind: 'merge_gate', outcome: 'blocked', hardFail: false, sessionKey: sha256('coord-B') }),
    // Attributed to coord-A: 2 real hardFail merge_gate blocks -> -6 on run_A only
    JSON.stringify({ ts: nowIso, kind: 'merge_gate', outcome: 'blocked', hardFail: true, sessionKey: sha256('coord-A') }),
    JSON.stringify({ ts: nowIso, kind: 'merge_gate', outcome: 'blocked', hardFail: true, sessionKey: sha256('coord-A') })
  ].join('\n') + '\n')

  const base = makeBundle(root, root, { badRun: false })
  const runA = structuredClone(base.runRetros.run_test_1)
  runA.subject.id = 'run_A'
  runA.subject.coordinatorLink = { sessionId: 'coord-A', status: 'bound_exact', compactionCount: 0 }
  runA.breakdowns.bottlenecks = [{ sessionId: 'coord-A', wallMs: 150_000, sharePct: 50 }]
  runA.breakdowns.topSessions = [{ sessionId: 'coord-A', sharePct: 50 }]

  const runB = structuredClone(base.runRetros.run_test_1)
  runB.subject.id = 'run_B'
  runB.subject.coordinatorLink = { sessionId: 'coord-B', status: 'bound_exact', compactionCount: 0 }
  runB.breakdowns.bottlenecks = [{ sessionId: 'coord-B', wallMs: 150_000, sharePct: 50 }]
  runB.breakdowns.topSessions = [{ sessionId: 'coord-B', sharePct: 50 }]

  const bundle = {
    catalog: base.catalog,
    runs: { totalRunsCount: 2, runs: [{ ...base.runs.runs[0], runId: 'run_A' }, { ...base.runs.runs[0], runId: 'run_B' }] },
    sessions: { items: [], linkCoverage: { orcaSourceStatus: 'available' } },
    scopeRetro: null,
    runRetros: { run_A: runA, run_B: runB }
  }
  const bundleFile = join(outDir, 'r7-r8-bundle.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  // Project scope: run_A gets -8 (checkpoint) -6 (merge_gate) = 86; run_B gets 100 (pending/timeout/unattributed ignored)
  const projRes = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(projRes.status, 0, projRes.stderr)
  const projData = JSON.parse(projRes.stdout)
  const uA = projData.units.find(u => u.id === 'run_A')
  const uB = projData.units.find(u => u.id === 'run_B')
  assert.equal(uA.dimensions.flow, 86)
  assert.equal(uB.dimensions.flow, 100)
  assert.equal(projData.jskSummary.checkpointConflicts, 4) // includes unattributed in project summary
  assert.equal(projData.jskSummary.mergeGateBlockedCount, 2)
  assert.equal(projData.jskSummary.mergeGatePendingCount, 4)
  assert.equal(projData.jskSummary.mergeGateTimeoutCount, 2)

  // Single --run B: does NOT inherit unattributed whole-repo checkpoint conflicts in score OR jskSummary
  const runBRes = spawnSync(process.execPath, [
    script, '--run', 'run_B', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(runBRes.status, 0, runBRes.stderr)
  const runBData = JSON.parse(runBRes.stdout)
  assert.equal(runBData.units[0].dimensions.flow, 100)
  assert.equal(runBData.jskSummary.checkpointConflicts, 0)
  assert.equal(runBData.jskSummary.mergeGateBlockedCount, 0)
  assert.equal(runBData.jskSummary.mergeGatePendingCount, 4)
  assert.equal(runBData.jskSummary.mergeGateTimeoutCount, 2)
})

test('R10: scope linkCoverage stateCounts uses full denominator (linkedExact=1, unlinked=9 -> -22 confidence)', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })
  const bundle = {
    catalog: base.catalog,
    runs: { totalRunsCount: 0, runs: [] },
    sessions: {
      items: [{ ...base.sessions.items[1], estimatedCostUsd: 0.5 }],
      linkCoverage: {
        orcaSourceStatus: 'available',
        stateCounts: { linkedExact: 1, unlinked: 9 }
      }
    },
    scopeRetro: { facts: { costCoveragePct: 100 } },
    runRetros: {}
  }
  const bundleFile = join(outDir, 'r10-link-ratio.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  const res = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  // Base 100 - 22 (low_exact_link_ratio:10%) - 5 (no-gh) = 73
  assert.equal(data.confidence.score, 73)
  assert.ok(data.confidence.blindSpots.includes('low_exact_link_ratio:10%'), JSON.stringify(data.confidence.blindSpots))
})

test('R11: ghSummary preserves available:true and Markdown report renders PR count instead of PR=N/A', t => {
  const { root, outDir } = makeFixtureRepo(t)
  assert.equal(spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/org/demo.git'], { cwd: root }).status, 0)
  const fakeGhDir = mkdtempSync(join(tmpdir(), 'jsk-fake-gh-'))
  t.after(() => rmSync(fakeGhDir, { recursive: true, force: true }))
  const nowIso = new Date().toISOString()
  writeFileSync(join(fakeGhDir, 'gh'), `#!/usr/bin/env node
console.log(JSON.stringify([{
  number: 77,
  headRefName: 'feat/demo',
  state: 'MERGED',
  createdAt: ${JSON.stringify(nowIso)},
  updatedAt: ${JSON.stringify(nowIso)},
  mergedAt: ${JSON.stringify(nowIso)},
  closedAt: ${JSON.stringify(nowIso)},
  reviewDecision: 'APPROVED',
  statusCheckRollup: [{ conclusion: 'SUCCESS', state: 'COMPLETED' }]
}]))
`, { mode: 0o755 })

  const bundleFile = join(outDir, 'r11-gh.json')
  writeFileSync(bundleFile, JSON.stringify(makeBundle(root, root, { badRun: false })))

  const res = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-ledger', '--report', '--json'
  ], { encoding: 'utf8', env: { ...process.env, PATH: `${fakeGhDir}:${process.env.PATH}` } })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.ghSummary.available, true)
  assert.equal(data.ghSummary.prCount, 1)
  assert.equal(data.ghSummary.mergedCount, 1)
  const md = readFileSync(data.paths.report, 'utf8')
  assert.match(md, /PR=1 \(merged=1\)/)
  assert.doesNotMatch(md, /PR=N\/A/)
})

test('R12: SKILL.md cron snippet triggers only on exit 2, stays silent on exit 0, and propagates exit 1', () => {
  const skillMd = readFileSync(join(process.cwd(), 'skills/jsk-retro/SKILL.md'), 'utf8')
  const sec4 = skillMd.slice(skillMd.indexOf('## 4.'))
  const m = sec4.match(/```sh\n([\s\S]*?)```/)
  assert.ok(m, 'missing section 4 shell snippet')
  const snippet = m[1]

  for (const [mockExit, wantTrigger, wantShellExit] of [
    [0, false, 0],
    [2, true, 0],
    [1, false, 1]
  ]) {
    const cmd = snippet.replace(/node\s+\S+[^\n|]*/, `sh -c "exit ${mockExit}" `)
    const res = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' })
    assert.equal(res.status, wantShellExit, `mockExit=${mockExit} stderr=${res.stderr}`)
    assert.equal(res.stdout.includes('TRIGGER_LLM_RETRO'), wantTrigger, `mockExit=${mockExit} stdout=${res.stdout}`)
  }
})

test('Round 2 #1 (R2/R6): rejects mismatched or empty subject.id in --bundle --run, live --run, and live batch deep fetch', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })

  // 1a. --bundle --run A where key A points to subject.id=B -> exit 1
  const badKeyBundle = structuredClone(base)
  badKeyBundle.runRetros = {
    run_A: { ...base.runRetros.run_test_1, subject: { ...base.runRetros.run_test_1.subject, id: 'run_B' } }
  }
  const badKeyFile = join(outDir, 'bad-key.json')
  writeFileSync(badKeyFile, JSON.stringify(badKeyBundle))
  const r1a = spawnSync(process.execPath, [
    script, '--run', 'run_A', '--bundle', badKeyFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(r1a.status, 1)
  assert.match(r1a.stderr, /未找到目标 Run/)

  // 1b & 1c. Live --run and live batch deep fetch returning {} or mismatched subject.id=run_B
  const fakeBin = join(outDir, 'fake-insighter-r2-mismatch.mjs')
  writeFileSync(fakeBin, `#!/usr/bin/env node
const args = process.argv.slice(2)
const mode = process.env.MISMATCH_MODE
const now = Date.now()
if (args[0] === 'catalog') {
  console.log(JSON.stringify({ projects: [{ id: 'proj-1', name: 'demo', path: ${JSON.stringify(root)} }], workspaces: [] }))
  process.exit(0)
}
if (args[0] === 'runs') {
  const runs = mode === 'batch_partial'
    ? [
      { runId: 'run_ok', source: 'orca', startedAt: now - 300_000, endedAt: now - 60_000, workerCount: 2, exactCount: 2 },
      { runId: 'run_A', source: 'orca', startedAt: now - 300_000, endedAt: now - 60_000, workerCount: 2, exactCount: 2 }
    ]
    : [{ runId: 'run_A', source: 'orca', startedAt: now - 300_000, endedAt: now - 60_000, workerCount: 2, exactCount: 2 }]
  console.log(JSON.stringify({ totalRunsCount: runs.length, runs }))
  process.exit(0)
}
if (args[0] === 'sessions') {
  console.log(JSON.stringify({ totalMatched: 0, items: [], linkCoverage: { orcaSourceStatus: 'available' } }))
  process.exit(0)
}
if (args[0] === 'retro' && args.includes('--run')) {
  const rid = args[args.indexOf('--run') + 1]
  if (mode === 'empty_obj' && rid === 'run_A') {
    console.log('{}')
    process.exit(0)
  }
  const actualId = (rid === 'run_A' && (mode === 'wrong_id' || mode === 'batch_partial')) ? 'run_B' : rid
  console.log(JSON.stringify({
    subject: { id: actualId, label: actualId, startedAt: now - 300_000, endedAt: now - 60_000, linkCounts: { exact: 2, inferred: 0, unlinked: 0 }, coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact', compactionCount: 0 } },
    facts: { totalTokens: 100_000, estimatedCostUsd: 0.5, costCoveragePct: 100, wallMs: 100_000, llmMs: 60_000, toolMs: 40_000, waitMs: 0, sessionCount: 2, requestCount: 10, taskCount: 2, dispatchCount: 2, reworkTotal: 0, cacheHitRate: 0.85, parallelismRatio: 1.8 },
    breakdowns: { byRole: [{ key: 'implementer', dispatches: 2 }], bottlenecks: [], topSessions: [] },
    eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
    findings: [],
    codeOutput: { attribution: 'worktree_window', commitsCount: 1, filesChanged: 2, insertions: 30, deletions: 5, costPer100LinesUsd: 1.5 },
    contextSamples: []
  }))
  process.exit(0)
}
console.log('{}')
`, { mode: 0o755 })

  for (const mode of ['empty_obj', 'wrong_id']) {
    const liveSingle = spawnSync(process.execPath, [
      script, '--run', 'run_A', '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8', env: { ...process.env, MISMATCH_MODE: mode } })
    assert.equal(liveSingle.status, 1, `live --run ${mode} must exit 1`)

    const liveBatchAll = spawnSync(process.execPath, [
      script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0',
      '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8', env: { ...process.env, MISMATCH_MODE: mode } })
    assert.equal(liveBatchAll.status, 1, `live batch ${mode} must exit 1`)
  }

  const liveBatchPartial = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0',
    '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, MISMATCH_MODE: 'batch_partial' } })
  assert.equal(liveBatchPartial.status, 0, liveBatchPartial.stderr)
  const partialData = JSON.parse(liveBatchPartial.stdout)
  assert.deepEqual(partialData.units.map(u => u.id), ['run_ok'])
  assert.ok(partialData.confidence.blindSpots.some(b => b.includes('run_deep_fetch_failed:1/2(run_A)')), JSON.stringify(partialData.confidence.blindSpots))
})

test('Round 2 #2 (R2): single --run does not inherit project/bundle-wide linkCoverage', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const bundle = makeBundle(root, root, { badRun: false })
  bundle.runs.runs[0].exactCount = 0
  bundle.runs.runs[0].inferredCount = 0
  bundle.runs.runs[0].unlinkedCount = 0
  bundle.runRetros.run_test_1.subject.linkCounts = { exact: 0, inferred: 0, unlinked: 0 }
  bundle.runRetros.run_test_1.codeOutput = { attribution: 'worktree_window', commitsCount: 1, filesChanged: 2, insertions: 40, deletions: 5, costPer100LinesUsd: 1.5 }
  bundle.sessions.linkCoverage = {
    orcaSourceStatus: 'available',
    stateCounts: { linkedExact: 1, unlinked: 9 }
  }
  const bundleFile = join(outDir, 'r2-no-global-cov.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  const res = spawnSync(process.execPath, [
    script, '--run', 'run_test_1', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  // No global -22 penalty from unrelated bundle.sessions.linkCoverage (only -5 from --no-gh -> 95)
  assert.equal(data.confidence.score, 95)
  assert.ok(!data.confidence.blindSpots.some(b => b.includes('exact_link_ratio')), JSON.stringify(data.confidence.blindSpots))
})

test('Round 2 #3 (R3): selectRunsForDeepFetch sorts ISO string timestamps numerically so --max-runs 1 picks newest P0 run', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const now = Date.now()
  const olderIso = new Date(now - 5 * 3600_000).toISOString()
  const newerIso = new Date(now - 1 * 3600_000).toISOString()
  const fakeBin = join(outDir, 'fake-insighter-iso-sort.mjs')
  writeFileSync(fakeBin, `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === 'catalog') {
  console.log(JSON.stringify({ projects: [{ id: 'proj-1', name: 'demo', path: ${JSON.stringify(root)} }], workspaces: [] }))
  process.exit(0)
}
if (args[0] === 'runs') {
  // Ordered oldest -> newest with identical risk and ISO timestamps
  console.log(JSON.stringify({
    totalRunsCount: 2,
    runs: [
      { runId: 'run_old', source: 'orca', startedAt: ${JSON.stringify(olderIso)}, endedAt: ${JSON.stringify(olderIso)}, workerCount: 2, unlinkedCount: 0, exactCount: 2 },
      { runId: 'run_new_p0', source: 'orca', startedAt: ${JSON.stringify(newerIso)}, endedAt: ${JSON.stringify(newerIso)}, workerCount: 2, unlinkedCount: 0, exactCount: 2 }
    ]
  }))
  process.exit(0)
}
if (args[0] === 'sessions') {
  console.log(JSON.stringify({ totalMatched: 0, items: [], linkCoverage: { orcaSourceStatus: 'available' } }))
  process.exit(0)
}
if (args[0] === 'retro' && args.includes('--run')) {
  const rid = args[args.indexOf('--run') + 1]
  const isNew = rid === 'run_new_p0'
  console.log(JSON.stringify({
    subject: {
      id: rid, label: rid,
      startedAt: isNew ? ${JSON.stringify(newerIso)} : ${JSON.stringify(olderIso)},
      endedAt: isNew ? ${JSON.stringify(newerIso)} : ${JSON.stringify(olderIso)},
      linkCounts: { exact: 2, inferred: 0, unlinked: 0 },
      coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact', compactionCount: 0 }
    },
    facts: {
      totalTokens: 150_000, estimatedCostUsd: 1.0, costCoveragePct: 100,
      wallMs: 200_000, llmMs: 120_000, toolMs: 60_000, waitMs: 20_000,
      sessionCount: 2, requestCount: 20, taskCount: 2, dispatchCount: 2,
      reworkTotal: 0, compactionCount: isNew ? 5 : 0, cacheHitRate: 0.85, parallelismRatio: 1.8
    },
    breakdowns: { byRole: [{ key: 'implementer', dispatches: 2 }], bottlenecks: [], topSessions: [] },
    eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
    findings: [],
    codeOutput: { attribution: 'worktree_window', commitsCount: 1, filesChanged: 2, insertions: 30, deletions: 5, costPer100LinesUsd: 2.0 },
    contextSamples: []
  }))
  process.exit(0)
}
console.log('{}')
`, { mode: 0o755 })

  const res = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0', '--max-runs', '1',
    '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 2, `expected exit 2 from newest P0 run, got ${res.status}: ${res.stderr}`)
  const data = JSON.parse(res.stdout)
  assert.deepEqual(data.units.map(u => u.id), ['run_new_p0'])
})

test('Round 2 #4 (R4): recovered run whose session cwd exists on disk keeps real zero-change ROI=75 instead of degrading', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const now = Date.now()
  const fakeBin = join(outDir, 'fake-insighter-r4-live-cwd.mjs')
  writeFileSync(fakeBin, `#!/usr/bin/env node
const args = process.argv.slice(2)
const now = ${now}
if (args[0] === 'catalog') {
  console.log(JSON.stringify({ projects: [{ id: 'proj-1', name: 'demo', path: ${JSON.stringify(root)} }], workspaces: [] }))
  process.exit(0)
}
if (args[0] === 'runs') {
  // Run missing from runs list -> recovered via sessions.items with EXISTING cwd on disk
  console.log(JSON.stringify({ totalRunsCount: 0, runs: [] }))
  process.exit(0)
}
if (args[0] === 'sessions') {
  console.log(JSON.stringify({
    totalMatched: 1,
    items: [{ sessionId: 'coord-1', runId: 'run_live_cwd', cwd: ${JSON.stringify(root)}, startedAt: now - 300_000, endedAt: now - 60_000 }],
    linkCoverage: { orcaSourceStatus: 'available' }
  }))
  process.exit(0)
}
if (args[0] === 'retro' && args.includes('--run')) {
  console.log(JSON.stringify({
    subject: {
      id: 'run_live_cwd', label: 'Recovered with existing cwd',
      workspacePaths: [],
      startedAt: now - 300_000, endedAt: now - 60_000,
      linkCounts: { exact: 1, inferred: 0, unlinked: 0 },
      coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact', compactionCount: 0 }
    },
    facts: {
      totalTokens: 160_000, estimatedCostUsd: 1.0, costCoveragePct: 100,
      wallMs: 200_000, llmMs: 120_000, toolMs: 60_000, waitMs: 20_000,
      sessionCount: 1, requestCount: 20, taskCount: 1, dispatchCount: 1,
      reworkTotal: 0, cacheHitRate: 0.85, parallelismRatio: 1.8
    },
    breakdowns: { byRole: [{ key: 'implementer', dispatches: 1 }], bottlenecks: [], topSessions: [] },
    eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
    findings: [],
    codeOutput: { attribution: 'worktree_window', commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0 },
    contextSamples: []
  }))
  process.exit(0)
}
console.log('{}')
`, { mode: 0o755 })

  const res = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0',
    '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.units[0].rawMetrics.codeAttribution, 'worktree_window')
  assert.equal(data.flowCohort.dimensions.roi, 75)
  assert.ok(data.anomalies.some(a => a.code === 'high_spend_low_yield'))
})

test('Round 2 #5 & #6 (R7a/R7b): explicit event.runId blocks cross-run inheritance, and linked sessions.items attribute hidden worker events', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const sessionsDir = join(root, '.git', 'jsk-sessions')
  const nowIso = new Date().toISOString()
  writeFileSync(join(sessionsDir, 'events.jsonl'), [
    // R7a: shared coordinator session handed off in run_B (explicit runId=run_B) MUST NOT mask run_A's compaction P0
    JSON.stringify({ ts: nowIso, kind: 'handoff', ok: true, runId: 'run_B', sessionKey: sha256('shared-coord') }),
    // R7b: worker-hidden linked via sessions.items (runId=run_A) had 2 checkpoint conflicts -> flow -8 (92)
    JSON.stringify({ ts: nowIso, kind: 'checkpoint', action: 'conflict', ok: false, sessionKey: sha256('worker-hidden') }),
    JSON.stringify({ ts: nowIso, kind: 'checkpoint', action: 'conflict', ok: false, sessionKey: sha256('worker-hidden') })
  ].join('\n') + '\n')

  const base = makeBundle(root, root, { badRun: false })
  const runA = structuredClone(base.runRetros.run_test_1)
  runA.subject.id = 'run_A'
  runA.subject.coordinatorLink = { sessionId: 'shared-coord', status: 'bound_exact', compactionCount: 1 }
  runA.breakdowns.bottlenecks = [{ sessionId: 'shared-coord', wallMs: 150_000, sharePct: 50 }]
  runA.breakdowns.topSessions = [{ sessionId: 'shared-coord', sharePct: 50 }] // worker-hidden intentionally omitted!

  const runWorkerOnly = structuredClone(base.runRetros.run_test_1)
  runWorkerOnly.subject.id = 'run_W'
  runWorkerOnly.subject.coordinatorLink = { sessionId: 'coord-W', status: 'bound_exact', compactionCount: 0 }
  runWorkerOnly.breakdowns.bottlenecks = [{ sessionId: 'coord-W', wallMs: 150_000, sharePct: 50 }]
  runWorkerOnly.breakdowns.topSessions = [{ sessionId: 'coord-W', sharePct: 50 }]

  const bundle = {
    catalog: base.catalog,
    runs: {
      totalRunsCount: 2,
      runs: [
        { ...base.runs.runs[0], runId: 'run_A' },
        { ...base.runs.runs[0], runId: 'run_W' }
      ]
    },
    sessions: {
      items: [
        { sessionId: 'shared-coord', runId: 'run_A', startedAt: Date.now() - 120_000, endedAt: Date.now() - 60_000 },
        { sessionId: 'worker-hidden', runId: 'run_W', startedAt: Date.now() - 120_000, endedAt: Date.now() - 60_000 }
      ],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    scopeRetro: null,
    runRetros: { run_A: runA, run_W: runWorkerOnly }
  }
  const bundleFile = join(outDir, 'r7a-r7b.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  // R7a: run_A alone must trigger P0 coordinator_guard_miss_or_compaction and exit 2
  const resA = spawnSync(process.execPath, [
    script, '--run', 'run_A', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(resA.status, 2, `expected exit 2 for run_A compaction P0, got ${resA.status}: ${resA.stderr}`)
  const dataA = JSON.parse(resA.stdout)
  assert.ok(dataA.anomalies.some(a => a.code === 'coordinator_guard_miss_or_compaction' && a.severity === 'P0'))

  // R7b: run_W must pick up worker-hidden's 2 checkpoint conflicts via sessions.items -> flow 92 (both --run and --project)
  const resW = spawnSync(process.execPath, [
    script, '--run', 'run_W', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(resW.status, 0, resW.stderr)
  const dataW = JSON.parse(resW.stdout)
  assert.equal(dataW.units[0].dimensions.flow, 92)
  assert.equal(dataW.jskSummary.checkpointConflicts, 2)

  const resProj = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(resProj.status, 2) // due to run_A's P0
  const dataProj = JSON.parse(resProj.stdout)
  assert.equal(dataProj.units.find(u => u.id === 'run_W').dimensions.flow, 92)
})

test('Round 3 #1 (R2/R6): live --run retry returning {} or mismatched subject.id exits 1 instead of silently using initial fetch', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const extraRepo = mkdtempSync(join(tmpdir(), 'jsk-r3-extra-'))
  t.after(() => rmSync(extraRepo, { recursive: true, force: true }))
  const deletedWt = join(root, 'deleted-wt-r3')
  const fakeBin = join(outDir, 'fake-insighter-r3-retry.mjs')
  writeFileSync(fakeBin, `#!/usr/bin/env node
const args = process.argv.slice(2)
const mode = process.env.RETRY_BAD_MODE
if (args[0] === 'catalog') {
  console.log(JSON.stringify({
    projects: [{ id: 'proj-1', name: 'demo', path: ${JSON.stringify(root)} }],
    workspaces: [{ id: 'wt-1', projectId: 'proj-1', path: ${JSON.stringify(deletedWt)} }]
  }))
  process.exit(0)
}
const extras = []
for (let i = 0; i < args.length; i++) if (args[i] === '--extra-repo') extras.push(args[i + 1])
const isRetry = extras.includes(${JSON.stringify(root)})
if (isRetry) {
  if (mode === 'empty') {
    console.log('{}')
    process.exit(0)
  }
  console.log(JSON.stringify({
    subject: { id: 'run_B', label: 'Wrong Run', workspacePaths: [${JSON.stringify(deletedWt)}], linkCounts: { exact: 1, inferred: 0, unlinked: 0 } },
    facts: { totalTokens: 100_000, costCoveragePct: 100, wallMs: 100_000, llmMs: 60_000, toolMs: 40_000, waitMs: 0, sessionCount: 1, requestCount: 10, taskCount: 1, dispatchCount: 1, reworkTotal: 0 },
    breakdowns: { byRole: [], bottlenecks: [], topSessions: [] },
    eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
    findings: [],
    codeOutput: { attribution: 'worktree_window', commitsCount: 1, filesChanged: 1, insertions: 10, deletions: 0 },
    contextSamples: []
  }))
  process.exit(0)
}
// Initial fetch: valid subject.id=run_A, deleted worktree with zero commits -> triggers main-repo retry
console.log(JSON.stringify({
  subject: { id: 'run_A', label: 'Run A', workspacePaths: [${JSON.stringify(deletedWt)}], linkCounts: { exact: 1, inferred: 0, unlinked: 0 }, coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact', compactionCount: 0 } },
  facts: { totalTokens: 120_000, costCoveragePct: 100, wallMs: 100_000, llmMs: 60_000, toolMs: 40_000, waitMs: 0, sessionCount: 1, requestCount: 10, taskCount: 1, dispatchCount: 1, reworkTotal: 0 },
  breakdowns: { byRole: [{ key: 'implementer', dispatches: 1 }], bottlenecks: [], topSessions: [] },
  eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
  findings: [],
  codeOutput: { attribution: 'worktree_window', commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0 },
  contextSamples: []
}))
`, { mode: 0o755 })

  for (const mode of ['empty', 'mismatch']) {
    const res = spawnSync(process.execPath, [
      script, '--run', 'run_A', '--extra-repo', extraRepo, '--insighter-bin', fakeBin,
      '--out', outDir, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8', env: { ...process.env, RETRY_BAD_MODE: mode } })
    assert.equal(res.status, 1, `retry mode=${mode} must exit 1, got ${res.status}`)
    assert.match(res.stderr, /主仓重试拉取 Run 复盘失败/)
  }
})

test('v1.1 Gain 2a: deduplicates coordinator twin session:* run and promotes stronger committed codeOutput onto parent Orca Run', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })
  const parentRun = structuredClone(base.runRetros.run_test_1)
  parentRun.subject.id = 'run_hybrid_parent'
  parentRun.subject.workspacePaths = [root]
  parentRun.subject.coordinatorLink = { sessionId: 'coord-hybrid-1', status: 'bound_exact', compactionCount: 0 }
  parentRun.facts.totalTokens = 60_000_000
  parentRun.facts.estimatedCostUsd = 29.42
  parentRun.codeOutput = {
    attribution: 'uncommitted_only',
    commitsCount: 0,
    filesChanged: 7,
    insertions: 199,
    deletions: 0,
    costPer100LinesUsd: 14.78
  }

  const coordTwin = structuredClone(base.runRetros.run_test_1)
  coordTwin.subject.id = 'session:coord-hybrid-1'
  coordTwin.subject.workspacePaths = [root]
  delete coordTwin.subject.coordinatorLink
  coordTwin.facts.totalTokens = 68_000_000
  coordTwin.facts.estimatedCostUsd = 26.93
  coordTwin.codeOutput = {
    attribution: 'worktree_window',
    commitsCount: 1,
    filesChanged: 69,
    insertions: 7394,
    deletions: 9089,
    committed: { commitsCount: 1, filesChanged: 62, insertions: 7195, deletions: 9089 },
    costPer100LinesUsd: 0.16
  }

  const independentSessRun = structuredClone(base.runRetros.run_test_1)
  independentSessRun.subject.id = 'session:independent-subagent-tree'
  independentSessRun.subject.workspacePaths = [root]
  delete independentSessRun.subject.coordinatorLink
  independentSessRun.breakdowns.topSessions = [{ sessionId: 'independent-subagent-tree', sharePct: 100 }]
  independentSessRun.breakdowns.bottlenecks = []
  independentSessRun.codeOutput = {
    attribution: 'worktree_window',
    commitsCount: 1,
    filesChanged: 3,
    insertions: 80,
    deletions: 20,
    costPer100LinesUsd: 0.5
  }

  const bundle = {
    catalog: base.catalog,
    runs: {
      totalRunsCount: 3,
      runs: [
        { ...base.runs.runs[0], runId: 'run_hybrid_parent', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'session:coord-hybrid-1', source: 'session', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'session:independent-subagent-tree', source: 'session', workspacePaths: [root] }
      ]
    },
    sessions: {
      items: [
        { sessionId: 'coord-hybrid-1', runId: 'run_hybrid_parent', childSessionIds: ['native-sub-1'], totalTokens: 5_000_000 },
        { ...base.sessions.items[1], sessionId: 'native-sub-1', parentSessionId: 'coord-hybrid-1' },
        { ...base.sessions.items[1], sessionId: 'solo-unrelated-1' }
      ],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    scopeRetro: null,
    runRetros: {
      run_hybrid_parent: parentRun,
      'session:coord-hybrid-1': coordTwin,
      'session:independent-subagent-tree': independentSessRun
    }
  }
  const bundleFile = join(outDir, 'v11-coord-twin.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  const res = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  const ids = data.units.map(u => u.id).sort()
  assert.deepEqual(ids, ['run_hybrid_parent', 'session:independent-subagent-tree', 'session:solo-unrelated-1'])

  const parentUnit = data.units.find(u => u.id === 'run_hybrid_parent')
  assert.equal(parentUnit.dimensions.roi, 100)
  assert.equal(parentUnit.rawMetrics.codeAttribution, 'worktree_window')
  assert.equal(parentUnit.rawMetrics.filesChanged, 69)
  assert.equal(parentUnit.rawMetrics.totalChangedLines, 16483)
  assert.equal(parentUnit.rawMetrics.costPer100LinesUsd, 0.18)
  assert.ok(!parentUnit.deductions.some(d => d.id === 'roi.cost_per_100_lines'))
})

test('v1.1 Gain 2b: deduplicates child worker session:* runs and nested parentSessionId subagents without dropping independent sessions', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })
  const parentRun = structuredClone(base.runRetros.run_test_1)
  parentRun.subject.id = 'run_parent_wave'
  parentRun.subject.workspacePaths = [root]
  parentRun.subject.coordinatorLink = { sessionId: 'coord-w6', status: 'bound_exact', compactionCount: 0 }
  parentRun.breakdowns.topSessions = [{ sessionId: 'worker-top', sharePct: 40 }]
  parentRun.dispatches = [{ dispatchId: 'd2', sessionId: 'worker-dispatch' }]
  parentRun.codeOutput = {
    attribution: 'worktree_window',
    commitsCount: 5,
    filesChanged: 20,
    insertions: 600,
    deletions: 100,
    costPer100LinesUsd: 0.74
  }

  const mkChildWorkerRun = sid => {
    const r = structuredClone(base.runRetros.run_test_1)
    r.subject.id = `session:${sid}`
    r.subject.workspacePaths = [root]
    delete r.subject.coordinatorLink
    r.facts.totalTokens = 12_000_000
    r.breakdowns.topSessions = [{ sessionId: sid, sharePct: 100 }]
    r.breakdowns.bottlenecks = []
    r.codeOutput = { attribution: 'worktree_window', commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0 }
    return r
  }

  const bundle = {
    catalog: base.catalog,
    runs: {
      totalRunsCount: 4,
      runs: [
        { ...base.runs.runs[0], runId: 'run_parent_wave', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'session:worker-top', source: 'session', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'session:worker-dispatch', source: 'session', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'session:worker-linked', source: 'session', workspacePaths: [root] }
      ]
    },
    sessions: {
      items: [
        { ...base.sessions.items[1], sessionId: 'worker-linked', worker: { runId: 'run_parent_wave' } },
        { ...base.sessions.items[1], sessionId: 'nested-sub-of-dispatch', parentSessionId: 'worker-dispatch' },
        { ...base.sessions.items[1], sessionId: 'solo-keep-me' }
      ],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    scopeRetro: null,
    runRetros: {
      run_parent_wave: parentRun,
      'session:worker-top': mkChildWorkerRun('worker-top'),
      'session:worker-dispatch': mkChildWorkerRun('worker-dispatch'),
      'session:worker-linked': mkChildWorkerRun('worker-linked')
    }
  }
  const bundleFile = join(outDir, 'v11-child-workers.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  const res = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.deepEqual(data.units.map(u => u.id).sort(), ['run_parent_wave', 'session:solo-keep-me'])
  assert.equal(data.flowCohort.count, 1)
  assert.equal(data.standaloneCohort.count, 1)
  assert.ok(!data.anomalies.some(a => a.code === 'high_spend_low_yield'))
})

test('v1.1 Gain 1 & 2 live enrichment: strictly verifies --detail full --include-event-graph, distinguishes full vs fallback/truncated loops, and dedupes hidden dispatches', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const now = Date.now()
  const runCallsLog = join(outDir, 'v11-run-calls.jsonl')
  const fakeBin = join(outDir, 'fake-insighter-v11.mjs')
  writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
const now = ${now}
const mode = process.env.V11_ENRICH_MODE || 'full_2rw'
if (args[0] === 'catalog') {
  console.log(JSON.stringify({ projects: [{ id: 'proj-1', name: 'demo', path: ${JSON.stringify(root)} }], workspaces: [] }))
  process.exit(0)
}
if (args[0] === 'runs') {
  console.log(JSON.stringify({
    totalRunsCount: 2,
    runs: [
      { runId: 'run_live_v11', source: 'orca', startedAt: now - 300_000, endedAt: now - 60_000, workerCount: 12, exactCount: 12, workspacePaths: [${JSON.stringify(root)}] },
      { runId: 'session:worker-hidden-11', source: 'session', startedAt: now - 200_000, endedAt: now - 100_000, workerCount: 2, subagentCount: 1, exactCount: 2, workspacePaths: [${JSON.stringify(root)}] }
    ]
  }))
  process.exit(0)
}
if (args[0] === 'sessions') {
  console.log(JSON.stringify({ totalMatched: 0, items: [], linkCoverage: { orcaSourceStatus: 'available' } }))
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'run_live_v11') {
  appendFileSync(${JSON.stringify(runCallsLog)}, JSON.stringify(args) + '\\n')
  if (mode === 'fail') {
    console.error('run detail unavailable')
    process.exit(1)
  }
  const hasFull = args.includes('--detail') && args[args.indexOf('--detail') + 1] === 'full'
  const hasEg = args.includes('--include-event-graph')
  if (!hasFull || !hasEg) {
    console.error('missing required --detail full --include-event-graph flags: ' + JSON.stringify(args))
    process.exit(1)
  }
  if (mode === 'truncated_3err') {
    console.log(JSON.stringify({
      run: { id: 'run_live_v11', coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact' } },
      dispatches: [{ dispatchId: 'd11', sessionId: 'worker-hidden-11' }],
      eventGraph: {
        truncated: true,
        coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: true },
        loops: [
          { id: 'loop_err_0', kind: 'internal_error_streak', rounds: 3 },
          { id: 'loop_err_1', kind: 'internal_error_streak', rounds: 3 },
          { id: 'loop_err_2', kind: 'internal_error_streak', rounds: 3 }
        ]
      }
    }))
    process.exit(0)
  }
  // full_2rw: 5 total loops = 3 error streaks + 2 real rework loops (strictly differs from fallback lower bound 1!)
  console.log(JSON.stringify({
    run: { id: 'run_live_v11', coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact' } },
    dispatches: [{ dispatchId: 'd11', sessionId: 'worker-hidden-11' }],
    eventGraph: {
      coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false },
      loops: [
        { id: 'loop_err_0', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_err_1', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_err_2', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_rw_3', kind: 'cross_agent_rework', rounds: 2 },
        { id: 'loop_rw_4', kind: 'cross_agent_rework', rounds: 2 }
      ]
    }
  }))
  process.exit(0)
}
if (args[0] === 'retro' && args.includes('--run')) {
  const rid = args[args.indexOf('--run') + 1]
  if (rid === 'session:worker-hidden-11') {
    console.log(JSON.stringify({
      subject: { id: rid, label: 'Hidden worker', startedAt: now - 200_000, endedAt: now - 100_000, workspacePaths: [${JSON.stringify(root)}], linkCounts: { exact: 2, inferred: 0, unlinked: 0 } },
      facts: { totalTokens: 10_000_000, estimatedCostUsd: 4.0, costCoveragePct: 100, wallMs: 100_000, llmMs: 60_000, toolMs: 40_000, waitMs: 0, sessionCount: 2, requestCount: 20, taskCount: 1, dispatchCount: 1, reworkTotal: 0, cacheHitRate: 0.9 },
      breakdowns: { byRole: [], bottlenecks: [], topSessions: [{ sessionId: 'worker-hidden-11', sharePct: 100 }] },
      eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: false, hasLegacyV6Files: false, truncated: false } },
      findings: [],
      codeOutput: { attribution: 'worktree_window', commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0 },
      contextSamples: []
    }))
    process.exit(0)
  }
  console.log(JSON.stringify({
    subject: { id: 'run_live_v11', label: 'Live v11 Run', startedAt: now - 300_000, endedAt: now - 60_000, workspacePaths: [${JSON.stringify(root)}], linkCounts: { exact: 12, inferred: 0, unlinked: 0 }, coordinatorLink: { sessionId: 'coord-1', status: 'bound_exact', compactionCount: 0 } },
    facts: { totalTokens: 200_000, estimatedCostUsd: 1.0, costCoveragePct: 100, wallMs: 200_000, llmMs: 120_000, toolMs: 60_000, waitMs: 20_000, sessionCount: 12, requestCount: 20, taskCount: 4, dispatchCount: 12, reworkTotal: 2, followUpCount: 2, maxChainDepth: 2, toolErrorCount: 4, consecutiveToolErrorMax: 3, cacheHitRate: 0.9, parallelismRatio: 1.8 },
    breakdowns: { byRole: [{ key: 'implementer', dispatches: 12 }], bottlenecks: [], topSessions: [{ sessionId: 'coord-1', sharePct: 50 }] },
    eventGraphSummary: {
      loopCount: 5,
      topIssues: [
        { nodeId: 'e0', loopId: 'loop_err_0', kind: 'error', label: '3x' },
        { nodeId: 'e1', loopId: 'loop_err_1', kind: 'error', label: '3x' },
        { nodeId: 'e2', loopId: 'loop_err_2', kind: 'error', label: '3x' }
      ],
      coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false }
    },
    findings: [{ id: 'rework_errors.ping_pong_loop' }, { id: 'rework_errors.tool_error_loop' }],
    codeOutput: { attribution: 'worktree_window', commitsCount: 2, filesChanged: 5, insertions: 200, deletions: 20, costPer100LinesUsd: 0.45 },
    contextSamples: []
  }))
  process.exit(0)
}
console.log('{}')
`, { mode: 0o755 })

  // 1. Scope mode with full enrichment: 5 loops = 3 err + 2 rework -> loopCount=2 (P0, exit 2), hidden worker deduped
  const scopeRes = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0',
    '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, V11_ENRICH_MODE: 'full_2rw' } })
  assert.equal(scopeRes.status, 2, scopeRes.stderr)
  const scopeData = JSON.parse(scopeRes.stdout)
  assert.deepEqual(scopeData.units.map(u => u.id), ['run_live_v11'])
  assert.equal(scopeData.units[0].rawMetrics.loopCount, 2)
  assert.equal(scopeData.units[0].rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(scopeData.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P0')

  // 2. Single --run mode with full enrichment also produces loopCount=2 (P0, exit 2)
  const runRes = spawnSync(process.execPath, [
    script, '--run', 'run_live_v11', '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, V11_ENRICH_MODE: 'full_2rw' } })
  assert.equal(runRes.status, 2, runRes.stderr)
  const runData = JSON.parse(runRes.stdout)
  assert.equal(runData.units[0].rawMetrics.loopCount, 2)
  assert.equal(runData.units[0].rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(runData.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P0')

  // Verify mock CLI actually received --detail full --include-event-graph in BOTH scope and --run modes
  const loggedCalls = readFileSync(runCallsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(loggedCalls.length, 2)
  for (const callArgs of loggedCalls) {
    assert.ok(callArgs.includes('--detail') && callArgs[callArgs.indexOf('--detail') + 1] === 'full', JSON.stringify(callArgs))
    assert.ok(callArgs.includes('--include-event-graph'), JSON.stringify(callArgs))
  }

  // 3. Fallback when run detail fetch fails: stays at proven lower bound loopCount=1 (P1, exit 0), never false P0 (5-3=2)
  const failRes = spawnSync(process.execPath, [
    script, '--run', 'run_live_v11', '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, V11_ENRICH_MODE: 'fail' } })
  assert.equal(failRes.status, 0, failRes.stderr)
  const failData = JSON.parse(failRes.stdout)
  assert.equal(failData.units[0].rawMetrics.loopCount, 1)
  assert.equal(failData.units[0].rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(failData.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P1')

  // 4. Truncated eventGraph.loops returning only 3 errors + ping_pong_loop finding: keeps proven lower bound 1 (P1, not 0) + event_graph_truncated blindSpot
  const truncRes = spawnSync(process.execPath, [
    script, '--run', 'run_live_v11', '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, V11_ENRICH_MODE: 'truncated_3err' } })
  assert.equal(truncRes.status, 0, truncRes.stderr)
  const truncData = JSON.parse(truncRes.stdout)
  assert.equal(truncData.units[0].rawMetrics.loopCount, 1)
  assert.equal(truncData.units[0].rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(truncData.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P1')
  assert.ok(truncData.confidence.blindSpots.includes('event_graph_truncated'), JSON.stringify(truncData.confidence.blindSpots))
})

test('W2 R1 #1: coordinator twin codeOutput NEVER overwrites existing-worktree exact_worktree/worktree_window zero-commit result', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })

  for (const attr of ['exact_worktree', 'worktree_window']) {
    const parentRun = structuredClone(base.runRetros.run_test_1)
    parentRun.subject.id = `run_zero_${attr}`
    parentRun.subject.workspacePaths = [root]
    parentRun.subject.coordinatorLink = { sessionId: 'coord-zero-1', status: 'bound_exact', compactionCount: 0 }
    parentRun.facts.totalTokens = 260_000
    parentRun.codeOutput = { attribution: attr, commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0 }

    const coordTwin = structuredClone(base.runRetros.run_test_1)
    coordTwin.subject.id = 'session:coord-zero-1'
    coordTwin.subject.workspacePaths = [root]
    delete coordTwin.subject.coordinatorLink
    coordTwin.codeOutput = {
      attribution: 'worktree_window',
      commitsCount: 2,
      filesChanged: 10,
      insertions: 500,
      deletions: 100,
      committed: { commitsCount: 2, filesChanged: 10, insertions: 500, deletions: 100 },
      costPer100LinesUsd: 0.5
    }

    const bundle = {
      catalog: base.catalog,
      runs: {
        totalRunsCount: 2,
        runs: [
          { ...base.runs.runs[0], runId: parentRun.subject.id, workspacePaths: [root] },
          { ...base.runs.runs[0], runId: 'session:coord-zero-1', source: 'session', workspacePaths: [root] }
        ]
      },
      sessions: {
        items: [{ sessionId: 'coord-zero-1', runId: parentRun.subject.id, totalTokens: 100_000 }],
        linkCoverage: { orcaSourceStatus: 'available' }
      },
      scopeRetro: null,
      runRetros: { [parentRun.subject.id]: parentRun, 'session:coord-zero-1': coordTwin }
    }
    const bundleFile = join(outDir, `w2r1-1-${attr}.json`)
    writeFileSync(bundleFile, JSON.stringify(bundle))
    const res = spawnSync(process.execPath, [
      script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.deepEqual(data.units.map(u => u.id), [parentRun.subject.id])
    assert.equal(data.units[0].dimensions.roi, 75, `${attr} real zero-change must keep ROI=75`)
    assert.equal(data.units[0].rawMetrics.filesChanged, 0)
    assert.ok(data.anomalies.some(a => a.code === 'high_spend_low_yield'), `${attr} must still report high_spend_low_yield`)
  }
})

test('W2 R1 #2: shared coordinator twin disambiguates by explicit runId and time overlap (order-independent) and skips promotion when ambiguous', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })
  const t0 = Date.now() - 8 * 3600_000
  const mkParent = (id, startMs, endMs) => {
    const r = structuredClone(base.runRetros.run_test_1)
    r.subject.id = id
    r.subject.workspacePaths = [root]
    r.subject.startedAt = startMs
    r.subject.endedAt = endMs
    r.subject.coordinatorLink = { sessionId: 'coord-shared', status: 'bound_exact', compactionCount: 0 }
    r.facts.estimatedCostUsd = 10.0
    r.codeOutput = { attribution: 'uncommitted_only', commitsCount: 0, filesChanged: 2, insertions: 50, deletions: 0, costPer100LinesUsd: 20.0 }
    return r
  }
  const mkTwin = (startMs, endMs) => {
    const r = structuredClone(base.runRetros.run_test_1)
    r.subject.id = 'session:coord-shared'
    r.subject.workspacePaths = [root]
    r.subject.startedAt = startMs
    r.subject.endedAt = endMs
    delete r.subject.coordinatorLink
    r.codeOutput = {
      attribution: 'worktree_window',
      commitsCount: 1,
      filesChanged: 20,
      insertions: 1000,
      deletions: 0,
      committed: { commitsCount: 1, filesChanged: 20, insertions: 1000, deletions: 0 },
      costPer100LinesUsd: 0.5
    }
    return r
  }

  // 2a. Explicit runId=run_B & disjoint time windows: order [A, B] AND [B, A] must BOTH promote to run_B only
  for (const order of [['run_A', 'run_B'], ['run_B', 'run_A']]) {
    const runA = mkParent('run_A', t0, t0 + 3600_000)
    const runB = mkParent('run_B', t0 + 4 * 3600_000, t0 + 5 * 3600_000)
    const twin = mkTwin(t0 + 4 * 3600_000, t0 + 5 * 3600_000 + 30_000)
    const map = { run_A: runA, run_B: runB }
    const runRetros = {}
    for (const id of order) runRetros[id] = map[id]
    runRetros['session:coord-shared'] = twin
    const bundle = {
      catalog: base.catalog,
      runs: { totalRunsCount: 3, runs: order.map(id => ({ ...base.runs.runs[0], runId: id, workspacePaths: [root] })) },
      sessions: {
        items: [{ sessionId: 'coord-shared', runId: 'run_B', startedAt: twin.subject.startedAt, endedAt: twin.subject.endedAt }],
        linkCoverage: { orcaSourceStatus: 'available' }
      },
      scopeRetro: null,
      runRetros
    }
    const f = join(outDir, `w2r1-2a-${order.join('-')}.json`)
    writeFileSync(f, JSON.stringify(bundle))
    const res = spawnSync(process.execPath, [script, '--project', 'demo', '--bundle', f, '--out', outDir, '--no-gh', '--no-ledger', '--json'], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.deepEqual(data.units.map(u => u.id).sort(), ['run_A', 'run_B'])
    const uA = data.units.find(u => u.id === 'run_A')
    const uB = data.units.find(u => u.id === 'run_B')
    assert.equal(uA.rawMetrics.codeAttribution, 'uncommitted_only', `order=${order}: run_A must NOT steal run_B twin`)
    assert.equal(uB.rawMetrics.codeAttribution, 'worktree_window', `order=${order}: run_B must receive promoted twin`)
    assert.equal(uB.rawMetrics.totalChangedLines, 1000)
  }

  // 2b. Ambiguous shared coordinator (both overlap & no unique explicit runId): still deduped, NEITHER promoted
  const runA2 = mkParent('run_A', t0, t0 + 3600_000)
  const runB2 = mkParent('run_B', t0 + 1800_000, t0 + 4200_000)
  const twinAmb = mkTwin(t0 + 1800_000, t0 + 3600_000)
  const ambBundle = {
    catalog: base.catalog,
    runs: {
      totalRunsCount: 3,
      runs: [
        { ...base.runs.runs[0], runId: 'run_A', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'run_B', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'session:coord-shared', source: 'session', workspacePaths: [root] }
      ]
    },
    sessions: { items: [], linkCoverage: { orcaSourceStatus: 'available' } },
    scopeRetro: null,
    runRetros: { run_A: runA2, run_B: runB2, 'session:coord-shared': twinAmb }
  }
  const fAmb = join(outDir, 'w2r1-2b-ambiguous.json')
  writeFileSync(fAmb, JSON.stringify(ambBundle))
  const resAmb = spawnSync(process.execPath, [script, '--project', 'demo', '--bundle', fAmb, '--out', outDir, '--no-gh', '--no-ledger', '--json'], { encoding: 'utf8' })
  assert.equal(resAmb.status, 0, resAmb.stderr)
  const dataAmb = JSON.parse(resAmb.stdout)
  assert.deepEqual(dataAmb.units.map(u => u.id).sort(), ['run_A', 'run_B'])
  for (const u of dataAmb.units) {
    assert.equal(u.rawMetrics.codeAttribution, 'uncommitted_only', `${u.id} must NOT receive ambiguous twin codeOutput`)
  }
})

test('W2 R1 #3: promoted twin codeOutput sets costPer100LinesUsd to null when parent cost is null/non-finite', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })
  const parentRun = structuredClone(base.runRetros.run_test_1)
  parentRun.subject.id = 'run_null_cost'
  parentRun.subject.workspacePaths = [root]
  parentRun.subject.coordinatorLink = { sessionId: 'coord-null-cost', status: 'bound_exact', compactionCount: 0 }
  parentRun.facts.estimatedCostUsd = null
  parentRun.codeOutput = { attribution: 'uncommitted_only', commitsCount: 0, filesChanged: 1, insertions: 10, deletions: 0, costPer100LinesUsd: null }

  const coordTwin = structuredClone(base.runRetros.run_test_1)
  coordTwin.subject.id = 'session:coord-null-cost'
  coordTwin.subject.workspacePaths = [root]
  delete coordTwin.subject.coordinatorLink
  coordTwin.codeOutput = {
    attribution: 'worktree_window',
    commitsCount: 1,
    filesChanged: 5,
    insertions: 100,
    deletions: 0,
    committed: { commitsCount: 1, filesChanged: 5, insertions: 100, deletions: 0 },
    costPer100LinesUsd: 20.0
  }

  const bundle = {
    catalog: base.catalog,
    runs: {
      totalRunsCount: 2,
      runs: [
        { ...base.runs.runs[0], runId: 'run_null_cost', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'session:coord-null-cost', source: 'session', workspacePaths: [root] }
      ]
    },
    sessions: {
      items: [{ sessionId: 'coord-null-cost', runId: 'run_null_cost' }],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    scopeRetro: null,
    runRetros: { run_null_cost: parentRun, 'session:coord-null-cost': coordTwin }
  }
  const f = join(outDir, 'w2r1-3-null-cost.json')
  writeFileSync(f, JSON.stringify(bundle))
  const res = spawnSync(process.execPath, [script, '--project', 'demo', '--bundle', f, '--out', outDir, '--no-gh', '--no-ledger', '--json'], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.units[0].rawMetrics.codeAttribution, 'worktree_window')
  assert.equal(data.units[0].rawMetrics.costPer100LinesUsd, null)
  assert.equal(data.units[0].dimensions.roi, 100)
  assert.ok(!data.units[0].deductions.some(d => d.id === 'roi.cost_per_100_lines'))
})

test('W2 R2 #2a: twin codeOutput is NOT promoted to remaining Run A when explicit runId conflicts or time spans are disjoint', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })
  const t0 = Date.now() - 8 * 3600_000

  const mkCase = (name, { explicitRunId = null, twinStart, twinEnd }) => {
    const runA = structuredClone(base.runRetros.run_test_1)
    runA.subject.id = 'run_A'
    runA.subject.workspacePaths = [root]
    runA.subject.startedAt = t0
    runA.subject.endedAt = t0 + 3600_000
    runA.subject.coordinatorLink = { sessionId: 'coord-shared', status: 'bound_exact', compactionCount: 0 }
    runA.facts.estimatedCostUsd = 10.0
    runA.codeOutput = { attribution: 'uncommitted_only', commitsCount: 0, filesChanged: 2, insertions: 50, deletions: 0, costPer100LinesUsd: 20.0 }

    const twin = structuredClone(base.runRetros.run_test_1)
    twin.subject.id = 'session:coord-shared'
    twin.subject.workspacePaths = [root]
    twin.subject.startedAt = twinStart
    twin.subject.endedAt = twinEnd
    delete twin.subject.coordinatorLink
    twin.codeOutput = {
      attribution: 'worktree_window',
      commitsCount: 1,
      filesChanged: 20,
      insertions: 1000,
      deletions: 0,
      committed: { commitsCount: 1, filesChanged: 20, insertions: 1000, deletions: 0 },
      costPer100LinesUsd: 0.5
    }

    const bundle = {
      catalog: base.catalog,
      runs: {
        totalRunsCount: 2,
        runs: [
          { ...base.runs.runs[0], runId: 'run_A', workspacePaths: [root] },
          { ...base.runs.runs[0], runId: 'session:coord-shared', source: 'session', workspacePaths: [root] }
        ]
      },
      sessions: {
        items: explicitRunId
          ? [{ sessionId: 'coord-shared', runId: explicitRunId, startedAt: twinStart, endedAt: twinEnd }]
          : [],
        linkCoverage: { orcaSourceStatus: 'available' }
      },
      scopeRetro: null,
      runRetros: { run_A: runA, 'session:coord-shared': twin }
    }
    const f = join(outDir, `w2r2-2a-${name}.json`)
    writeFileSync(f, JSON.stringify(bundle))
    const res = spawnSync(process.execPath, [script, '--project', 'demo', '--bundle', f, '--out', outDir, '--no-gh', '--no-ledger', '--json'], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.deepEqual(data.units.map(u => u.id), ['run_A'])
    assert.equal(data.units[0].rawMetrics.codeAttribution, 'uncommitted_only', `${name}: must NOT promote conflicting/disjoint twin to run_A`)
  }

  // Conflict: explicit runId=run_B (run_B missing from window), even if overlapping
  mkCase('explicit-conflict', { explicitRunId: 'run_B_filtered_out', twinStart: t0, twinEnd: t0 + 3600_000 })
  // Disjoint time span: no explicit runId, twin ran 4h later than run_A
  mkCase('disjoint-time', { explicitRunId: null, twinStart: t0 + 4 * 3600_000, twinEnd: t0 + 5 * 3600_000 })
})

test('W2 R2 #2b: transitive parentSessionId closure never leaks child worker with explicit runId=B into shared-coordinator Run A', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const sessionsDir = join(root, '.git', 'jsk-sessions')
  const nowIso = new Date().toISOString()
  // Unscoped skill_drift event on worker-B (no ev.runId) must attribute ONLY to run_B, never run_A
  writeFileSync(join(sessionsDir, 'events.jsonl'), [
    JSON.stringify({ ts: nowIso, kind: 'skill_drift', sessionKey: sha256('worker-B') })
  ].join('\n') + '\n')

  const base = makeBundle(root, root, { badRun: false })
  const mkParent = id => {
    const r = structuredClone(base.runRetros.run_test_1)
    r.subject.id = id
    r.subject.workspacePaths = [root]
    r.subject.coordinatorLink = { sessionId: 'coord-shared', status: 'bound_exact', compactionCount: 0 }
    r.breakdowns.topSessions = [{ sessionId: 'coord-shared', sharePct: 100 }]
    r.breakdowns.bottlenecks = []
    r.codeOutput = { attribution: 'worktree_window', commitsCount: 1, filesChanged: 2, insertions: 40, deletions: 5, costPer100LinesUsd: 1.0 }
    return r
  }

  const bundle = {
    catalog: base.catalog,
    runs: {
      totalRunsCount: 2,
      runs: [
        { ...base.runs.runs[0], runId: 'run_A', workspacePaths: [root] },
        { ...base.runs.runs[0], runId: 'run_B', workspacePaths: [root] }
      ]
    },
    sessions: {
      items: [
        { sessionId: 'coord-shared', linkRunIds: ['run_A', 'run_B'], childSessionIds: ['worker-B'] },
        { sessionId: 'worker-B', parentSessionId: 'coord-shared', runId: 'run_B' }
      ],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    scopeRetro: null,
    runRetros: { run_A: mkParent('run_A'), run_B: mkParent('run_B') }
  }
  const f = join(outDir, 'w2r2-2b-closure.json')
  writeFileSync(f, JSON.stringify(bundle))
  const res = spawnSync(process.execPath, [script, '--project', 'demo', '--bundle', f, '--out', outDir, '--no-gh', '--no-ledger', '--json'], { encoding: 'utf8' })
  assert.equal(res.status, 2, res.stderr) // exit 2 due to run_B's P0 skill_drift
  const data = JSON.parse(res.stdout)
  const uA = data.units.find(u => u.id === 'run_A')
  const uB = data.units.find(u => u.id === 'run_B')
  assert.equal(uA.dimensions.flow, 100, 'run_A must NOT inherit worker-B skill_drift via shared coordinator closure')
  assert.ok(!uA.anomalies.some(a => a.code === 'skill_drift_detected'))
  assert.equal(uB.dimensions.flow, 85)
  assert.ok(uB.anomalies.some(a => a.code === 'skill_drift_detected' && a.severity === 'P0'))
})

test('W2 R2 #4c: offline --bundle setting only eventGraph.coverage.truncated=true surfaces in BOTH scoring and confidence blindSpots', t => {
  const { root, outDir } = makeFixtureRepo(t)
  const base = makeBundle(root, root, { badRun: false })
  const run = structuredClone(base.runRetros.run_test_1)
  run.subject.workspacePaths = [root]
  run.codeOutput = { attribution: 'worktree_window', commitsCount: 1, filesChanged: 2, insertions: 40, deletions: 5, costPer100LinesUsd: 1.0 }
  run.eventGraphSummary = { loopCount: 3, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } }
  run.eventGraph = {
    coverage: { truncated: true },
    loops: [{ id: 'loop_err_0', kind: 'internal_error_streak', rounds: 3 }]
  }
  run.findings = [{ id: 'rework_errors.ping_pong_loop' }]

  const bundle = {
    catalog: base.catalog,
    runs: { totalRunsCount: 1, runs: [{ ...base.runs.runs[0], workspacePaths: [root] }] },
    sessions: { items: [], linkCoverage: { orcaSourceStatus: 'available' } },
    scopeRetro: null,
    runRetros: { run_test_1: run }
  }
  const f = join(outDir, 'w2r2-4c-bundle-trunc.json')
  writeFileSync(f, JSON.stringify(bundle))
  const res = spawnSync(process.execPath, [script, '--project', 'demo', '--bundle', f, '--out', outDir, '--no-gh', '--no-ledger', '--json'], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.units[0].rawMetrics.loopCount, 1)
  assert.ok(data.confidence.blindSpots.includes('event_graph_truncated'), JSON.stringify(data.confidence.blindSpots))
})
