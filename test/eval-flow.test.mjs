import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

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

function makeBundle(repoRoot, deletedWt, { badRun = false, nowMs = Date.now() - 10_000 } = {}) {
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
        startedAt: nowMs - 600_000,
        endedAt: nowMs,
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
          startedAt: nowMs - 600_000,
          endedAt: nowMs,
          totalTokens: 150_000
        },
        {
          sessionId: 'solo-eng-1',
          title: 'Standalone fix',
          status: 'completed',
          startedAt: nowMs - 500_000,
          endedAt: nowMs - 380_000,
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
          startedAt: nowMs - 100_000,
          endedAt: nowMs - 97_000,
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
  const testSnapIso = new Date(Date.now() + 60_000).toISOString()
  writeFileSync(bundleOk, JSON.stringify(makeBundle(root, deletedWt, { badRun: false })))

  const okRes = spawnSync(process.execPath, [
    script, '--worktree', deletedWt, '--bundle', bundleOk, '--snapshot-at', testSnapIso, '--out', outDir, '--no-gh', '--json'
  ], { encoding: 'utf8' })
  assert.equal(okRes.status, 0, okRes.stderr)
  const okJson = JSON.parse(okRes.stdout)
  assert.equal(okJson.schemaVersion, '2.0.0')
  assert.equal(okJson.formulaVersion, '2.0.0')
  assert.equal(okJson.alert.exitCode, 0)
  assert.equal(okJson.flowCohort.count, 1)
  assert.equal(okJson.standaloneCohort.count, 1)
  assert.equal(okJson.excludedTrivialCount, 1)
  assert.equal(okJson.skillsLock.primaryHash, 'deadbeef0123456789abcdef')
  // A04: guard_denied alone MUST NOT auto-endorse guard_saved
  assert.deepEqual(okJson.positiveEndorsements, [])
  assert.equal(okJson.guardSummary.guardDeniedCount, 1)
  assert.equal(okJson.guardSummary.status, 'needs_review')
  assert.ok(okJson.confidence.blindSpots.includes('target_worktree_deleted_using_main_repo_fallback'))
  assert.ok(okJson.confidence.blindSpots.includes('request_level_granularity_missing'))
  assert.ok(existsSync(okJson.paths.ledger))

  const bundleBad = join(outDir, 'bundle-bad.json')
  const badObj = makeBundle(root, deletedWt, { badRun: true })
  badObj.sessions.items[0].sessionId = 'coord-bad'
  badObj.runRetros.run_test_1.subject.coordinatorLink.sessionId = 'coord-bad'
  badObj.runRetros.run_test_1.breakdowns.bottlenecks = [{ sessionId: 'coord-bad', wallMs: 150_000, sharePct: 50 }]
  badObj.runRetros.run_test_1.breakdowns.topSessions = [{ sessionId: 'coord-bad', sharePct: 50 }]
  writeFileSync(bundleBad, JSON.stringify(badObj))
  const badRes = spawnSync(process.execPath, [
    script, '--worktree', deletedWt, '--bundle', bundleBad, '--snapshot-at', testSnapIso, '--out', outDir, '--no-gh', '--json'
  ], { encoding: 'utf8' })
  assert.equal(badRes.status, 2, badRes.stderr)
  const badJson = JSON.parse(badRes.stdout)
  assert.equal(badJson.alert.triggered, true)
  assert.ok(badJson.majorEvents.some(m => m.kind === 'coordinator_guard_miss_or_compaction'))
  assert.ok(badJson.paths.report && existsSync(badJson.paths.report))
  // Same scope/window/metricMode replayed -> ledger deduplicates in place (1 line, not 2!)
  const ledgerLines = readFileSync(okJson.paths.ledger, 'utf8').trim().split('\n')
  assert.equal(ledgerLines.length, 1)
  assert.match(readFileSync(badJson.paths.report, 'utf8'), /# \/jsk-retro v2/)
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
  assert.deepEqual(data.positiveEndorsements, [])
  assert.equal(data.guardSummary.guardDeniedCount, 1)
  assert.equal(data.guardSummary.status, 'needs_review')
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
  assert.equal(data.units[0].rawMetrics.codeAttribution, 'unavailable')
  assert.ok(!data.anomalies.some(a => a.code === 'high_spend_low_yield'))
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
  assert.equal(data.units[0].score, null)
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
  assert.equal(data.units[0].score, null)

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

  // Project scope: run_A attributes checkpoint=2 & merge_gate blocked=2; run_B stays 0 (pending/timeout/unattributed ignored)
  const projRes = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(projRes.status, 0, projRes.stderr)
  const projData = JSON.parse(projRes.stdout)
  const uA = projData.units.find(u => u.id === 'run_A')
  const uB = projData.units.find(u => u.id === 'run_B')
  assert.equal(uA.jsk.checkpointConflicts, 2)
  assert.equal(uA.jsk.mergeGateBlockedCount, 2)
  assert.equal(uB.jsk.checkpointConflicts, 0)
  assert.equal(uB.jsk.mergeGateBlockedCount, 0)
  assert.equal(uB.jsk.mergeGatePendingCount, 4)
  assert.equal(uB.jsk.mergeGateTimeoutCount, 2)
  assert.equal(projData.jskSummary.checkpointConflicts, 4) // includes unattributed in project summary
  assert.equal(projData.jskSummary.mergeGateBlockedCount, 2)
  assert.equal(projData.jskSummary.mergeGatePendingCount, 4)
  assert.equal(projData.jskSummary.mergeGateTimeoutCount, 2)

  // Single --run B: does NOT inherit unattributed whole-repo checkpoint conflicts in jsk or jskSummary
  const runBRes = spawnSync(process.execPath, [
    script, '--run', 'run_B', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(runBRes.status, 0, runBRes.stderr)
  const runBData = JSON.parse(runBRes.stdout)
  assert.equal(runBData.units[0].jsk.checkpointConflicts, 0)
  assert.equal(runBData.units[0].jsk.mergeGateBlockedCount, 0)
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
  // Base 100 - 22 (low_exact_link_ratio:10%) - 5 (no-gh) - 22 (request_level_granularity_missing) = 51
  assert.equal(data.confidence.score, 51)
  assert.ok(data.confidence.blindSpots.includes('low_exact_link_ratio:10%'), JSON.stringify(data.confidence.blindSpots))
  assert.ok(data.confidence.blindSpots.includes('request_level_granularity_missing'), JSON.stringify(data.confidence.blindSpots))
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
  // No global -22 penalty from unrelated bundle.sessions.linkCoverage (100 - 5 no-gh - 22 request_level_granularity_missing = 73)
  assert.equal(data.confidence.score, 73)
  assert.ok(!data.confidence.blindSpots.some(b => b.includes('exact_link_ratio')), JSON.stringify(data.confidence.blindSpots))
  assert.ok(data.confidence.blindSpots.includes('request_level_granularity_missing'), JSON.stringify(data.confidence.blindSpots))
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
      coordinatorLink: { sessionId: isNew ? 'coord-new-p0' : 'coord-1', status: 'bound_exact', compactionCount: isNew ? 1 : 0 }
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
  assert.equal(data.units[0].rawMetrics.filesChanged, 0)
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

  // R7b: run_W must pick up worker-hidden's 2 checkpoint conflicts via sessions.items (both --run and --project)
  const resW = spawnSync(process.execPath, [
    script, '--run', 'run_W', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(resW.status, 0, resW.stderr)
  const dataW = JSON.parse(resW.stdout)
  assert.equal(dataW.units[0].jsk.checkpointConflicts, 2)
  assert.equal(dataW.jskSummary.checkpointConflicts, 2)

  const resProj = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', bundleFile, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(resProj.status, 2) // due to run_A's P0
  const dataProj = JSON.parse(resProj.stdout)
  assert.equal(dataProj.units.find(u => u.id === 'run_W').jsk.checkpointConflicts, 2)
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
  assert.equal(parentUnit.rawMetrics.codeAttribution, 'worktree_window')
  assert.equal(parentUnit.rawMetrics.filesChanged, 69)
  assert.equal(parentUnit.rawMetrics.totalChangedLines, 16483)
  assert.equal(parentUnit.rawMetrics.costPer100LinesUsd, 0.18)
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

  // 1. Scope mode with full enrichment: 5 loops = 3 err + 2 rework -> loopCount=2 (P1 diagnostic), hidden worker deduped
  const scopeRes = spawnSync(process.execPath, [
    script, '--project', 'demo', '--since-hours', '24', '--until-hours', '0',
    '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, V11_ENRICH_MODE: 'full_2rw' } })
  assert.equal(scopeRes.status, 0, scopeRes.stderr)
  const scopeData = JSON.parse(scopeRes.stdout)
  assert.deepEqual(scopeData.units.map(u => u.id), ['run_live_v11'])
  assert.equal(scopeData.units[0].rawMetrics.loopCount, 2)
  assert.equal(scopeData.units[0].rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(scopeData.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P1')

  // 2. Single --run mode with full enrichment also produces loopCount=2 (P1 diagnostic)
  const runRes = spawnSync(process.execPath, [
    script, '--run', 'run_live_v11', '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, V11_ENRICH_MODE: 'full_2rw' } })
  assert.equal(runRes.status, 0, runRes.stderr)
  const runData = JSON.parse(runRes.stdout)
  assert.equal(runData.units[0].rawMetrics.loopCount, 2)
  assert.equal(runData.units[0].rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(runData.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P1')

  // Verify mock CLI actually received --detail full --include-event-graph in BOTH scope and --run modes
  const loggedCalls = readFileSync(runCallsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(loggedCalls.length, 2)
  for (const callArgs of loggedCalls) {
    assert.ok(callArgs.includes('--detail') && callArgs[callArgs.indexOf('--detail') + 1] === 'full', JSON.stringify(callArgs))
    assert.ok(callArgs.includes('--include-event-graph'), JSON.stringify(callArgs))
  }

  // 3. Fallback when run detail fetch fails: stays at proven lower bound loopCount=1 (P2 diagnostic, never false 5-3=2)
  const failRes = spawnSync(process.execPath, [
    script, '--run', 'run_live_v11', '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, V11_ENRICH_MODE: 'fail' } })
  assert.equal(failRes.status, 0, failRes.stderr)
  const failData = JSON.parse(failRes.stdout)
  assert.equal(failData.units[0].rawMetrics.loopCount, 1)
  assert.equal(failData.units[0].rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(failData.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P2')

  // 4. Truncated eventGraph.loops returning only 3 errors + ping_pong_loop finding: keeps proven lower bound 1 (P2, not 0) + event_graph_truncated blindSpot
  const truncRes = spawnSync(process.execPath, [
    script, '--run', 'run_live_v11', '--insighter-bin', fakeBin, '--out', outDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8', env: { ...process.env, V11_ENRICH_MODE: 'truncated_3err' } })
  assert.equal(truncRes.status, 0, truncRes.stderr)
  const truncData = JSON.parse(truncRes.stdout)
  assert.equal(truncData.units[0].rawMetrics.loopCount, 1)
  assert.equal(truncData.units[0].rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(truncData.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P2')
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
  assert.equal(data.units[0].score, null)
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
  assert.equal(uA.jsk.skillDriftCount, 0, 'run_A must NOT inherit worker-B skill_drift via shared coordinator closure')
  assert.ok(!uA.anomalies.some(a => a.code === 'skill_drift_detected'))
  assert.equal(uB.jsk.skillDriftCount, 1)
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


// === Stage 2 v2 Comprehensive Desensitized Tests (P01–P17) ===

import { buildShortLabels, computeLedgerDedupeKey, dedupeRequests, discoverGitDeliveries, evaluateFromBundle, fetchInsighterRequests, writeFileAtomic } from '../skills/jsk-retro/scripts/eval-flow.mjs'

const SNAP_ISO = '2027-01-02T08:00:00.000Z'
const SNAP_MS = Date.parse(SNAP_ISO)
const TREE_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const TREE_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const TREE_C = 'cccccccccccccccccccccccccccccccccccccccc'

function makeGitRepoWithOrigin(t, remoteUrl) {
  const root = mkdtempSync(join(tmpdir(), 'jsk-v2-repo-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  spawnSync('git', ['init', '-b', 'main'], { cwd: root })
  spawnSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: root })
  spawnSync('git', ['config', 'user.name', 'Dev'], { cwd: root })
  if (remoteUrl) spawnSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: root })
  const sessionsDir = join(root, '.git', 'jsk-sessions')
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(join(root, 'skills-lock.json'), JSON.stringify({
    version: 2,
    skills: { 'jsk-workflow-orca': { computedHash: 'feedface0011223344556677', commit: '1111111' } }
  }))
  writeFileSync(join(root, 'README.md'), 'init\n')
  spawnSync('git', ['add', 'README.md', 'skills-lock.json'], { cwd: root })
  spawnSync('git', ['commit', '-m', 'chore: init'], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: '2027-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2027-01-01T00:00:00Z' }
  })
  return { root, sessionsDir }
}

function makeBaseV2Delivery(overrides = {}) {
  return {
    repo: 'org/alpha',
    prNumber: 101,
    mergedAt: '2027-01-02T04:00:00.000Z',
    mergeTreeSha: TREE_A,
    title: 'feat: sample delivery',
    runIds: ['run_1'],
    sessionIds: ['sess_1'],
    ...overrides
  }
}

test('P01: --list-scope supports multi-select, empty selection disables generate, and previews deduped totals', t => {
  const { root } = makeGitRepoWithOrigin(t, 'https://github.com/org/alpha.git')
  const outDir = mkdtempSync(join(tmpdir(), 'jsk-p01-out-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const tBase = SNAP_MS - 3600_000

  const bundle = {
    catalog: { projects: [{ id: 'p1', name: 'alpha', path: root }], workspaces: [] },
    runs: {
      runs: [
        { runId: 'run_w1', source: 'orca', objective: 'Wave 1', startedAt: tBase, endedAt: tBase + 600_000 },
        { runId: 'run_w2', source: 'orca', objective: 'Wave 2', startedAt: tBase, endedAt: tBase + 600_000 },
        { runId: 'run_w3', source: 'orca', objective: 'Wave 3', startedAt: tBase, endedAt: tBase + 600_000 }
      ]
    },
    sessions: {
      items: [
        { sessionId: 's_w1', runId: 'run_w1', title: 'W1 session', startedAt: tBase, endedAt: tBase + 100_000 },
        { sessionId: 's_w2', runId: 'run_w2', title: 'W2 session', startedAt: tBase, endedAt: tBase + 100_000 },
        { sessionId: 's_w3', runId: 'run_w3', title: 'W3 session', startedAt: tBase, endedAt: tBase + 100_000 }
      ]
    },
    requests: [
      { requestId: 'req-1', sessionId: 's_w1', runId: 'run_w1', timestampMs: tBase + 10_000, model: 'm-a', inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 100, estimatedCostUsd: 1.25 },
      { requestId: 'req-1', sessionId: 's_w1', runId: 'run_w1', timestampMs: tBase + 10_000, model: 'm-a', inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 100, estimatedCostUsd: 1.25 }, // duplicate
      { requestId: 'req-2', sessionId: 's_w2', runId: 'run_w2', timestampMs: tBase + 20_000, model: 'm-a', inputTokens: 500, outputTokens: 100, cacheWriteTokens: 0, estimatedCostUsd: 0.75 },
      { requestId: 'req-3', sessionId: 's_w3', runId: 'run_w3', timestampMs: tBase + 30_000, model: 'm-a', inputTokens: 2000, outputTokens: 500, cacheWriteTokens: 0, estimatedCostUsd: 3.0 }
    ],
    deliveries: [
      makeBaseV2Delivery({ prNumber: 1, runIds: ['run_w1'], sessionIds: ['s_w1'] }),
      makeBaseV2Delivery({ prNumber: 2, runIds: ['run_w2'], sessionIds: ['s_w2'] }),
      makeBaseV2Delivery({ prNumber: 3, runIds: ['run_w3'], sessionIds: ['s_w3'] })
    ],
    runRetros: {
      run_w1: { subject: { id: 'run_w1', label: 'Wave 1', startedAt: tBase, endedAt: tBase + 600_000, sessionIds: ['s_w1'] }, facts: {} },
      run_w2: { subject: { id: 'run_w2', label: 'Wave 2', startedAt: tBase, endedAt: tBase + 600_000, sessionIds: ['s_w2'] }, facts: {} },
      run_w3: { subject: { id: 'run_w3', label: 'Wave 3', startedAt: tBase, endedAt: tBase + 600_000, sessionIds: ['s_w3'] }, facts: {} }
    }
  }
  const bundleFile = join(outDir, 'p01.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))

  // Full list
  const fullRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', SNAP_ISO, '--since-hours', '24', '--until-hours', '0', '--list-scope', '--no-gh', '--json'
  ], { encoding: 'utf8' })
  assert.equal(fullRes.status, 0, fullRes.stderr)
  const fullList = JSON.parse(fullRes.stdout)
  assert.equal(fullList.items.length, 3)
  assert.equal(fullList.totalSummary.requestCount, 3)
  assert.equal(fullList.totalSummary.estimatedCostUsd, 5.0)
  assert.equal(fullList.canGenerate, true)

  // Multi-select W1 + W2
  const selRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', SNAP_ISO, '--since-hours', '24', '--until-hours', '0', '--scope-kind', 'flow', '--select', 'run_w1,run_w2', '--list-scope', '--no-gh', '--json'
  ], { encoding: 'utf8' })
  assert.equal(selRes.status, 0, selRes.stderr)
  const selList = JSON.parse(selRes.stdout)
  assert.equal(selList.items.length, 3) // all options stay visible for re-selection
  assert.equal(selList.previewSummary.sessionCount, 2)
  assert.equal(selList.previewSummary.requestCount, 2)
  assert.equal(selList.previewSummary.deliveryCount, 2)
  assert.equal(selList.previewSummary.estimatedCostUsd, 2.0)
  assert.equal(selList.canGenerate, true)

  // Empty selection disables generation
  const emptyRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', SNAP_ISO, '--since-hours', '24', '--until-hours', '0', '--select', '', '--list-scope', '--no-gh', '--json'
  ], { encoding: 'utf8' })
  assert.equal(emptyRes.status, 0, emptyRes.stderr)
  const emptyList = JSON.parse(emptyRes.stdout)
  assert.equal(emptyList.canGenerate, false)
  assert.equal(emptyList.previewSummary.requestCount, 0)
  assert.equal(emptyList.previewSummary.estimatedCostUsd, null)
})

test('P02: request-level [start, end) partitioning, 120,000ms vs 120,001ms, out-of-order & cacheWrite fallback dedupe', () => {
  const b0 = Date.parse('2027-01-01T00:00:00.000Z')
  const b1 = Date.parse('2027-01-01T12:00:00.000Z')
  const b2 = Date.parse('2027-01-02T00:00:00.000Z')
  const requests = [
    // Out-of-order + boundary requests
    { requestId: 'at-b1', sessionId: 's1', timestampMs: b1, model: 'm', inputTokens: 100, outputTokens: 0, estimatedCostUsd: 0.1 },
    { requestId: 'pre-b1', sessionId: 's1', timestampMs: b1 - 60_000, model: 'm', inputTokens: 100, outputTokens: 0, estimatedCostUsd: 0.1 },
    { requestId: 'pre-b1', sessionId: 's1', timestampMs: b1 - 60_000, model: 'm', inputTokens: 100, outputTokens: 0, estimatedCostUsd: 0.1 }, // dup
    { requestId: 'after-b1-120s', sessionId: 's1', timestampMs: b1 + 120_000, model: 'm', inputTokens: 100, outputTokens: 0, estimatedCostUsd: 0.1 },
    { requestId: 'after-120001ms', sessionId: 's1', timestampMs: b1 + 240_001, model: 'm', inputTokens: 100, outputTokens: 0, estimatedCostUsd: 0.1 },
    { requestId: 'before-b0', sessionId: 's1', timestampMs: b0 - 1, model: 'm', inputTokens: 999, outputTokens: 0, estimatedCostUsd: 9.9 },
    { requestId: 'at-b2', sessionId: 's1', timestampMs: b2, model: 'm', inputTokens: 999, outputTokens: 0, estimatedCostUsd: 9.9 },
    // Fallback dedupe distinguishes different cacheWriteTokens
    { sessionId: 's2', timestampMs: b0 + 10_000, model: 'm', inputTokens: 50, outputTokens: 10, cacheWriteTokens: 100, estimatedCostUsd: 0.05 },
    { sessionId: 's2', timestampMs: b0 + 10_000, model: 'm', inputTokens: 50, outputTokens: 10, cacheWriteTokens: 200, estimatedCostUsd: 0.05 },
    { sessionId: 's2', timestampMs: b0 + 10_000, model: 'm', inputTokens: 50, outputTokens: 10, cacheWriteTokens: 200, estimatedCostUsd: 0.05 } // dup
  ]

  const dd = dedupeRequests(requests)
  assert.equal(dd.duplicateCount, 2)
  assert.equal(dd.unique.length, 8)

  const mkEval = (s, e) => evaluateFromBundle({
    bundle: { catalog: { projects: [{ id: 'p1', name: 'alpha' }], workspaces: [] }, runs: { runs: [] }, sessions: { items: [] }, requests, deliveries: [], runRetros: {} },
    target: { project: 'alpha', windowStart: new Date(s).toISOString(), windowEnd: new Date(e).toISOString() },
    windowBounds: { startMs: s, endMs: e, strictFilter: true },
    snapshotAt: SNAP_ISO
  })

  const w1 = mkEval(b0, b1)
  const w2 = mkEval(b1, b2)
  const wAll = mkEval(b0, b2)
  assert.equal(w1.windowResources.tokens.requestCount, 3) // pre-b1 + two distinct s2 requests
  assert.equal(w2.windowResources.tokens.requestCount, 3) // at-b1 + after-b1-120s + after-120001ms
  assert.equal(wAll.windowResources.tokens.requestCount, 6)
  assert.equal(w1.windowResources.tokens.requestCount + w2.windowResources.tokens.requestCount, wAll.windowResources.tokens.requestCount)
  assert.equal(w1.windowResources.tokens.addedTokens + w2.windowResources.tokens.addedTokens, wAll.windowResources.tokens.addedTokens)
  // Exact 120,000ms interval kept; both 120,001ms and [after-120001ms, at-b2) gaps dropped in w2
  assert.equal(w2.windowResources.proxyHours.totalMs, 120_000)
  assert.equal(w2.windowResources.proxyHours.droppedCount, 2)
  assert.equal(w1.windowResources.proxyHours.totalMs + w2.windowResources.proxyHours.totalMs, wAll.windowResources.proxyHours.totalMs)
})

test('P03: 5 Runs sharing 1 PR, cross-repo same PR #, 17 colliding 8-char prefixes, conflict & unbound attribution', () => {
  // 17 colliding 8-char prefixes
  const collidingIds = Array.from({ length: 17 }, (_, i) => `aa11bb22-${String(i).padStart(4, '0')}-abcdef`)
  const labels = buildShortLabels(collidingIds, { minLen: 8 })
  assert.equal(new Set(Object.values(labels)).size, 17)
  for (const id of collidingIds) assert.ok(labels[id].length > 8, `expected extended label for ${id}`)

  const t0 = SNAP_MS - 1800_000
  const ev = evaluateFromBundle({
    bundle: {
      catalog: { projects: [{ id: 'p1', name: 'alpha' }, { id: 'p2', name: 'beta' }], workspaces: [] },
      runs: {
        runs: ['r1', 'r2', 'r3', 'r4', 'r5'].map(id => ({ runId: id, source: 'orca', startedAt: t0, endedAt: t0 + 10_000 }))
      },
      sessions: {
        items: [
          { sessionId: collidingIds[0], runId: 'r1', parentSessionId: null, childSessionIds: ['sub_1'] },
          { sessionId: 'sub_1', parentSessionId: collidingIds[0], runId: 'r1' },
          { sessionId: collidingIds[1], linkRunIds: ['r2', 'r3'] }, // conflict (multi-run)
          { sessionId: collidingIds[2] }, // unbound
          ...collidingIds.slice(3).map(sid => ({ sessionId: sid, runId: 'r4' }))
        ]
      },
      requests: [
        { requestId: 'q1', sessionId: collidingIds[0], timestampMs: t0 + 1000, model: 'm', inputTokens: 100, outputTokens: 0, estimatedCostUsd: 0.1 },
        { requestId: 'q2', sessionId: collidingIds[1], timestampMs: t0 + 2000, model: 'm', inputTokens: 200, outputTokens: 0, estimatedCostUsd: 0.2 },
        { requestId: 'q3', sessionId: collidingIds[2], timestampMs: t0 + 3000, model: 'm', inputTokens: 300, outputTokens: 0, estimatedCostUsd: 0.3 }
      ],
      deliveries: [
        makeBaseV2Delivery({ repo: 'org/alpha', prNumber: 42, runIds: ['r1', 'r2', 'r3', 'r4', 'r5'], sessionIds: [collidingIds[0]] }),
        makeBaseV2Delivery({ repo: 'org/beta', prNumber: 42, runIds: ['r5'], sessionIds: [collidingIds[3]] })
      ],
      runRetros: Object.fromEntries(['r1', 'r2', 'r3', 'r4', 'r5'].map(id => [id, { subject: { id, label: id }, facts: {} }]))
    },
    target: { project: 'all', projects: ['alpha', 'beta'], windowStart: new Date(SNAP_MS - 86400_000).toISOString(), windowEnd: SNAP_ISO },
    windowBounds: { startMs: SNAP_MS - 86400_000, endMs: SNAP_MS, strictFilter: true },
    snapshotAt: SNAP_ISO
  })

  // Cross-repo same PR #42 stays 2 distinct deliveries; 5 Runs share org/alpha#42 once
  assert.deepEqual(ev.deliveries.map(d => d.key).sort(), ['org/alpha#42', 'org/beta#42'])
  assert.equal(ev.totalMerged, 2)
  assert.equal(new Set(Object.values(ev.scopeCatalog.shortLabels)).size, Object.keys(ev.scopeCatalog.shortLabels).length)
  assert.equal(ev.attributionSummary.conflictSessions, 1)
  assert.equal(ev.attributionSummary.unboundSessions, 1)
  assert.equal(ev.windowResources.tokens.requestCount, 3) // unbound & conflict visible in full set

  // Selecting single Flow r1 excludes unbound & conflict sessions
  const evR1 = evaluateFromBundle({
    bundle: {
      catalog: { projects: [{ id: 'p1', name: 'alpha' }], workspaces: [] },
      runs: { runs: [{ runId: 'r1', source: 'orca' }] },
      sessions: {
        items: [
          { sessionId: collidingIds[0], runId: 'r1' },
          { sessionId: collidingIds[1], linkRunIds: ['r1', 'r2'] },
          { sessionId: collidingIds[2] }
        ]
      },
      requests: [
        { requestId: 'q1', sessionId: collidingIds[0], timestampMs: t0 + 1000, model: 'm', inputTokens: 100, outputTokens: 0, estimatedCostUsd: 0.1 },
        { requestId: 'q2', sessionId: collidingIds[1], timestampMs: t0 + 2000, model: 'm', inputTokens: 200, outputTokens: 0, estimatedCostUsd: 0.2 },
        { requestId: 'q3', sessionId: collidingIds[2], timestampMs: t0 + 3000, model: 'm', inputTokens: 300, outputTokens: 0, estimatedCostUsd: 0.3 }
      ],
      deliveries: [],
      runRetros: { r1: { subject: { id: 'r1', label: 'r1' }, facts: {} } }
    },
    target: { project: 'alpha' },
    scopeKind: 'flow',
    selectedIds: ['r1'],
    snapshotAt: SNAP_ISO
  })
  assert.equal(evR1.windowResources.tokens.requestCount, 1)
  assert.equal(evR1.attributionSummary.excludedFromSelection.unboundSessions, 1)
  assert.equal(evR1.attributionSummary.excludedFromSelection.conflictSessions, 1)
})

test('P04/P05/P06/P07: CLI --annotations + real Git first-parent merge/squash tree discovery + scoreOverride ignored', t => {
  const { root, sessionsDir } = makeGitRepoWithOrigin(t, 'https://github.com/org/alpha.git')
  const outDir = mkdtempSync(join(tmpdir(), 'jsk-p07-out-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))

  // Create PR #10 (merge commit) and PR #11 (squash commit) inside window
  spawnSync('git', ['checkout', '-b', 'feat/pr10'], { cwd: root })
  writeFileSync(join(root, 'f10.js'), 'export const a = 1\n')
  spawnSync('git', ['add', 'f10.js'], { cwd: root })
  spawnSync('git', ['commit', '-m', 'feat: add f10'], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: '2027-01-02T02:00:00Z', GIT_COMMITTER_DATE: '2027-01-02T02:00:00Z' }
  })
  spawnSync('git', ['checkout', 'main'], { cwd: root })
  spawnSync('git', ['merge', '--no-ff', 'feat/pr10', '-m', 'Merge pull request #10 from org/feat/pr10'], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: '2027-01-02T03:00:00Z', GIT_COMMITTER_DATE: '2027-01-02T03:00:00Z' }
  })
  const sha10 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
  const tree10 = spawnSync('git', ['rev-parse', `${sha10}^{tree}`], { cwd: root, encoding: 'utf8' }).stdout.trim()

  writeFileSync(join(root, 'f11.js'), 'export const b = 2\n')
  spawnSync('git', ['add', 'f11.js'], { cwd: root })
  spawnSync('git', ['commit', '-m', 'feat: squash item (#11)\n\nCloses #77'], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: '2027-01-02T04:00:00Z', GIT_COMMITTER_DATE: '2027-01-02T04:00:00Z' }
  })
  const sha11 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
  const tree11 = spawnSync('git', ['rev-parse', `${sha11}^{tree}`], { cwd: root, encoding: 'utf8' }).stdout.trim()

  // Verify discoverGitDeliveries directly
  const gitRes = discoverGitDeliveries([root], { sinceMs: SNAP_MS - 86400_000, untilMs: SNAP_MS })
  assert.equal(gitRes.deliveries.length, 2)
  assert.equal(gitRes.deliveries.find(d => d.prNumber === 10).mergeTreeSha, tree10)
  assert.equal(gitRes.deliveries.find(d => d.prNumber === 11).mergeTreeSha, tree11)
  assert.deepEqual(gitRes.deliveries.find(d => d.prNumber === 11).issues, [77])

  // Record merge_gate events for PR #10 (matching tree10) and PR #11 (mismatched TREE_B)
  writeFileSync(join(sessionsDir, 'events.jsonl'), [
    JSON.stringify({ ts: '2027-01-02T02:55:00Z', kind: 'merge_gate', mode: 'watch', repo: 'org/alpha', prNumber: 10, outcome: 'pass', result: 'pass', headSha: sha10, treeSha: tree10, skillHash: 'hash_sess_10' }),
    JSON.stringify({ ts: '2027-01-02T03:55:00Z', kind: 'merge_gate', mode: 'single', repo: 'org/alpha', prNumber: 11, outcome: 'pass', result: 'pass', headSha: sha11, treeSha: TREE_B, skillHash: 'hash_sess_11' })
  ].join('\n') + '\n')

  const bundle = {
    catalog: { projects: [{ id: 'p1', name: 'alpha', path: root }], workspaces: [] },
    runs: { runs: [] },
    sessions: { items: [{ sessionId: 's_10' }, { sessionId: 's_11' }] },
    requests: [
      { requestId: 'r1', sessionId: 's_10', timestampMs: Date.parse('2027-01-02T01:00:00Z'), model: 'm', inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 0, cacheReadTokens: 5000, reasoningTokens: 100, estimatedCostUsd: 0.4, deliveryKey: 'org/alpha#10', effortPhase: 'initial' },
      { requestId: 'r2', sessionId: 's_10', timestampMs: Date.parse('2027-01-02T01:01:00Z'), model: 'm', inputTokens: 500, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 1000, reasoningTokens: 0, estimatedCostUsd: 0.2, deliveryKey: 'org/alpha#10', effortPhase: 'initial' },
      { requestId: 'r3', sessionId: 's_11', timestampMs: Date.parse('2027-01-02T03:10:00Z'), model: 'm', inputTokens: 1000, outputTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0.3, deliveryKey: 'org/alpha#11', effortPhase: 'initial' },
      { requestId: 'r4', sessionId: 's_11', timestampMs: Date.parse('2027-01-02T03:11:00Z'), model: 'm', inputTokens: 500, outputTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0.15, deliveryKey: 'org/alpha#11', effortPhase: 'initial' },
      { requestId: 'r5', sessionId: 's_11', timestampMs: Date.parse('2027-01-02T03:30:00Z'), model: 'm', inputTokens: 500, outputTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0.15, deliveryKey: 'org/alpha#11', effortPhase: 'rework' },
      { requestId: 'r6', sessionId: 's_11', timestampMs: Date.parse('2027-01-02T03:31:00Z'), model: 'm', inputTokens: 500, outputTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0.15, deliveryKey: 'org/alpha#11', effortPhase: 'rework' }
    ],
    runRetros: {}
  }
  const annotations = {
    versionEvidence: { repoTimeLock: { primaryHash: 'repo_lock_prev' } },
    deliveries: {
      'org/alpha#10': {
        scoreOverride: 100, // MUST be ignored!
        m01: 'APPROVE',
        reviewTreeSha: tree10,
        lastReviewReceipt: 'pending_receipt',
        chain: { reviewed: true, status: 'continuous', issues: [] },
        owner: { reviewed: true, rounds: [] },
        effort: { hasRework: false }
      },
      'org/alpha#11': {
        m01: 'REQUEST_CHANGES',
        m02: {
          originalBlockers: [
            { id: 'R1', counterexampleId: 'ce1', status: 'closed' },
            { id: 'R1', counterexampleId: 'ce2', status: 'partial' },
            { id: 'R9', counterexampleId: 'ce_new', status: 'new_regression' }
          ],
          sameTreeReruns: [{ id: 'rr1' }]
        },
        m03: 'REQUEST_CHANGES',
        reviewTreeSha: TREE_C, // !== tree11
        lastReviewReceipt: 'coord_authorized',
        chain: { reviewed: true, status: 'continuous', issues: [] },
        owner: { reviewed: true, rounds: [{ messageId: 'ow1', kind: 'correction', inWindow: true }] }
      }
    }
  }
  const bundleFile = join(outDir, 'p07-bundle.json')
  const annFile = join(outDir, 'p07-ann.json')
  writeFileSync(bundleFile, JSON.stringify(bundle))
  writeFileSync(annFile, JSON.stringify(annotations))

  const res = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--annotations', annFile,
    '--snapshot-at', SNAP_ISO, '--since-hours', '24', '--until-hours', '0',
    '--out', outDir, '--no-gh', '--report', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const data = JSON.parse(res.stdout)
  assert.equal(data.commonCount, 2)
  assert.equal(data.totalMerged, 2)
  assert.equal(data.isRange, true)
  assert.equal(data.score, null)
  assert.equal(data.metrics.M01.numerator, 1)
  assert.equal(data.metrics.M02.numerator, 1)
  assert.equal(data.metrics.M02.denominator, 2) // new_regression excluded
  assert.equal(data.metrics.M04.numerator, 1) // PR10 tree10==tree10, PR11 TREE_C!=tree11
  assert.equal(data.metrics.M05.numerator, 1) // PR10 tree10==tree10, PR11 TREE_B!=tree11
  assert.equal(data.metrics.M09.numerator, 0)
  assert.equal(data.metrics.M09.numeratorHigh, 1) // pending_receipt only; coord_authorized stays fail
  assert.equal(Math.round((data.scoreHigh - data.scoreLow) * 10) / 10, 3.8) // 7.5 * 1 / 2 = 3.75 -> 3.8
  assert.equal(data.annotationsSummary.ignoredManualOverrides, 1)
  assert.ok(data.confidence.blindSpots.includes('manual_score_override_ignored'))
  // Three-layer versionEvidence stays distinct (does not attribute reportTimeLock as sessionLoadedHashes)
  assert.equal(data.versionEvidence.reportTimeLock.primaryHash, 'feedface0011223344556677')
  assert.equal(data.versionEvidence.repoTimeLock.primaryHash, 'repo_lock_prev')
  assert.equal(data.versionEvidence.unknownSessionCount, 2)
  // Markdown matches JSON numbers
  const md = readFileSync(data.paths.report, 'utf8')
  assert.ok(md.includes(`${data.scoreLow}–${data.scoreHigh}`), `markdown missing range ${data.scoreLow}–${data.scoreHigh}`)

  // All-first-pass single PR -> M01 effectiveWeight = 25
  const fp = evaluateFromBundle({
    bundle: {
      catalog: { projects: [{ id: 'p1', name: 'alpha' }], workspaces: [] },
      runs: { runs: [] },
      sessions: { items: [] },
      deliveries: [makeBaseV2Delivery({ prNumber: 55 })],
      runRetros: {}
    },
    annotations: {
      deliveries: {
        'org/alpha#55': {
          m01: 'APPROVE',
          reviewTreeSha: TREE_A,
          mergeGate: { status: 'pass', passTreeSha: TREE_A },
          chain: { reviewed: true, status: 'continuous', issues: [] },
          owner: { reviewed: true, rounds: [] },
          effort: { initial: { addedTokens: 1000, proxyMs: 5000 }, hasRework: false }
        }
      }
    },
    target: { project: 'alpha' },
    snapshotAt: SNAP_ISO
  })
  assert.equal(fp.metrics.M01.effectiveWeight, 25)
  assert.equal(fp.score, 100)
})

test('P09/P10/P11/P12: cross-PR Owner dedupe, pre-window tracing isolation, unpriced models, uncapped P0 majorEvents & abandoned work', () => {
  const winStart = Date.parse('2027-01-01T08:00:00.000Z')
  const winEnd = SNAP_MS
  const preTs = winStart - 3600_000 // BEFORE window!
  const sharedOwner = { messageId: 'owner-shared-1', kind: 'additional_auth', inWindow: true }

  const ev = evaluateFromBundle({
    bundle: {
      catalog: { projects: [{ id: 'p1', name: 'alpha' }, { id: 'p2', name: 'beta' }], workspaces: [] },
      runs: { runs: [] },
      sessions: { items: [{ sessionId: 's_a' }, { sessionId: 's_b' }] },
      requests: [
        // Pre-window direct effort for org/alpha#1 (must NOT inflate window cost/tokens!)
        { requestId: 'pre1', sessionId: 's_a', timestampMs: preTs, model: 'm-p', inputTokens: 2000, outputTokens: 0, cacheReadTokens: 10000, estimatedCostUsd: 2.5, deliveryKey: 'org/alpha#1', effortPhase: 'initial' },
        { requestId: 'pre2', sessionId: 's_a', timestampMs: preTs + 50_000, model: 'm-p', inputTokens: 1000, outputTokens: 0, estimatedCostUsd: 1.0, deliveryKey: 'org/alpha#1', effortPhase: 'initial' },
        // In-window rework with observable 10s step + 180s gap (tests 60/120/300s sensitivity on M07!)
        { requestId: 'rw1', sessionId: 's_a', timestampMs: winStart + 10_000, model: 'm-unknown', inputTokens: 250, outputTokens: 50, reasoningTokens: 20, estimatedCostUsd: null, deliveryKey: 'org/alpha#1', effortPhase: 'rework' },
        { requestId: 'rw2', sessionId: 's_a', timestampMs: winStart + 20_000, model: 'm-unknown', inputTokens: 250, outputTokens: 50, reasoningTokens: 20, estimatedCostUsd: null, deliveryKey: 'org/alpha#1', effortPhase: 'rework' },
        { requestId: 'rw3', sessionId: 's_a', timestampMs: winStart + 200_000, model: 'm-unknown', inputTokens: 500, outputTokens: 100, estimatedCostUsd: null, deliveryKey: 'org/alpha#1', effortPhase: 'rework' },
        // In-window org/beta#2 effort
        { requestId: 'b1', sessionId: 's_b', timestampMs: winStart + 20_000, model: 'm-p', inputTokens: 1000, outputTokens: 0, estimatedCostUsd: 0.5, deliveryKey: 'org/beta#2', effortPhase: 'initial' },
        { requestId: 'b2', sessionId: 's_b', timestampMs: winStart + 40_000, model: 'm-p', inputTokens: 1000, outputTokens: 0, estimatedCostUsd: 0.5, deliveryKey: 'org/beta#2', effortPhase: 'initial' }
      ],
      deliveries: [
        makeBaseV2Delivery({ repo: 'org/alpha', prNumber: 1, mergedAt: '2027-01-02T01:00:00Z' }),
        makeBaseV2Delivery({ repo: 'org/beta', prNumber: 2, mergedAt: '2027-01-02T02:00:00Z' })
      ],
      events: [
        { eventId: 'e_wrong_env', kind: 'wrong_env', severity: 'P0', repo: 'org/alpha', prNumber: 1, detail: 'migrated wrong stack' },
        { eventId: 'e_cross_run', kind: 'cross_run', severity: 'P1', repo: 'org/alpha', prNumber: 1, detail: 'handoff run mismatch' },
        { eventId: 'e_interrupt', kind: 'interrupt_reattach', severity: 'P1', repo: 'org/alpha', prNumber: 1, detail: 'reattached after abort' },
        { eventId: 'e_cut', kind: 'cut_scope', severity: 'P1', repo: 'org/alpha', prNumber: 1, detail: 'discarded feature branch' },
        { eventId: 'e_guard', kind: 'guard_denied', repo: 'org/alpha', prNumber: 1, detail: 'blocked command' }
      ],
      runRetros: {}
    },
    annotations: {
      deliveries: {
        'org/alpha#1': {
          m01: 'REQUEST_CHANGES',
          m02: { originalBlockers: [{ id: 'R1', status: 'closed' }] },
          m03: 'APPROVE',
          reviewTreeSha: TREE_A,
          lastReviewReceipt: 'verified',
          mergeGate: { status: 'pass', passTreeSha: TREE_A },
          chain: { reviewed: true, status: 'disrupted', issues: [{ kind: 'wrong_env', detail: 'wrong db target' }] },
          owner: { reviewed: true, rounds: [sharedOwner, { messageId: 'm_routine', kind: 'routine_merge' }] },
          phases: [{ phase: 'wait', startMs: winStart + 1000, endMs: winStart + 61_000, label: 'routine merge wait' }]
        },
        'org/beta#2': {
          m01: 'APPROVE',
          reviewTreeSha: TREE_A,
          mergeGate: { status: 'pass', passTreeSha: TREE_A },
          chain: { reviewed: true, status: 'continuous', issues: [] },
          owner: { reviewed: true, rounds: [sharedOwner] },
          effort: { hasRework: false }
        }
      }
    },
    target: { project: 'all', projects: ['alpha', 'beta'], windowStart: new Date(winStart).toISOString(), windowEnd: new Date(winEnd).toISOString() },
    windowBounds: { startMs: winStart, endMs: winEnd, strictFilter: true },
    snapshotAt: SNAP_ISO
  })

  // Cross-PR Owner messageId deduped to 1 round; routine_merge excluded from M10 but kept as wait phase
  assert.equal(ev.metrics.M10.numerator, 2)
  assert.equal(ev.metrics.M10.denominator, 3)
  assert.equal(ev.metrics.M10.dedupedRoundCount, 1)
  assert.equal(ev.timelines.window[0].byPhaseMs.wait, 60_000)
  // Pre-window direct tracing does NOT inflate window resource tokens/cost
  assert.equal(ev.directEffortSummary.preWindowTokens, 3000)
  assert.equal(ev.directEffortSummary.preWindowCostUsd, 3.5)
  assert.equal(ev.windowResources.tokens.addedTokens, 3200) // rw1(600)+rw2(600)+b1(1000)+b2(1000)
  assert.equal(ev.windowResources.tokens.estimatedCostUsd, 1.0) // only priced b1+b2
  assert.equal(ev.windowResources.tokens.costStatus, 'partial')
  assert.deepEqual(ev.windowResources.tokens.unknownPriceModels, ['m-unknown'])
  // 60/120/300s sensitivity alters ONLY M07
  assert.equal(ev.sensitivityByGapMs[120_000].m07.numerator, 70_000)
  assert.equal(ev.sensitivityByGapMs[120_000].m07.denominator, 80_000)
  assert.equal(ev.sensitivityByGapMs[300_000].m07.denominator, 260_000)
  // Uncapped majorEvents retains ALL 5 risk/cut_scope items (> Top-3!) even though PRs merged!
  assert.ok(ev.majorEvents.length >= 4, `expected >=4 major events, got ${ev.majorEvents.length}`)
  assert.ok(ev.majorEvents.some(m => m.kind === 'wrong_env'))
  assert.ok(ev.majorEvents.some(m => m.kind === 'cross_run'))
  assert.ok(ev.majorEvents.some(m => m.kind === 'interrupt_reattach'))
  assert.ok(ev.majorEvents.some(m => m.kind === 'cut_scope'))
  assert.equal(ev.alert.exitCode, 2)
  assert.deepEqual(ev.positiveEndorsements, [])
})

test('P14/P15/P16/P17: gate classifications, session scope isolation, ledger v1 preservation/dedupe/isolation, report hashes, and --html success', t => {
  const { root } = makeGitRepoWithOrigin(t, 'https://github.com/org/alpha.git')
  const outDir = mkdtempSync(join(tmpdir(), 'jsk-p17-out-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const t0 = SNAP_MS - 3600_000

  // P14: merge_gate pass followed by stale_base must NOT pick the stale earlier pass
  const p14 = evaluateFromBundle({
    bundle: {
      catalog: { projects: [{ id: 'p1', name: 'alpha' }], workspaces: [] },
      runs: { runs: [] },
      sessions: { items: [] },
      deliveries: [makeBaseV2Delivery({ prNumber: 14 })],
      events: [
        { ts: '2027-01-02T01:00:00Z', kind: 'merge_gate', mode: 'single', repo: 'org/alpha', prNumber: 14, outcome: 'pass', result: 'pass', treeSha: TREE_A },
        { ts: '2027-01-02T01:10:00Z', kind: 'merge_gate', mode: 'watch', repo: 'org/alpha', prNumber: 14, outcome: 'pending', waiting: true },
        { ts: '2027-01-02T01:20:00Z', kind: 'merge_gate', mode: 'watch', repo: 'org/alpha', prNumber: 14, outcome: 'drift', drift: true, treeSha: TREE_B },
        { ts: '2027-01-02T01:30:00Z', kind: 'merge_gate', mode: 'single', repo: 'org/alpha', prNumber: 14, errorKind: 'wrong_dir', detail: 'wrong worktree dir' },
        { ts: '2027-01-02T01:40:00Z', kind: 'merge_gate', mode: 'watch', repo: 'org/alpha', prNumber: 14, outcome: 'timeout', timeoutSec: 60 },
        { ts: '2027-01-02T01:50:00Z', kind: 'merge_gate', mode: 'single', repo: 'org/alpha', prNumber: 14, sameTreeRerun: true, outcome: 'pass', treeSha: TREE_A }
      ],
      runRetros: {}
    },
    target: { project: 'alpha' },
    snapshotAt: SNAP_ISO
  })
  assert.ok(p14.mergeGateRecords.some(r => r.classification === 'wrong_dir'))
  assert.ok(p14.mergeGateRecords.some(r => r.classification === 'stale_base'))
  assert.ok(p14.mergeGateRecords.some(r => r.classification === 'waiting'))
  assert.ok(p14.mergeGateRecords.some(r => r.classification === 'timeout'))
  assert.ok(p14.mergeGateRecords.some(r => r.classification === 'same_tree_rerun'))
  assert.equal(p14.deliveries[0].m05.status, 'pending') // latest terminal is timeout -> no final PASS tree
  assert.equal(p14.deliveries[0].gateStatus, 'timeout')
  assert.equal(p14.deliveries[0].inCommonSample, false)

  // P15: session scope does NOT inherit PR score
  const p15 = evaluateFromBundle({
    bundle: {
      catalog: { projects: [{ id: 'p1', name: 'alpha' }], workspaces: [] },
      runs: { runs: [] },
      sessions: { items: [{ sessionId: 's_only' }] },
      requests: [{ requestId: 'sr1', sessionId: 's_only', timestampMs: t0, model: 'm', inputTokens: 400, outputTokens: 100, estimatedCostUsd: 0.4 }],
      deliveries: [makeBaseV2Delivery({ prNumber: 15, sessionIds: ['s_only'] })],
      events: [{ kind: 'wrong_env', severity: 'P0', sessionId: 's_only', detail: 'bad env on no-merge session' }],
      runRetros: {}
    },
    annotations: {
      deliveries: {
        'org/alpha#15': {
          m01: 'APPROVE',
          reviewTreeSha: TREE_A,
          mergeGate: { status: 'pass', passTreeSha: TREE_A },
          chain: { reviewed: true, status: 'continuous', issues: [] },
          owner: { reviewed: true, rounds: [] },
          effort: { initial: { addedTokens: 500, proxyMs: 1000 }, hasRework: false }
        }
      }
    },
    target: { project: 'alpha' },
    scopeKind: 'session',
    selectedIds: ['s_only'],
    snapshotAt: SNAP_ISO
  })
  assert.equal(p15.status, 'session_scope_only')
  assert.equal(p15.score, null)
  assert.equal(p15.linkedDeliveries.length, 1)
  assert.equal(p15.windowResources.tokens.addedTokens, 500)
  assert.equal(p15.alert.exitCode, 2) // P0 risk retained even in session scope!

  // P16 & P17: v1 ledger preserved byte-for-byte + v2 idempotent upsert + concurrent report isolation + missing render-html.mjs error
  const ledgerPath = join(outDir, 'ledger.jsonl')
  const legacyV1Line = JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', formulaVersion: '1.0.0', primaryScore: 92, target: { project: 'alpha' } })
  writeFileAtomic(ledgerPath, legacyV1Line + '\n')

  const bundleFile = join(outDir, 'p17.json')
  writeFileSync(bundleFile, JSON.stringify({
    catalog: { projects: [{ id: 'p1', name: 'alpha', path: root }], workspaces: [] },
    runs: { runs: [{ runId: 'run_1' }, { runId: 'run_2' }] },
    sessions: { items: [{ sessionId: 's1', runId: 'run_1' }, { sessionId: 's2', runId: 'run_2' }] },
    requests: [],
    deliveries: [],
    runRetros: { run_1: { subject: { id: 'run_1' }, facts: {} }, run_2: { subject: { id: 'run_2' }, facts: {} } }
  }))

  const runCli = extra => spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', SNAP_ISO,
    '--since-hours', '24', '--until-hours', '0', '--out', outDir, '--no-gh', '--report', '--json', ...extra
  ], { encoding: 'utf8' })

  const first = runCli(['--select', 'run_1'])
  assert.equal(first.status, 0, first.stderr)
  const firstJson = JSON.parse(first.stdout)
  const replay = runCli(['--select', 'run_1'])
  assert.equal(replay.status, 0, replay.stderr)
  const replayJson = JSON.parse(replay.stdout)
  const other = runCli(['--select', 'run_2'])
  assert.equal(other.status, 0, other.stderr)
  const otherJson = JSON.parse(other.stdout)

  assert.equal(firstJson.dedupeKey, replayJson.dedupeKey)
  assert.notEqual(firstJson.scopeHash, otherJson.scopeHash)
  assert.notEqual(firstJson.paths.report, otherJson.paths.report)
  assert.ok(existsSync(firstJson.paths.report) && existsSync(otherJson.paths.report))

  const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n')
  assert.equal(lines.length, 3) // 1 untouched v1 + 1 deduped run_1 + 1 distinct run_2
  assert.equal(lines[0], legacyV1Line)
  assert.equal(otherJson.trend.priorV1PreservedCount, 1)
  assert.equal(otherJson.trend.priorV2EntryCount, 0) // isolated from run_1!

  // Missing metricMode isolation check
  assert.notEqual(
    computeLedgerDedupeKey({ scopeKey: 'a', windowStart: 's', windowEnd: 'e', metricMode: 'gapMs=120000' }),
    computeLedgerDedupeKey({ scopeKey: 'a', windowStart: 's', windowEnd: 'e', metricMode: 'gapMs=60000' })
  )

  // ./render-html.mjs now produces a self-contained offline HTML report (Stage 3)
  const htmlRes = runCli(['--html'])
  assert.equal(htmlRes.status, 0, htmlRes.stderr)
  const htmlJson = JSON.parse(htmlRes.stdout)
  assert.ok(htmlJson.paths.html && existsSync(htmlJson.paths.html))
  assert.match(readFileSync(htmlJson.paths.html, 'utf8'), /<!doctype html>[\s\S]*id="retro-data"/i)
})

test('pre-review P1 #1: canonical owner/repo vs short repo deduplication, fork isolation, and lagging HEAD origin/main discovery', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jsk-fix-p1-1-'))
  try {
    const repo = join(tmp, 'widget')
    mkdirSync(repo, { recursive: true })
    const g = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    g(['init', '-b', 'main'])
    g(['config', 'user.email', 'test@example.com'])
    g(['config', 'user.name', 'Test User'])
    g(['remote', 'add', 'origin', 'https://github.com/acme/widget.git'])
    writeFileSync(join(repo, 'a.txt'), 'v1\n')
    g(['add', 'a.txt'])
    g(['commit', '-m', 'init'])
    // PR #101 on HEAD
    g(['checkout', '-b', 'feat-101'])
    writeFileSync(join(repo, 'a.txt'), 'v2\n')
    g(['commit', '-am', 'feat 101'])
    g(['checkout', 'main'])
    g(['merge', '--no-ff', 'feat-101', '-m', 'Merge pull request #101 from acme/feat-101'])
    const sha101 = g(['rev-parse', 'HEAD'])
    // Simulate remote default branch ahead of lagging HEAD with PR #102
    g(['checkout', '-b', 'feat-102'])
    writeFileSync(join(repo, 'a.txt'), 'v3\n')
    g(['commit', '-am', 'feat 102'])
    g(['checkout', '-b', 'ahead-main', sha101])
    g(['merge', '--no-ff', 'feat-102', '-m', 'Merge pull request #102 from acme/feat-102'])
    const sha102 = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/main', sha102])
    g(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
    // Move HEAD back so local HEAD lags behind origin/main
    g(['checkout', '--detach', sha101])

    const disc = discoverGitDeliveries([repo])
    assert.equal(disc.deliveries.length, 2, 'must discover #101 on HEAD and #102 on origin/main without double-counting')
    assert.deepEqual(disc.deliveries.map(d => d.key).sort(), ['acme/widget#101', 'acme/widget#102'])

    // Bundle uses short repo "widget" while gitDeliveries emits "acme/widget" -> must merge, NOT double-count!
    const nowMs = Date.now()
    const ev = evaluateFromBundle({
      bundle: {
        catalog: { projects: [{ id: 'p1', name: 'widget', path: repo }], workspaces: [] },
        runs: { runs: [{ runId: 'run_w1', repo: 'widget', objective: 'widget flow' }] },
        sessions: { items: [{ sessionId: 's_w1', runId: 'run_w1', repo: 'widget' }] },
        requests: [{ requestId: 'r1', sessionId: 's_w1', timestampMs: nowMs - 1000, repo: 'widget', inputTokens: 100, outputTokens: 20, estimatedCostUsd: 0.1 }],
        deliveries: [
          { repo: 'widget', prNumber: 101, mergeCommitSha: sha101, mergedAt: new Date(nowMs - 2000).toISOString(), runIds: ['run_w1'], sessionIds: ['s_w1'] },
          { repo: 'widget', prNumber: 102, mergeCommitSha: sha102, mergedAt: new Date(nowMs - 1000).toISOString(), runIds: ['run_w1'], sessionIds: ['s_w1'] }
        ],
        runRetros: { run_w1: { subject: { id: 'run_w1', repo: 'widget' }, facts: {} } }
      },
      gitDeliveries: disc,
      repoRoots: [repo],
      target: { project: 'widget', projects: ['widget'] },
      includeFactSet: true
    })
    assert.equal(ev.totalMerged, 2)
    assert.deepEqual(ev.deliveries.map(d => d.key).sort(), ['acme/widget#101', 'acme/widget#102'])
    assert.deepEqual(ev.factSet.projects, ['acme/widget'])
    assert.equal(ev.factSet.flows[0].repo, 'acme/widget')
    assert.equal(ev.factSet.sessions[0].repo, 'acme/widget')

    // Fork isolation: fork-a/shared and fork-b/shared must NOT collapse short "shared"
    const forkEv = evaluateFromBundle({
      bundle: {
        catalog: { projects: [], workspaces: [] },
        runs: { runs: [] },
        sessions: { items: [] },
        requests: [],
        deliveries: [
          { repo: 'fork-a/shared', prNumber: 1, mergedAt: SNAP_ISO },
          { repo: 'fork-b/shared', prNumber: 1, mergedAt: SNAP_ISO },
          { repo: 'shared', prNumber: 2, mergedAt: SNAP_ISO }
        ],
        runRetros: {}
      },
      target: { project: 'all', projects: ['fork-a/shared', 'fork-b/shared'] }
    })
    assert.equal(forkEv.totalMerged, 3)
    assert.deepEqual(forkEv.deliveries.map(d => d.key).sort(), ['fork-a/shared#1', 'fork-b/shared#1', 'shared#2'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('pre-review P1 #2/#3 & P2 #9: live paginated requests, lightweight --list-scope, session_summary addedTokens=null, windowActive, and factSet pruning', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jsk-fix-p1-2-'))
  try {
    const tEnd = Date.parse('2027-01-02T08:00:00.000Z')
    const tStart = tEnd - 24 * 3600_000
    const logFile = join(tmp, 'calls.log')
    const stubBin = join(tmp, 'fake-insighter.mjs')
    writeFileSync(stubBin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')
const cmd = args[0]
if (cmd === 'catalog') {
  console.log(JSON.stringify({ projects: [{ id: 'p_alpha', name: 'alpha', path: ${JSON.stringify(tmp)} }], workspaces: [] }))
} else if (cmd === 'runs') {
  console.log(JSON.stringify({ runs: [{ runId: 'run_light_1', objective: 'light flow', endedAt: ${tEnd - 1000}, sessionIds: ['s_in', 's_out'] }] }))
} else if (cmd === 'sessions') {
  console.log(JSON.stringify({ totalMatched: 2, items: [
    { sessionId: 's_in', runId: 'run_light_1', startedAt: ${tEnd - 600_000}, endedAt: ${tEnd - 1000} },
    { sessionId: 's_out', runId: 'run_light_1', startedAt: ${tStart - 7200_000}, endedAt: ${tStart - 3600_000} }
  ] }))
} else if (cmd === 'requests') {
  const cIdx = args.indexOf('--cursor')
  const cursor = cIdx >= 0 ? args[cIdx + 1] : null
  if (!cursor) {
    console.log(JSON.stringify({
      totalMatched: 3, hasMore: true, nextCursor: 'pg2',
      items: [
        { requestId: 'req_1', sessionId: 's_in', timestamp: ${tEnd - 100_000}, model: 'm1', inputTokens: 100, outputTokens: 20, cacheWriteTokens: 10, cacheReadTokens: 500, estimatedCostUsd: 0.25, runId: 'run_light_1' },
        { requestId: 'req_2', sessionId: 's_in', timestamp: ${tEnd - 160_000}, model: 'm1', inputTokens: 200, outputTokens: 30, cacheWriteTokens: 0, cacheReadTokens: 100, estimatedCostUsd: 0.50, runId: 'run_light_1' }
      ]
    }))
  } else {
    console.log(JSON.stringify({
      totalMatched: 3, hasMore: false, nextCursor: null,
      items: [
        { requestId: 'req_old', sessionId: 's_out', timestamp: ${tStart - 7200_000}, model: 'm1', inputTokens: 999, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, estimatedCostUsd: 9.99, runId: 'run_light_1' }
      ]
    }))
  }
} else if (cmd === 'retro') {
  console.error('retro should NOT be called during --list-scope')
  process.exit(1)
} else {
  console.log('{}')
}
`, { mode: 0o755 })

    const cli = spawnSync(process.execPath, [
      script, '--project', 'alpha', '--since-hours', '24', '--until-hours', '0',
      '--snapshot-at', '2027-01-02T08:00:00.000Z',
      '--insighter-bin', stubBin, '--list-scope', '--scope-kind', 'flow', '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    assert.equal(cli.status, 0, cli.stderr)
    const listOut = JSON.parse(cli.stdout)
    assert.equal(listOut.items.length, 1)
    assert.equal(listOut.previewSummary.requestCount, 2)
    assert.equal(listOut.previewSummary.addedTokens, 360)
    assert.equal(listOut.previewSummary.estimatedCostUsd, 0.75)
    assert.equal(listOut.previewSummary.proxyMs, 60_000)
    const loggedCalls = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.ok(loggedCalls.every(c => c[0] !== 'retro'), '--list-scope must skip heavy retro deep-fetch')
    assert.ok(loggedCalls.some(c => c[0] === 'requests' && c.includes('--limit') && c[c.indexOf('--limit') + 1] === '100'))
    assert.equal(listOut.items[0].sessionIds.length, 2)

    // fetchInsighterRequests respects maxPages truncation & early stop
    const truncRes = fetchInsighterRequests(
      { bin: stubBin, prefix: [] },
      ['--scope', 'project', '--project', 'alpha'],
      { upstreamRange: '7d', windowSpec: { strictFilter: true, startMs: tStart }, maxPages: 1, pageLimit: 999 }
    )
    assert.equal(truncRes.ok, true)
    assert.equal(truncRes.truncated, true)
    assert.equal(truncRes.items.length, 2)

    // session_summary fallback must NOT copy cache-inclusive totalTokens into addedTokens, and confidence < 100
    const sumEv = evaluateFromBundle({
      bundle: {
        catalog: { projects: [{ id: 'p1', name: 'alpha' }], workspaces: [] },
        runs: { runs: [{ runId: 'run_s', endedAt: tEnd - 1000 }] },
        sessions: { items: [{ sessionId: 's_conf', linkRunIds: ['r1', 'r2'], totalTokens: 999_999, requestCount: 5 }] },
        deliveries: [],
        runRetros: { run_s: { subject: { id: 'run_s', endedAt: tEnd - 1000 }, facts: { totalTokens: 999_999, requestCount: 5 } } }
      },
      target: { project: 'alpha' },
      snapshotAt: '2027-01-02T08:00:00.000Z'
    })
    assert.equal(sumEv.windowResources.granularity, 'session_summary')
    assert.equal(sumEv.windowResources.tokens.addedTokens, null)
    assert.equal(sumEv.windowResources.tokens.totalTokensIncludingCache, 999_999)
    assert.ok(sumEv.confidence.score < 100)
    assert.ok(sumEv.confidence.blindSpots.includes('request_level_granularity_missing'))
    assert.ok(sumEv.confidence.blindSpots.includes('attribution_conflicts:1'))

    // windowActive annotation & factSet pruning (keep in-window ± 300s + cross-window effort reqs, drop unrelated far-out reqs)
    const prunedEv = evaluateFromBundle({
      bundle: {
        catalog: { projects: [{ id: 'p1', name: 'alpha' }], workspaces: [] },
        runs: { runs: [{ runId: 'r1', endedAt: tEnd - 1000 }] },
        sessions: { items: [
          { sessionId: 's_in', runId: 'r1', endedAt: tEnd - 1000 },
          { sessionId: 's_cross', runId: 'r1', endedAt: tStart - 3600_000 },
          { sessionId: 's_far', runId: 'r1', endedAt: tStart - 86400_000 }
        ] },
        requests: [
          { requestId: 'in_1', sessionId: 's_in', timestampMs: tEnd - 1000, inputTokens: 100, outputTokens: 10, estimatedCostUsd: 0.1 },
          { requestId: 'pad_1', sessionId: 's_in', timestampMs: tStart - 60_000, inputTokens: 50, outputTokens: 5, estimatedCostUsd: 0.05 },
          { requestId: 'cross_effort', sessionId: 's_cross', timestampMs: tStart - 7200_000, inputTokens: 200, outputTokens: 20, estimatedCostUsd: 0.2, deliveryKey: 'acme/alpha#9', effortPhase: 'initial' },
          { requestId: 'far_drop', sessionId: 's_far', timestampMs: tStart - 86400_000, inputTokens: 500, outputTokens: 50, estimatedCostUsd: 0.5 }
        ],
        deliveries: [{ repo: 'acme/alpha', prNumber: 9, mergedAt: new Date(tEnd - 500).toISOString(), runIds: ['r1'], sessionIds: ['s_in', 's_cross'] }],
        runRetros: { r1: { subject: { id: 'r1', endedAt: tEnd - 1000 }, facts: {} } }
      },
      target: { project: 'alpha', windowStart: new Date(tStart).toISOString(), windowEnd: new Date(tEnd).toISOString() },
      windowBounds: { strictFilter: true, startMs: tStart, endMs: tEnd },
      snapshotAt: '2027-01-02T08:00:00.000Z',
      includeFactSet: true
    })
    const sessById = new Map(prunedEv.factSet.sessions.map(s => [s.id, s]))
    assert.equal(sessById.get('s_in').windowActive, true)
    assert.equal(sessById.get('s_in').windowRequestCount, 1)
    assert.equal(sessById.get('s_cross').windowActive, false)
    assert.equal(sessById.get('s_far').windowActive, false)
    assert.deepEqual(prunedEv.factSet.requests.map(r => r.requestId).sort(), ['cross_effort', 'in_1', 'pad_1'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

function spawnCliAsync(args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolvePromise({ status: code, stdout, stderr }))
  })
}

function makeReviewerBench(t, { extraProjects = [], deliveries = [], sessions = [], requests = [], events = [], runs = [], runRetros = {}, extraOpts = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-r1b-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bundleFile = join(dir, 'b.json')
  const bundle = {
    catalog: {
      projects: [{ id: 'p1', name: 'alpha', repo: 'org/alpha', path: dir }, ...extraProjects],
      workspaces: extraOpts.workspaces || []
    },
    runs: { runs },
    sessions: { items: sessions },
    requests,
    deliveries,
    events,
    runRetros
  }
  if (extraOpts.majorEvents) bundle.majorEvents = extraOpts.majorEvents
  if (extraOpts.versionEvidence) bundle.versionEvidence = extraOpts.versionEvidence
  writeFileSync(bundleFile, JSON.stringify(bundle))
  return { dir, bundleFile }
}

const A40 = 'a'.repeat(40)
const B40 = 'b'.repeat(40)
const C40 = 'c'.repeat(40)
const D40 = 'd'.repeat(40)
const REVIEWER_SNAP = '2027-01-01T00:00:00.000Z'

function makeBenchDelivery(overrides = {}) {
  return {
    repo: 'org/alpha',
    prNumber: 1,
    mergedAt: '2026-12-31T21:00:00Z',
    mergeTreeSha: A40,
    mergeCommitSha: C40,
    review: { firstVerdict: 'APPROVE', reviewTreeSha: A40, lastReviewReceipt: 'verified' },
    mergeGate: { status: 'pass', passTreeSha: A40 },
    effort: { initial: { addedTokens: 100, proxyMs: 1000 } },
    owner: { reviewed: true, rounds: [] },
    chain: { status: 'continuous' },
    ...overrides
  }
}

test('R2: true parallel child-process ledger concurrency (500 v1 + 8 distinct + 8 same-key), corrupt/EISDIR abort, stale lock reclaim, and missing renderer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-r2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledgerPath = join(dir, 'ledger.jsonl')
  const v1Lines = Array.from({ length: 500 }, (_, i) =>
    JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', formulaVersion: '1.0.0', primaryScore: 90, seq: i, target: { project: 'alpha' } })
  )
  writeFileSync(ledgerPath, v1Lines.join('\n') + '\n')

  const runs = Array.from({ length: 8 }, (_, i) => ({ runId: `r${i}`, endedAt: '2026-12-31T21:00:00Z' }))
  const sessions = Array.from({ length: 8 }, (_, i) => ({ sessionId: `s${i}`, runId: `r${i}`, endedAt: '2026-12-31T21:00:00Z' }))
  const runRetros = Object.fromEntries(runs.map(r => [r.runId, { subject: { id: r.runId, endedAt: r.endedAt }, facts: {} }]))
  const bundleFile = join(dir, 'r2.json')
  writeFileSync(bundleFile, JSON.stringify({
    catalog: { projects: [{ id: 'p1', name: 'alpha', repo: 'org/alpha', path: dir }], workspaces: [] },
    runs: { runs },
    sessions: { items: sessions },
    requests: [],
    deliveries: [],
    runRetros
  }))

  // 8 truly concurrent processes with distinct --select r0..r7 -> ZERO dropped rows
  const distinctResults = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    spawnCliAsync([
      '--project', 'alpha',
      '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
      '--since-hours', '24', '--until-hours', '0',
      '--out', dir, '--no-gh', '--select', `r${i}`, '--json'
    ])
  ))
  const expectedKeys = new Set()
  for (const r of distinctResults) {
    assert.equal(r.status, 0, r.stderr)
    expectedKeys.add(JSON.parse(r.stdout).dedupeKey)
  }
  assert.equal(expectedKeys.size, 8)
  const afterDistinct = readFileSync(ledgerPath, 'utf8').trim().split('\n')
  assert.equal(afterDistinct.length, 508, '500 v1 lines + 8 distinct v2 lines must all persist')
  assert.deepEqual(afterDistinct.slice(0, 500), v1Lines)
  const storedV2Keys = new Set(afterDistinct.slice(500).map(l => JSON.parse(l).dedupeKey))
  assert.deepEqual(storedV2Keys, expectedKeys)

  // 8 truly concurrent processes with SAME --select r0 -> exactly 1 row for r0
  const sameResults = await Promise.all(Array.from({ length: 8 }, () =>
    spawnCliAsync([
      '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
      '--since-hours', '24', '--until-hours', '0',
      '--out', dir, '--no-gh', '--select', 'r0', '--json'
    ])
  ))
  const r0Key = JSON.parse(sameResults[0].stdout).dedupeKey
  for (const r of sameResults) {
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(r.stdout).dedupeKey, r0Key)
  }
  const afterSame = readFileSync(ledgerPath, 'utf8').trim().split('\n')
  assert.equal(afterSame.length, 508)
  assert.equal(afterSame.slice(500).filter(l => JSON.parse(l).dedupeKey === r0Key).length, 1)

  // Stale lock (dead PID + >30s old) is reclaimed cleanly
  writeFileSync(`${ledgerPath}.lock`, JSON.stringify({ pid: 999999, token: 'stale', ts: Date.now() - 60_000 }))
  const staleRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--select', 'r0', '--json'
  ], { encoding: 'utf8' })
  assert.equal(staleRes.status, 0, staleRes.stderr)
  assert.equal(existsSync(`${ledgerPath}.lock`), false, 'stale lock must be released after write')

  // Corrupt JSONL ledger aborts WITHOUT overwriting original bytes
  const corruptDir = join(dir, 'corrupt')
  mkdirSync(corruptDir)
  const corruptLedger = join(corruptDir, 'ledger.jsonl')
  const corruptPayload = `${v1Lines[0]}\n{not-valid-json\n`
  writeFileSync(corruptLedger, corruptPayload)
  const corruptRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', corruptDir, '--no-gh', '--select', 'r0', '--json'
  ], { encoding: 'utf8' })
  assert.equal(corruptRes.status, 1)
  assert.equal(readFileSync(corruptLedger, 'utf8'), corruptPayload, 'corrupt ledger must remain untouched')

  // Non-ENOENT read error (directory at ledger path -> EISDIR) aborts cleanly
  const eisdirDir = join(dir, 'eisdir')
  mkdirSync(join(eisdirDir, 'ledger.jsonl'), { recursive: true })
  const eisdirRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', eisdirDir, '--no-gh', '--select', 'r0', '--json'
  ], { encoding: 'utf8' })
  assert.equal(eisdirRes.status, 1)

  // Missing render-html.mjs genuinely exits 1 with explicit error
  const isoDir = join(dir, 'no-renderer')
  mkdirSync(isoDir)
  copyFileSync(script, join(isoDir, 'eval-flow.mjs'))
  copyFileSync(join(process.cwd(), 'skills/jsk-retro/scripts/score-engine.mjs'), join(isoDir, 'score-engine.mjs'))
  const noRenderRes = spawnSync(process.execPath, [
    join(isoDir, 'eval-flow.mjs'), '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--no-ledger', '--html'
  ], { encoding: 'utf8' })
  assert.equal(noRenderRes.status, 1)
  assert.match(noRenderRes.stderr, /未找到 HTML 渲染器/)
})

test('R3: excludes overlapping and future windows from trend baseline, keeps adjacent window, and isolates --extra-repo in scopeKey/dedupeKey/report', t => {
  const { dir, bundleFile } = makeReviewerBench(t, {
    deliveries: [
      makeBenchDelivery({ prNumber: 1, mergedAt: '2026-12-30T12:00:00Z' }),
      makeBenchDelivery({ prNumber: 2, mergedAt: '2026-12-31T21:00:00Z' })
    ]
  })
  const runAt = (snap, extra = []) => {
    const r = spawnSync(process.execPath, [
      script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', snap,
      '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--report', '--json', ...extra
    ], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }

  // First 24h window ending 2027-01-01T00:00:00Z
  const w1 = runAt('2027-01-01T00:00:00Z')
  assert.equal(w1.trend.priorV2EntryCount, 0)
  // Overlapping 24h window ending 1 minute later -> MUST exclude w1!
  const wOverlap = runAt('2027-01-01T00:01:00Z')
  assert.equal(wOverlap.trend.priorV2EntryCount, 0)
  assert.equal(wOverlap.trend.rollingBaseline, null)

  // Adjacent prior window 48..24h (ending 2026-12-31T00:00:00Z) vs 24..0h -> MUST include!
  const adjDir = mkdtempSync(join(tmpdir(), 'jsk-r3-adj-'))
  t.after(() => rmSync(adjDir, { recursive: true, force: true }))
  const runAdj = (snap, extra = []) => {
    const r = spawnSync(process.execPath, [
      script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', snap,
      '--since-hours', '24', '--until-hours', '0', '--out', adjDir, '--no-gh', '--report', '--json', ...extra
    ], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  const pPrev = runAdj('2026-12-31T00:00:00Z')
  assert.equal(pPrev.score, 100)
  const pCurr = runAdj('2027-01-01T00:00:00Z')
  assert.equal(pCurr.trend.priorV2EntryCount, 1)
  assert.equal(pCurr.trend.rollingBaseline, 100)
  // Running an earlier window after future entries exist must NOT include future entries
  const pEarlier = runAdj('2026-12-29T00:00:00Z')
  assert.equal(pEarlier.trend.priorV2EntryCount, 0)

  // --extra-repo isolation & order independence
  const extraA = join(dir, 'extra-a')
  const extraB = join(dir, 'extra-b')
  mkdirSync(extraA)
  mkdirSync(extraB)
  const baseRun = runAt(REVIEWER_SNAP)
  const withA = runAt(REVIEWER_SNAP, ['--extra-repo', extraA])
  const withAB = runAt(REVIEWER_SNAP, ['--extra-repo', extraA, '--extra-repo', extraB])
  const withBA = runAt(REVIEWER_SNAP, ['--extra-repo', extraB, '--extra-repo', extraA])
  assert.notEqual(baseRun.scopeKey, withA.scopeKey)
  assert.notEqual(baseRun.dedupeKey, withA.dedupeKey)
  assert.notEqual(baseRun.paths.report, withA.paths.report)
  assert.notEqual(withA.scopeKey, withAB.scopeKey)
  assert.equal(withAB.scopeKey, withBA.scopeKey)
  assert.equal(withAB.dedupeKey, withBA.dedupeKey)
})

test('R8: unifies half-open [start, end) window across preset/sliding, excludes old/boundary deliveries and old unlinked P0 events', t => {
  // Preset --range 24h with mergedAt === snapshotAt (right edge) -> excluded
  const bRight = makeReviewerBench(t, { deliveries: [makeBenchDelivery({ mergedAt: REVIEWER_SNAP })] })
  const rRight = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bRight.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--range', '24h', '--out', bRight.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rRight.status, 0, rRight.stderr)
  assert.equal(JSON.parse(rRight.stdout).totalMerged, 0)

  // Preset --range 24h with mergedAt = 2025-01-01 -> excluded
  const bOld = makeReviewerBench(t, { deliveries: [makeBenchDelivery({ mergedAt: '2025-01-01T00:00:00Z' })] })
  const rOld = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bOld.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--range', '24h', '--out', bOld.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rOld.status, 0, rOld.stderr)
  assert.equal(JSON.parse(rOld.stdout).totalMerged, 0)

  // Sliding window empty deliveries + 2024 unlinked wrong_env P0 -> exit 0
  const b2024 = makeReviewerBench(t, {
    events: [{ eventId: 'ev_2024', ts: '2024-06-01T00:00:00Z', kind: 'wrong_env', severity: 'P0', detail: 'old incident' }]
  })
  const r2024 = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', b2024.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', b2024.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(r2024.status, 0, r2024.stderr)
  assert.equal(JSON.parse(r2024.stdout).majorEvents.length, 0)

  // Missing-timestamp unlinked wrong_env P0 -> exit 0 + blind spot
  const bNoTs = makeReviewerBench(t, {
    events: [{ eventId: 'ev_nots', kind: 'wrong_env', severity: 'P0', detail: 'undated incident' }]
  })
  const rNoTs = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bNoTs.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bNoTs.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rNoTs.status, 0, rNoTs.stderr)
  const jNoTs = JSON.parse(rNoTs.stdout)
  assert.ok(jNoTs.confidence.blindSpots.includes('events_missing_timestamp:1'))

  // Control: in-window wrong_env P0 -> exit 2
  const bInWin = makeReviewerBench(t, {
    events: [{ eventId: 'ev_now', ts: '2026-12-31T22:00:00Z', kind: 'wrong_env', severity: 'P0', detail: 'active incident' }]
  })
  const rInWin = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bInWin.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bInWin.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rInWin.status, 2, rInWin.stderr)

  // Pre-window traceable merge_gate linked to in-window delivery stays in mergeGateHistory;
  // pre-window wrong_env linked to in-window delivery stays as evidence without firing new alert.
  const bTrace = makeReviewerBench(t, {
    deliveries: [makeBenchDelivery({ mergeGate: null })],
    events: [
      { eventId: 'mg_pre', ts: '2026-12-30T23:55:00Z', kind: 'merge_gate', mode: 'single', repo: 'org/alpha', prNumber: 1, outcome: 'pass', result: 'pass', treeSha: A40 },
      { eventId: 'p0_pre', ts: '2026-12-30T23:50:00Z', kind: 'wrong_env', severity: 'P0', repo: 'org/alpha', prNumber: 1, detail: 'pre-window issue' }
    ]
  })
  const rTrace = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bTrace.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bTrace.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rTrace.status, 0, rTrace.stderr)
  const jTrace = JSON.parse(rTrace.stdout)
  assert.equal(jTrace.deliveries[0].mergeGateHistory.length, 1)
  assert.equal(jTrace.majorEvents[0].windowRelation, 'pre_window_traced')
})

test('R9 & R14: isolates single-project scope, preserves same-SHA fork deliveries, and prioritizes mainline over unmerged HEAD', t => {
  const dirBeta = mkdtempSync(join(tmpdir(), 'jsk-r9-beta-'))
  t.after(() => rmSync(dirBeta, { recursive: true, force: true }))
  const bDual = makeReviewerBench(t, {
    extraProjects: [{ id: 'p2', name: 'beta', repo: 'org/beta', path: dirBeta }],
    sessions: [
      { sessionId: 'sa', repo: 'org/alpha', endedAt: '2026-12-31T21:00:00Z' },
      { sessionId: 'sb', repo: 'org/beta', endedAt: '2026-12-31T21:00:00Z' },
      { sessionId: 'su', endedAt: '2026-12-31T21:00:00Z' }
    ],
    requests: [
      { requestId: 'ra', sessionId: 'sa', repo: 'org/alpha', timestampMs: Date.parse('2026-12-31T20:00:00Z'), inputTokens: 1, outputTokens: 0 },
      { requestId: 'rb', sessionId: 'sb', repo: 'org/beta', timestampMs: Date.parse('2026-12-31T20:00:00Z'), inputTokens: 1000, outputTokens: 0 }
    ],
    deliveries: [
      makeBenchDelivery({ repo: 'org/alpha', prNumber: 1, mergeCommitSha: C40, sessionIds: ['sa'] }),
      makeBenchDelivery({ repo: 'org/beta', prNumber: 1, mergeCommitSha: D40, sessionIds: ['sb'] })
    ]
  })
  const rAlpha = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bDual.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bDual.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rAlpha.status, 0, rAlpha.stderr)
  const jAlpha = JSON.parse(rAlpha.stdout)
  assert.equal(jAlpha.totalMerged, 1)
  assert.deepEqual(jAlpha.deliveries.map(d => d.key), ['org/alpha#1'])
  assert.equal(jAlpha.windowResources.tokens.addedTokens, 1)

  const rAll = spawnSync(process.execPath, [
    script, '--projects', 'all', '--bundle', bDual.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bDual.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rAll.status, 0, rAll.stderr)
  const jAll = JSON.parse(rAll.stdout)
  assert.equal(jAll.totalMerged, 2)
  assert.equal(jAll.windowResources.tokens.addedTokens, 1001)
  assert.equal(jAll.attributionSummary.unboundSessions, 3)

  // Fork with IDENTICAL mergeCommitSha -> MUST stay 2 separate deliveries!
  const bFork = makeReviewerBench(t, {
    deliveries: [
      makeBenchDelivery({ repo: 'org/alpha', prNumber: 1, mergeCommitSha: C40 }),
      makeBenchDelivery({ repo: 'fork/alpha', prNumber: 1, mergeCommitSha: C40 })
    ]
  })
  const rFork = spawnSync(process.execPath, [
    script, '--projects', 'all', '--bundle', bFork.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bFork.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rFork.status, 0, rFork.stderr)
  const jFork = JSON.parse(rFork.stdout)
  assert.equal(jFork.totalMerged, 2)
  assert.deepEqual(jFork.deliveries.map(d => d.key).sort(), ['fork/alpha#1', 'org/alpha#1'])

  // R14: mainline ref prioritized over unmerged feature-branch HEAD
  const gitDir = mkdtempSync(join(tmpdir(), 'jsk-r14-'))
  t.after(() => rmSync(gitDir, { recursive: true, force: true }))
  const g = args => execFileSync('git', args, { cwd: gitDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  g(['init', '-b', 'main'])
  g(['config', 'user.email', 'test@example.com'])
  g(['config', 'user.name', 'Test User'])
  g(['remote', 'add', 'origin', 'https://github.com/org/alpha.git'])
  writeFileSync(join(gitDir, 'f.txt'), 'main\n')
  g(['add', 'f.txt'])
  g(['commit', '-m', 'feat: main delivery (#1)'])
  const mainSha = g(['rev-parse', 'HEAD'])
  g(['checkout', '-b', 'feat-unmerged'])
  writeFileSync(join(gitDir, 'f.txt'), 'branch-1\n')
  g(['commit', '-am', 'feat: draft hijack (#1)'])
  writeFileSync(join(gitDir, 'f.txt'), 'branch-99\n')
  g(['commit', '-am', 'feat: unmerged draft (#99)'])
  const disc = discoverGitDeliveries([gitDir])
  assert.equal(disc.deliveries.length, 1)
  assert.equal(disc.deliveries[0].key, 'org/alpha#1')
  assert.equal(disc.deliveries[0].mergeCommitSha, mainSha)
})

test('R10: CLI serializes canonical effectiveSelectedIds for short PR, full key, --run, and worktree alias', t => {
  const b = makeReviewerBench(t, {
    deliveries: [makeBenchDelivery({ sessionIds: ['s1'], runIds: ['run_1'], worktrees: ['/wt/wt-a'] })],
    sessions: [{ sessionId: 's1', runId: 'run_1', cwd: '/wt/wt-a', endedAt: '2026-12-31T21:00:00Z' }],
    runs: [{ runId: 'run_1', endedAt: '2026-12-31T21:00:00Z', sessionIds: ['s1'], workspacePaths: ['/wt/wt-a'] }],
    runRetros: { run_1: { subject: { id: 'run_1', endedAt: '2026-12-31T21:00:00Z', workspacePaths: ['/wt/wt-a'] }, facts: {} } }
  })
  const cases = [
    { args: ['--project', 'alpha', '--scope-kind', 'pr', '--select', '1', '--html'], expectIds: ['org/alpha#1'], expectKind: 'pr' },
    { args: ['--project', 'alpha', '--scope-kind', 'pr', '--select', 'org/alpha#1', '--html'], expectIds: ['org/alpha#1'], expectKind: 'pr' },
    { args: ['--run', 'run_1', '--html'], expectIds: ['run_1'], expectKind: 'flow' },
    { args: ['--project', 'alpha', '--scope-kind', 'worktree', '--select', 'wt-a', '--html'], expectIds: ['org/alpha::/wt/wt-a'], expectKind: 'worktree' }
  ]
  for (const c of cases) {
    const res = spawnSync(process.execPath, [
      script, '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
      '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--no-gh', '--no-ledger', '--json', ...c.args
    ], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const j = JSON.parse(res.stdout)
    assert.deepEqual(j.initialSelection.selectedIds, c.expectIds)
    assert.equal(j.initialSelection.scopeKind, c.expectKind)
    assert.equal(j.commonCount, 1)
    assert.equal(j.score, 100)
    const html = readFileSync(j.paths.html, 'utf8')
    const embedded = JSON.parse(html.match(/<script type="application\/json" id="retro-data">([\s\S]*?)<\/script>/)[1])
    assert.deepEqual(embedded.factSet.initialSelection.selectedIds, c.expectIds)
    assert.deepEqual(embedded.factSet.initialScope.selectedIds, c.expectIds)
  }
})

test('R11: repo_lock never increments knownSessionCount; only runtime_loaded/sessionLoadedHash proves session load', t => {
  const bLock = makeReviewerBench(t, {
    sessions: [{ sessionId: 's1', endedAt: '2026-12-31T21:00:00Z' }],
    events: [{ eventId: 'bind1', ts: '2026-12-31T21:00:00Z', kind: 'bind', sessionId: 's1', skillHash: 'abcd', skillVersionSource: 'repo_lock' }]
  })
  const rLock = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bLock.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bLock.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rLock.status, 0, rLock.stderr)
  const jLock = JSON.parse(rLock.stdout)
  assert.equal(jLock.versionEvidence.knownSessionCount, 0)
  assert.equal(jLock.versionEvidence.unknownSessionCount, 1)
  assert.equal(jLock.versionEvidence.repoTimeLock.primaryHash, 'abcd')

  const bRuntime = makeReviewerBench(t, {
    sessions: [{ sessionId: 's1', endedAt: '2026-12-31T21:00:00Z' }],
    events: [{ eventId: 'bind2', ts: '2026-12-31T21:00:00Z', kind: 'bind', sessionId: 's1', sessionLoadedHash: 'ef01', skillVersionSource: 'runtime_loaded' }]
  })
  const rRuntime = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bRuntime.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bRuntime.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rRuntime.status, 0, rRuntime.stderr)
  const jRuntime = JSON.parse(rRuntime.stdout)
  assert.equal(jRuntime.versionEvidence.knownSessionCount, 1)
  assert.equal(jRuntime.versionEvidence.unknownSessionCount, 0)
  assert.equal(jRuntime.versionEvidence.sessionLoadedHashes.ef01.count, 1)
})

test('R12: empty dir, {}, and corrupt JSON bundles exit 1; explicit empty containers exit 0; partial corrupt file records source error', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-r12-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const emptyDir = join(dir, 'empty')
  mkdirSync(emptyDir)
  const emptyObj = join(dir, 'empty.json')
  writeFileSync(emptyObj, '{}')
  const badJson = join(dir, 'bad.json')
  writeFileSync(badJson, '{bad')
  const validEmptyReqs = join(dir, 'reqs.json')
  writeFileSync(validEmptyReqs, JSON.stringify({ requests: [] }))
  const validLegacy = join(dir, 'legacy.json')
  writeFileSync(validLegacy, JSON.stringify({ runRetros: {} }))
  const partialDir = join(dir, 'partial')
  mkdirSync(partialDir)
  writeFileSync(join(partialDir, 'requests.json'), '[]')
  writeFileSync(join(partialDir, 'events.json'), '{broken')

  for (const target of [emptyDir, emptyObj, badJson]) {
    const res = spawnSync(process.execPath, [
      script, '--project', 'demo', '--bundle', target, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    assert.equal(res.status, 1, `expected exit 1 for ${target}`)
    assert.match(res.stderr, /all_required_sources_failed/)
  }
  for (const target of [validEmptyReqs, validLegacy]) {
    const res = spawnSync(process.execPath, [
      script, '--project', 'demo', '--bundle', target, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
  }
  const partRes = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', partialDir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(partRes.status, 0, partRes.stderr)
  assert.ok(JSON.parse(partRes.stdout).coverage.sourceErrors.includes('bundle_corrupt:events.json'))
})

test('R13: CLI JSON and Markdown retain originalBlockers, newRegressions, reviewRounds, postReviewDelta, reworkChains, and partialMetrics', t => {
  const b = makeReviewerBench(t, {
    deliveries: [makeBenchDelivery({
      review: {
        firstVerdict: 'REQUEST_CHANGES',
        secondVerdict: 'APPROVE',
        reviewTreeSha: A40,
        lastReviewReceipt: 'verified',
        originalBlockers: [
          { id: 'R1', counterexampleId: 'ce-1', entry: 'src/a.mjs:10', condition: 'empty input crash', status: 'closed', verificationReceipt: 'verified-r2' },
          { id: 'R2', counterexampleId: 'ce-2', entry: 'src/b.mjs:22', condition: 'stale cache hit', status: 'open', verificationReceipt: 'pending' }
        ],
        newRegressions: [
          { id: 'N1', counterexampleId: 'nr-1', entry: 'src/c.mjs:5', condition: 'timeout regression', status: 'new_regression', verificationReceipt: 'open' }
        ],
        reviewRounds: [
          { round: 1, verdict: 'REQUEST_CHANGES', candidateSha: B40, candidateTreeSha: B40, receipt: 'rev-1', newRegressionIds: ['N1'] },
          { round: 2, verdict: 'APPROVE', candidateSha: C40, candidateTreeSha: A40, receipt: 'rev-2', closedBlockerIds: ['R1'] }
        ],
        postReviewDelta: { kind: 'mechanical_sync', filesChanged: 1, insertions: 2, deletions: 1, verifier: 'codex-r2', receipt: 'delta-ok', exception: 'rebase_only', summary: 'rebased onto main' }
      },
      effort: { initial: { addedTokens: 100, proxyMs: 1000 }, rework: { addedTokens: 50, proxyMs: 500 }, hasRework: true },
      reworkChains: [
        { kind: 'independent_fixer', role: 'fixer', sessionId: 'sess-fix-1', dispatchId: 'd-1', status: 'closed', receipt: 'fix-ok', successor: 'sess-fix-2' }
      ]
    })]
  })
  const res = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--no-gh', '--no-ledger', '--report', '--json'
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const j = JSON.parse(res.stdout)
  const d = j.deliveries[0]
  assert.equal(d.originalBlockers.length, 2)
  assert.equal(d.originalBlockers[0].entry, 'src/a.mjs:10')
  assert.equal(d.originalBlockers[1].status, 'open')
  assert.equal(d.newRegressions.length, 1)
  assert.equal(d.reviewRounds.length, 2)
  assert.equal(d.postReviewDelta.verifier, 'codex-r2')
  assert.equal(d.reworkChains[0].kind, 'independent_fixer')
  const md = readFileSync(j.paths.report, 'utf8')
  assert.match(md, /\[原反例 R1\] closed/)
  assert.match(md, /\[原反例 R2\] open/)
  assert.match(md, /\[新增回归 N1\] new_regression/)
  assert.match(md, /核销者：codex-r2/)
  assert.match(md, /\[返修链 independent_fixer\]/)
})

test('R2-r2: live lock is never reclaimed by age (incl. SIGSTOP/SIGCONT holder), corrupt lock obeys grace period', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-r2-live-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledgerPath = join(dir, 'ledger.jsonl')
  const lockPath = `${ledgerPath}.lock`
  const v1Lines = Array.from({ length: 50 }, (_, i) =>
    JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', formulaVersion: '1.0.0', primaryScore: 90, seq: i, target: { project: 'alpha' } })
  )
  writeFileSync(ledgerPath, v1Lines.join('\n') + '\n')
  const bundleFile = join(dir, 'b.json')
  writeFileSync(bundleFile, JSON.stringify({
    catalog: { projects: [{ id: 'p1', name: 'alpha', repo: 'org/alpha', path: dir }], workspaces: [] },
    runs: { runs: [{ runId: 'r0', endedAt: '2026-12-31T21:00:00Z' }, { runId: 'r1', endedAt: '2026-12-31T21:00:00Z' }] },
    sessions: { items: [] },
    requests: [],
    deliveries: [],
    runRetros: {
      r0: { subject: { id: 'r0', endedAt: '2026-12-31T21:00:00Z' }, facts: {} },
      r1: { subject: { id: 'r1', endedAt: '2026-12-31T21:00:00Z' }, facts: {} }
    }
  }))

  // 1) Live PID lock file aged 1h must NOT be stolen even with tiny JSK_LEDGER_LOCK_STALE_MS
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live-holder-tok', ts: Date.now() - 3600_000 }))
  const agedLiveRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--select', 'r1', '--json'
  ], {
    encoding: 'utf8',
    env: { ...process.env, JSK_LEDGER_LOCK_TIMEOUT_MS: '250', JSK_LEDGER_LOCK_STALE_MS: '50' }
  })
  assert.equal(agedLiveRes.status, 1)
  assert.match(agedLiveRes.stderr, /获取账本锁超时/)
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, 'live-holder-tok')
  rmSync(lockPath, { force: true })

  // 2) Real SIGSTOP/SIGCONT child holding withFileLockSync: competitor times out without stealing, resumed child writes cleanly (0 dropped rows)
  const releaseFile = join(dir, 'release')
  const holderScript = `
    import { existsSync, readFileSync } from 'node:fs'
    import { withFileLockSync, writeFileAtomic } from ${JSON.stringify(pathToFileURL(script).href)}
    const sab = new Int32Array(new SharedArrayBuffer(4))
    withFileLockSync(${JSON.stringify(lockPath)}, () => {
      process.stdout.write('LOCKED\\n')
      while (!existsSync(${JSON.stringify(releaseFile)})) {
        Atomics.wait(sab, 0, 0, 20)
      }
      const prev = readFileSync(${JSON.stringify(ledgerPath)}, 'utf8')
      const r0 = JSON.stringify({ ts: ${JSON.stringify(REVIEWER_SNAP)}, formulaVersion: '2.0.0', dedupeKey: 'holder-r0', target: { project: 'alpha' } })
      writeFileAtomic(${JSON.stringify(ledgerPath)}, prev + r0 + '\\n')
    }, { timeoutMs: 5000, corruptGraceMs: 50 })
  `
  const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolveReady, rejectReady) => {
    let out = ''
    let err = ''
    holder.stdout.setEncoding('utf8')
    holder.stderr.setEncoding('utf8')
    holder.stdout.on('data', chunk => {
      out += chunk
      if (out.includes('LOCKED')) resolveReady()
    })
    holder.stderr.on('data', chunk => { err += chunk })
    holder.once('exit', code => rejectReady(new Error(`holder exited early (${code}): ${err}`)))
  })
  const origLockToken = JSON.parse(readFileSync(lockPath, 'utf8')).token
  holder.kill('SIGSTOP')
  try {
    await new Promise(r => setTimeout(r, 120))
    const competitor = await new Promise((resolveComp, rejectComp) => {
      const c = spawn(process.execPath, [
        script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
        '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--select', 'r1', '--json'
      ], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, JSK_LEDGER_LOCK_TIMEOUT_MS: '250', JSK_LEDGER_LOCK_STALE_MS: '50' }
      })
      let stderr = ''
      c.stderr.setEncoding('utf8')
      c.stderr.on('data', d => { stderr += d })
      c.once('error', rejectComp)
      c.once('close', status => resolveComp({ status, stderr }))
    })
    assert.equal(competitor.status, 1)
    assert.match(competitor.stderr, /获取账本锁超时/)
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, origLockToken, 'competitor must NOT delete live SIGSTOP lock')
    assert.equal(readFileSync(ledgerPath, 'utf8').trim().split('\n').length, 50)
  } finally {
    writeFileSync(releaseFile, 'go')
    holder.kill('SIGCONT')
  }
  const holderExit = await new Promise(r => holder.once('close', r))
  assert.equal(holderExit, 0)
  assert.equal(existsSync(lockPath), false)

  const afterResumeRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--select', 'r1', '--json'
  ], { encoding: 'utf8' })
  assert.equal(afterResumeRes.status, 0, afterResumeRes.stderr)
  const finalLines = readFileSync(ledgerPath, 'utf8').trim().split('\n')
  assert.equal(finalLines.length, 52, '50 v1 + holder-r0 + r1 must all survive')
  assert.ok(finalLines.some(l => JSON.parse(l).dedupeKey === 'holder-r0'))

  // 3) Corrupt lock file: fresh (< grace) is NOT reclaimed; expired (> grace) IS reclaimed via tombstone
  writeFileSync(lockPath, '{broken')
  const freshCorrupt = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--select', 'r1', '--json'
  ], {
    encoding: 'utf8',
    env: { ...process.env, JSK_LEDGER_LOCK_TIMEOUT_MS: '150', JSK_LEDGER_LOCK_STALE_MS: '5000' }
  })
  assert.equal(freshCorrupt.status, 1)
  assert.match(freshCorrupt.stderr, /获取账本锁超时/)

  const past = new Date(Date.now() - 10_000)
  utimesSync(lockPath, past, past)
  const staleCorrupt = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--select', 'r1', '--json'
  ], {
    encoding: 'utf8',
    env: { ...process.env, JSK_LEDGER_LOCK_TIMEOUT_MS: '1000', JSK_LEDGER_LOCK_STALE_MS: '5000' }
  })
  assert.equal(staleCorrupt.status, 0, staleCorrupt.stderr)
  assert.equal(existsSync(lockPath), false)
})

test('R5-r2: real merge-gate.mjs single/watch PASS (with hardFail:false), drift->PASS, timeout, and waiting end-to-end into eval-flow.mjs', t => {
  const mgScript = join(process.cwd(), 'skills/jsk-pr/scripts/merge-gate.mjs')
  const cwd = mkdtempSync(join(tmpdir(), 'jsk-r5-e2e-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  assert.equal(spawnSync('git', ['init'], { cwd }).status, 0)
  assert.equal(spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/org/sample-app.git'], { cwd }).status, 0)

  const BASE = '1111111111111111111111111111111111111111'
  const HEAD = '2222222222222222222222222222222222222222'
  const MERGE = '3333333333333333333333333333333333333333'
  const TREE = '4444444444444444444444444444444444444444'
  const MOVED = '5555555555555555555555555555555555555555'
  const eventsFile = join(cwd, '.git', 'jsk-sessions', 'events.jsonl')
  const stateFile = join(cwd, 'gh-state.json')
  writeFileSync(join(cwd, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs')
const apiPath = process.argv[3] || ''
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'))
if (apiPath.endsWith('/pulls/99')) {
  console.log(JSON.stringify({ number: 99, state: 'open', draft: false, mergeable: true, base: { ref: 'main', sha: ${JSON.stringify(BASE)} }, head: { sha: ${JSON.stringify(HEAD)} }, merge_commit_sha: ${JSON.stringify(MERGE)} }))
  process.exit(0)
}
if (apiPath.includes('/git/ref/heads/')) {
  console.log(JSON.stringify({ object: { sha: state.mode === 'drift' ? ${JSON.stringify(MOVED)} : ${JSON.stringify(BASE)} } }))
  process.exit(0)
}
if (apiPath.includes('/commits/' + ${JSON.stringify(MERGE)}) && !apiPath.includes('/check-runs')) {
  console.log(JSON.stringify({ sha: ${JSON.stringify(MERGE)}, parents: [{ sha: ${JSON.stringify(BASE)} }, { sha: ${JSON.stringify(HEAD)} }], commit: { tree: { sha: ${JSON.stringify(TREE)} } } }))
  process.exit(0)
}
if (apiPath.includes('/check-runs')) {
  const run = state.mode === 'timeout'
    ? { id: 1, name: 'ci/build', status: 'in_progress', conclusion: null }
    : { id: 1, name: 'ci/build', status: 'completed', conclusion: 'success' }
  console.log(JSON.stringify([{ check_runs: [run] }]))
  process.exit(0)
}
if (apiPath.includes('/statuses')) {
  console.log(JSON.stringify([[]]))
  process.exit(0)
}
process.exit(1)
`, { mode: 0o755 })

  const env = { ...process.env, PATH: `${cwd}:${process.env.PATH}`, CODEX_SESSION_ID: 'mg-r5', JSK_HOOK_NO_RECORD: '' }
  delete env.ORCA_ACP_DIRECT_MCP_AGENT
  const emitGate = (mode, args) => {
    writeFileSync(stateFile, JSON.stringify({ mode }))
    const res = spawnSync(process.execPath, [mgScript, '99', '--remote-only', ...args], { cwd, encoding: 'utf8', env })
    const lines = readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean)
    return { res, event: JSON.parse(lines[lines.length - 1]) }
  }
  const singlePass = emitGate('pass', ['--json'])
  assert.equal(singlePass.res.status, 0, singlePass.res.stderr)
  assert.equal(singlePass.event.hardFail, false)
  assert.equal(singlePass.event.result, 'pass')

  const watchPass = emitGate('pass', ['--watch', '--interval', '5', '--timeout', '15'])
  assert.equal(watchPass.res.status, 0, watchPass.res.stderr)
  assert.equal(watchPass.event.hardFail, false)
  assert.equal(watchPass.event.mode, 'watch')

  const watchDrift = emitGate('drift', ['--watch', '--interval', '5', '--timeout', '15'])
  assert.equal(watchDrift.res.status, 2)

  const watchTimeout = emitGate('timeout', ['--watch', '--interval', '5', '--timeout', '1'])
  assert.equal(watchTimeout.res.status, 1)

  const evalOutDir = mkdtempSync(join(tmpdir(), 'jsk-r5-eval-'))
  t.after(() => rmSync(evalOutDir, { recursive: true, force: true }))
  const evalWithEvents = evList => {
    const bf = join(evalOutDir, `b-${Math.random().toString(36).slice(2)}.json`)
    writeFileSync(bf, JSON.stringify({
      catalog: { projects: [{ id: 'p1', name: 'sample-app', repo: 'org/sample-app', path: evalOutDir }], workspaces: [] },
      runs: { runs: [] },
      sessions: { items: [] },
      requests: [],
      deliveries: [{
        repo: 'org/sample-app',
        prNumber: 99,
        mergedAt: '2027-01-02T12:00:00Z',
        mergeTreeSha: TREE,
        mergeCommitSha: MERGE,
        review: { firstVerdict: 'APPROVE', reviewTreeSha: TREE, lastReviewReceipt: 'verified' },
        effort: { initial: { addedTokens: 100, proxyMs: 1000 } },
        owner: { reviewed: true, rounds: [] },
        chain: { status: 'continuous' }
      }],
      events: evList,
      runRetros: {}
    }))
    const res = spawnSync(process.execPath, [
      script, '--projects', 'all', '--range', '7d', '--snapshot-at', '2027-01-03T00:00:00Z',
      '--bundle', bf, '--out', evalOutDir, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    return JSON.parse(res.stdout)
  }

  const stamp = (ev, ts) => ({ ...ev, ts })
  // Single PASS & watch PASS both score M05=pass (1/1, 100)
  for (const passEv of [singlePass.event, watchPass.event]) {
    const j = evalWithEvents([stamp(passEv, '2027-01-02T11:00:00Z')])
    assert.equal(j.deliveries[0].m05.status, 'pass')
    assert.equal(j.commonCount, 1)
    assert.equal(j.score, 100)
  }
  // Drift followed by real PASS -> M05=pass (1/1, 100)
  const jDriftPass = evalWithEvents([
    stamp(watchDrift.event, '2027-01-02T10:00:00Z'),
    stamp(watchPass.event, '2027-01-02T11:00:00Z')
  ])
  assert.equal(jDriftPass.deliveries[0].m05.status, 'pass')
  assert.equal(jDriftPass.commonCount, 1)
  assert.equal(jDriftPass.score, 100)

  // Only timeout -> 0/1 missing_m05_gate_tree
  const jTimeout = evalWithEvents([stamp(watchTimeout.event, '2027-01-02T11:00:00Z')])
  assert.equal(jTimeout.commonCount, 0)
  assert.ok(jTimeout.excluded[0].reasons.includes('missing_m05_gate_tree'))

  // Explicit waiting/pending -> 0/1, waiting
  const jWaiting = evalWithEvents([{
    kind: 'merge_gate', mode: 'single', repo: 'org/sample-app', prNumber: 99,
    ts: '2027-01-02T11:00:00Z', outcome: 'pending', result: 'pending', pending: true, waiting: true, hardFail: false
  }])
  assert.equal(jWaiting.commonCount, 0)
  assert.equal(jWaiting.mergeGateRecords[0].classification, 'waiting')
})

test('R6-r2: review.lastRoundKind substantive/fix kinds exclude deliveries missing rework effort via shared v2DetectSubstantiveRevision', t => {
  const runEval = d => {
    const b = makeReviewerBench(t, { deliveries: [d] })
    const res = spawnSync(process.execPath, [
      script, '--project', 'alpha', '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
      '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    return JSON.parse(res.stdout)
  }

  for (const roundKind of ['substantive', 'ci_fix', 'test_fix', 'feature_fix', 'bugfix']) {
    for (const receipt of ['verified', 'pending_receipt']) {
      const j = runEval(makeBenchDelivery({
        review: { firstVerdict: 'APPROVE', reviewTreeSha: A40, lastRoundKind: roundKind, lastReviewReceipt: receipt }
      }))
      assert.equal(j.commonCount, 0, `${roundKind}/${receipt} must be excluded`)
      assert.ok(j.excluded[0].reasons.includes('missing_m06_tokens'))
      assert.ok(j.excluded[0].reasons.includes('missing_m07_proxy_hours'))
    }
  }
  // Supplying rework tokens + proxyMs makes substantive revision scorable: 100 - (12.5*20/120 + 12.5*500/1500) = 93.8
  const jValid = runEval(makeBenchDelivery({
    review: { firstVerdict: 'APPROVE', reviewTreeSha: A40, lastRoundKind: 'substantive', lastReviewReceipt: 'verified' },
    effort: { initial: { addedTokens: 100, proxyMs: 1000 }, rework: { addedTokens: 20, proxyMs: 500 } }
  }))
  assert.equal(jValid.commonCount, 1)
  assert.equal(jValid.score, 93.8)

  // Controls: mechanical_sync, coord_authorized, pure same_tree_rerun reworkChain, and truly no revision stay in sample
  const jMech = runEval(makeBenchDelivery({
    review: { firstVerdict: 'APPROVE', reviewTreeSha: A40, lastRoundKind: 'mechanical_sync', lastReviewReceipt: 'verified' }
  }))
  assert.equal(jMech.commonCount, 1)
  assert.equal(jMech.score, 100)

  const jCoord = runEval(makeBenchDelivery({
    review: { firstVerdict: 'APPROVE', reviewTreeSha: A40, lastRoundKind: 'no_rework', lastReviewReceipt: 'coord_authorized' }
  }))
  assert.equal(jCoord.commonCount, 1)
  assert.equal(jCoord.metrics.M09.status, 'scored')
  assert.equal(jCoord.metrics.M09.numerator, 0)

  const jNoRev = runEval(makeBenchDelivery({
    reworkChains: [{ kind: 'same_tree_rerun', status: 'closed' }]
  }))
  assert.equal(jNoRev.commonCount, 1)
  assert.equal(jNoRev.score, 100)
})

test('R8-r2: delivery.chain.issues obeys unified time-window attribution and same-eventId merge never promotes pre-window to alert', t => {
  const runChainAt = ts => {
    const b = makeReviewerBench(t, {
      deliveries: [makeBenchDelivery({
        chain: { status: 'disrupted', issues: [{ eventId: 'ch_1', kind: 'wrong_env', severity: 'P0', ts, detail: 'wrong stack' }] }
      })]
    })
    const res = spawnSync(process.execPath, [
      script, '--project', 'alpha', '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
      '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    return { status: res.status, json: JSON.parse(res.stdout), stderr: res.stderr }
  }

  const pre = runChainAt('2024-01-01T00:00:00Z')
  assert.equal(pre.status, 0, pre.stderr)
  assert.equal(pre.json.deliveries[0].m08.status, 'fail')
  assert.equal(pre.json.majorEvents.length, 1)
  assert.equal(pre.json.majorEvents[0].windowRelation, 'pre_window_traced')
  assert.equal(pre.json.majorEvents[0].triggersAlert, false)

  const inWin = runChainAt('2026-12-31T21:00:00Z')
  assert.equal(inWin.status, 2, inWin.stderr)
  assert.equal(inWin.json.deliveries[0].m08.status, 'fail')
  assert.equal(inWin.json.majorEvents[0].triggersAlert, true)

  const rightEdge = runChainAt(REVIEWER_SNAP)
  assert.equal(rightEdge.status, 0, rightEdge.stderr)
  assert.equal(rightEdge.json.majorEvents.length, 0)

  // Duplicate eventId across pre-window event and undated delivery.chain.issue must stay non-alerting
  const bDup = makeReviewerBench(t, {
    deliveries: [makeBenchDelivery({
      chain: { status: 'disrupted', issues: [{ eventId: 'dup_p0', kind: 'wrong_env', severity: 'P0', detail: 'chain dup' }] }
    })],
    events: [{ eventId: 'dup_p0', ts: '2024-01-01T00:00:00Z', kind: 'wrong_env', severity: 'P0', repo: 'org/alpha', prNumber: 1, detail: 'old dup' }]
  })
  const rDup = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', bDup.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bDup.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rDup.status, 0, rDup.stderr)
  const jDup = JSON.parse(rDup.stdout)
  assert.equal(jDup.majorEvents[0].windowRelation, 'pre_window_traced')
  assert.equal(jDup.majorEvents[0].triggersAlert, false)
})

test('R9-r2: --worktree strictly isolates snapshot and sets canonical initialSelection (incl. deleted worktree fallback)', t => {
  const dirBeta = mkdtempSync(join(tmpdir(), 'jsk-r9r2-beta-'))
  t.after(() => rmSync(dirBeta, { recursive: true, force: true }))
  const waPath = join(dirBeta, 'wt-alpha')
  const wa2Path = join(dirBeta, 'wt-alpha-2')
  const wbPath = join(dirBeta, 'wt-beta')
  const b = makeReviewerBench(t, {
    extraProjects: [{ id: 'p2', name: 'beta', repo: 'org/beta', path: dirBeta }],
    extraOpts: {
      workspaces: [
        { id: 'wa', projectId: 'p1', path: waPath },
        { id: 'wa2', projectId: 'p1', path: wa2Path },
        { id: 'wb', projectId: 'p2', path: wbPath }
      ]
    },
    sessions: [
      { sessionId: 'sa', repo: 'org/alpha', cwd: waPath, endedAt: '2026-12-31T21:00:00Z' },
      { sessionId: 'sa2', repo: 'org/alpha', cwd: wa2Path, endedAt: '2026-12-31T21:00:00Z' },
      { sessionId: 'sb', repo: 'org/beta', cwd: wbPath, endedAt: '2026-12-31T21:00:00Z' },
      { sessionId: 'su', endedAt: '2026-12-31T21:00:00Z' }
    ],
    requests: [
      { requestId: 'ra', sessionId: 'sa', cwd: waPath, timestampMs: Date.parse('2026-12-31T20:00:00Z'), inputTokens: 1, outputTokens: 0 },
      { requestId: 'ra2', sessionId: 'sa2', cwd: wa2Path, timestampMs: Date.parse('2026-12-31T20:00:00Z'), inputTokens: 100, outputTokens: 0 },
      { requestId: 'rb', sessionId: 'sb', cwd: wbPath, timestampMs: Date.parse('2026-12-31T20:00:00Z'), inputTokens: 1000, outputTokens: 0 }
    ],
    deliveries: [
      makeBenchDelivery({ repo: 'org/alpha', prNumber: 1, mergeCommitSha: C40, worktree: waPath, sessionIds: ['sa'] }),
      makeBenchDelivery({ repo: 'org/alpha', prNumber: 2, mergeCommitSha: B40, worktree: wa2Path, sessionIds: ['sa2'] }),
      makeBenchDelivery({ repo: 'org/beta', prNumber: 1, mergeCommitSha: D40, worktree: wbPath, sessionIds: ['sb'] })
    ]
  })
  const rWt = spawnSync(process.execPath, [
    script, '--worktree', waPath, '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--no-gh', '--no-ledger', '--html', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rWt.status, 0, rWt.stderr)
  const jWt = JSON.parse(rWt.stdout)
  assert.equal(jWt.totalMerged, 1)
  assert.deepEqual(jWt.deliveries.map(d => d.key), ['org/alpha#1'])
  assert.equal(jWt.windowResources.tokens.addedTokens, 1)
  assert.equal(jWt.initialSelection.scopeKind, 'worktree')
  assert.deepEqual(jWt.initialSelection.selectedIds, [`org/alpha::${waPath}`])
  const html = readFileSync(jWt.paths.html, 'utf8')
  const embedded = JSON.parse(html.match(/<script type="application\/json" id="retro-data">([\s\S]*?)<\/script>/)[1])
  assert.equal(embedded.factSet.deliveries.length, 1)
  assert.equal(embedded.factSet.requests.length, 1)
  assert.equal(embedded.factSet.initialSelection.scopeKind, 'worktree')
  assert.deepEqual(embedded.factSet.initialSelection.selectedIds, [`org/alpha::${waPath}`])

  // Deleted worktree NOT registered in catalog.workspaces still isolates cleanly without basename trap
  const delParent = mkdtempSync(join(tmpdir(), 'jsk-r9r2-del-'))
  t.after(() => rmSync(delParent, { recursive: true, force: true }))
  const delWt = join(delParent, 'deleted-wt-99')
  const bDel = makeReviewerBench(t, {
    extraProjects: [{ id: 'p2', name: 'beta', repo: 'org/beta', path: dirBeta }],
    sessions: [
      { sessionId: 'sd', repo: 'org/alpha', cwd: delWt, endedAt: '2026-12-31T21:00:00Z' },
      { sessionId: 'sb', repo: 'org/beta', cwd: wbPath, endedAt: '2026-12-31T21:00:00Z' }
    ],
    requests: [
      { requestId: 'rd', sessionId: 'sd', cwd: delWt, timestampMs: Date.parse('2026-12-31T20:00:00Z'), inputTokens: 7, outputTokens: 0 },
      { requestId: 'rb', sessionId: 'sb', cwd: wbPath, timestampMs: Date.parse('2026-12-31T20:00:00Z'), inputTokens: 1000, outputTokens: 0 }
    ],
    deliveries: [
      makeBenchDelivery({ repo: 'org/alpha', prNumber: 5, worktree: delWt, sessionIds: ['sd'] }),
      makeBenchDelivery({ repo: 'org/beta', prNumber: 1, worktree: wbPath, sessionIds: ['sb'] })
    ]
  })
  const rDel = spawnSync(process.execPath, [
    script, '--worktree', delWt, '--bundle', bDel.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bDel.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rDel.status, 0, rDel.stderr)
  const jDel = JSON.parse(rDel.stdout)
  assert.equal(jDel.totalMerged, 1)
  assert.equal(jDel.windowResources.tokens.addedTokens, 7)
  assert.equal(jDel.initialSelection.scopeKind, 'worktree')
  assert.equal(jDel.initialSelection.selectedIds.length, 1)

  // --projects all retains all deliveries and unbound sessions
  const rAll = spawnSync(process.execPath, [
    script, '--projects', 'all', '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rAll.status, 0, rAll.stderr)
  const jAll = JSON.parse(rAll.stdout)
  assert.equal(jAll.totalMerged, 3)
  assert.equal(jAll.windowResources.tokens.addedTokens, 1101)
  assert.equal(jAll.attributionSummary.unboundSessions, 4)
})

test('R11-r2: duplicate eventId pairs (source, hash) order-independently and empty explicit scope yields knownSessionCount=0', t => {
  const lockEv = { eventId: 'b1', ts: '2026-12-31T21:00:00Z', kind: 'bind', sessionId: 's1', skillHash: 'abcd', skillVersionSource: 'repo_lock' }
  const runtimeEv = { eventId: 'b1', ts: '2026-12-31T21:00:00Z', kind: 'bind', sessionId: 's1', skillHash: 'ef01', skillVersionSource: 'runtime_loaded' }
  for (const [label, events] of [['lock_first', [lockEv, runtimeEv]], ['runtime_first', [runtimeEv, lockEv]]]) {
    const b = makeReviewerBench(t, {
      sessions: [{ sessionId: 's1', endedAt: '2026-12-31T21:00:00Z' }],
      events
    })
    const res = spawnSync(process.execPath, [
      script, '--project', 'alpha', '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
      '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    assert.equal(res.status, 0, `${label}: ${res.stderr}`)
    const j = JSON.parse(res.stdout)
    assert.equal(j.versionEvidence.knownSessionCount, 1, label)
    assert.equal(j.versionEvidence.unknownSessionCount, 0, label)
    assert.deepEqual(Object.keys(j.versionEvidence.sessionLoadedHashes), ['ef01'], label)
    assert.equal(j.versionEvidence.repoTimeLock.primaryHash, 'abcd', label)
  }

  const bEmpty = makeReviewerBench(t, {
    sessions: [{ sessionId: 'sa', endedAt: '2026-12-31T21:00:00Z' }],
    extraOpts: { versionEvidence: { sessionLoadedHashes: { sa: 'ef01' } } }
  })
  const rEmpty = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--scope-kind', 'session', '--select', 'nope',
    '--bundle', bEmpty.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', bEmpty.dir, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rEmpty.status, 0, rEmpty.stderr)
  const jEmpty = JSON.parse(rEmpty.stdout)
  assert.equal(jEmpty.versionEvidence.knownSessionCount, 0)
  assert.deepEqual(jEmpty.versionEvidence.sessionLoadedHashes, {})
})

test('R12-r2: validates inner work-data containers and rejects metadata-only bundles', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-r12r2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mk = (name, obj) => {
    const p = join(dir, name)
    writeFileSync(p, JSON.stringify(obj))
    return p
  }
  const badSessions = mk('bad-sessions.json', { sessions: { items: 42 } })
  const badSessionsWithReq = mk('bad-sessions-ok-req.json', { sessions: { items: 42 }, requests: [] })
  const badRuns = mk('bad-runs.json', { runs: { runs: 'oops' } })
  const badRetroVal = mk('bad-retros.json', { runRetros: { r1: 123 } })
  const metaOnly = mk('meta-only.json', { versionEvidence: {} })
  const metaDir = join(dir, 'meta-dir')
  mkdirSync(metaDir)
  writeFileSync(join(metaDir, 'catalog.json'), '{}')
  writeFileSync(join(metaDir, 'requests.json'), '{corrupt')

  for (const target of [badSessions, badRuns, badRetroVal, metaOnly, metaDir]) {
    const res = spawnSync(process.execPath, [
      script, '--project', 'demo', '--bundle', target, '--no-gh', '--no-ledger', '--json'
    ], { encoding: 'utf8' })
    assert.equal(res.status, 1, `expected exit 1 for ${target}, got ${res.status}`)
    assert.match(res.stderr, /all_required_sources_failed/)
  }

  const partRes = spawnSync(process.execPath, [
    script, '--project', 'demo', '--bundle', badSessionsWithReq, '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(partRes.status, 0, partRes.stderr)
  const jPart = JSON.parse(partRes.stdout)
  assert.ok(jPart.coverage.sourceErrors.includes('bundle_invalid_shape:sessions.items'))
  assert.ok(jPart.confidence.blindSpots.some(bs => bs.startsWith('source_errors:')))
})

test('R15: --no-ledger tolerates corrupt ledger.jsonl with blind spot while write mode aborts untouched', t => {
  const b = makeReviewerBench(t, { deliveries: [makeBenchDelivery()] })
  const ledgerDir = join(b.dir, 'ledger-corrupt')
  mkdirSync(ledgerDir)
  const ledgerPath = join(ledgerDir, 'ledger.jsonl')
  const raw = '{bad\n'
  writeFileSync(ledgerPath, raw)

  const roRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--ledger-dir', ledgerDir,
    '--no-gh', '--no-ledger', '--json'
  ], { encoding: 'utf8' })
  assert.equal(roRes.status, 0, roRes.stderr)
  const jRo = JSON.parse(roRes.stdout)
  assert.ok(jRo.confidence.blindSpots.includes('corrupt_ledger_skipped_readonly'))
  assert.equal(readFileSync(ledgerPath, 'utf8'), raw)

  const rwRes = spawnSync(process.execPath, [
    script, '--project', 'alpha', '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
    '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--ledger-dir', ledgerDir,
    '--no-gh', '--json'
  ], { encoding: 'utf8' })
  assert.equal(rwRes.status, 1)
  assert.equal(readFileSync(ledgerPath, 'utf8'), raw)
})

test('R9-r3: canonical worktree mapping covers subdir cwd, detached delivery bindings, path-only P0 majorEvents/events, run-only events, and sessionless requests', t => {
  const dirBeta = mkdtempSync(join(tmpdir(), 'jsk-r9r3-beta-'))
  t.after(() => rmSync(dirBeta, { recursive: true, force: true }))
  const waPath = join(dirBeta, 'wt-alpha')
  const wbPath = join(dirBeta, 'wt-beta')
  const waSrc = join(waPath, 'src')
  const wbSrc = join(wbPath, 'src')

  const runCase = ({ label, sessions, requests, deliveries = [], events = [], majorEvents = [], runs = [], runRetros = {}, extraArgs }) => {
    const b = makeReviewerBench(t, {
      extraProjects: [{ id: 'p2', name: 'beta', repo: 'org/beta', path: dirBeta }],
      extraOpts: {
        workspaces: [
          { id: 'wa', projectId: 'p1', path: waPath },
          { id: 'wb', projectId: 'p2', path: wbPath }
        ],
        ...(majorEvents.length ? { majorEvents } : {})
      },
      sessions,
      requests,
      deliveries,
      events,
      runs,
      runRetros
    })
    const res = spawnSync(process.execPath, [
      script, ...extraArgs, '--bundle', b.bundleFile, '--snapshot-at', REVIEWER_SNAP,
      '--since-hours', '24', '--until-hours', '0', '--out', b.dir, '--no-gh', '--no-ledger', '--html', '--json'
    ], { encoding: 'utf8' })
    const j = JSON.parse(res.stdout)
    assert.ok(j && typeof j === 'object', `${label}: ${res.stderr}`)
    return { status: res.status, json: j, html: readFileSync(j.paths.html, 'utf8') }
  }

  const baseSessions = (cwdA = waPath) => [
    { sessionId: 'sa', repo: 'org/alpha', cwd: cwdA, endedAt: '2026-12-31T21:00:00Z' },
    { sessionId: 'sb', repo: 'org/beta', cwd: wbPath, endedAt: '2026-12-31T21:00:00Z' }
  ]
  const baseRequests = (cwdA = waPath) => [
    { requestId: 'ra', sessionId: 'sa', repo: 'org/alpha', cwd: cwdA, timestampMs: 1798750800000, inputTokens: 1, outputTokens: 0 },
    { requestId: 'rb', sessionId: 'sb', repo: 'org/beta', cwd: wbPath, timestampMs: 1798750800000, inputTokens: 1000, outputTokens: 0 }
  ]
  const baseDeliveries = (sessionIdsA = ['sa']) => [
    makeBenchDelivery({ repo: 'org/alpha', prNumber: 1, mergeCommitSha: C40, worktree: waPath, sessionIds: sessionIdsA }),
    makeBenchDelivery({ repo: 'org/beta', prNumber: 1, mergeCommitSha: D40, worktree: wbPath, sessionIds: ['sb'] })
  ]

  // 1. Original dual-project dual-tree with deliveries
  const c1Wt = runCase({ label: 'dual-wt', sessions: baseSessions(), requests: baseRequests(), deliveries: baseDeliveries(), extraArgs: ['--worktree', waPath] })
  assert.equal(c1Wt.status, 0)
  assert.equal(c1Wt.json.totalMerged, 1)
  assert.equal(c1Wt.json.windowResources.tokens.addedTokens, 1)
  assert.deepEqual(c1Wt.json.initialSelection.selectedIds, [`org/alpha::${waPath}`])

  const c1All = runCase({ label: 'dual-all', sessions: baseSessions(), requests: baseRequests(), deliveries: baseDeliveries(), extraArgs: ['--projects', 'all'] })
  assert.equal(c1All.status, 0)
  assert.equal(c1All.json.totalMerged, 2)
  assert.equal(c1All.json.windowResources.tokens.addedTokens, 1001)

  // 2. No-delivery root control
  const c2 = runCase({ label: 'nodeliv-root', sessions: baseSessions(waPath), requests: baseRequests(waPath), extraArgs: ['--worktree', waPath] })
  assert.equal(c2.status, 0)
  assert.equal(c2.json.windowResources.tokens.addedTokens, 1)
  assert.equal(c2.json.windowResources.tokens.sessionCount, 1)
  assert.deepEqual(c2.json.initialSelection.selectedIds, [`org/alpha::${waPath}`])

  // 3. No-delivery subdir counterexample (cwd = wa/src)
  const c3 = runCase({ label: 'nodeliv-subdir', sessions: baseSessions(waSrc), requests: baseRequests(waSrc), extraArgs: ['--worktree', waPath] })
  assert.equal(c3.status, 0)
  assert.equal(c3.json.windowResources.tokens.addedTokens, 1)
  assert.equal(c3.json.windowResources.tokens.sessionCount, 1)
  assert.deepEqual(c3.json.scopeCatalog.worktrees.map(w => w.id), [`org/alpha::${waPath}`])
  assert.deepEqual(c3.json.initialSelection.selectedIds, [`org/alpha::${waPath}`])

  // 4. Delivery present with direct sessionId binding removed + cwd = wa/src
  const c4 = runCase({ label: 'detached-subdir', sessions: baseSessions(waSrc), requests: baseRequests(waSrc), deliveries: baseDeliveries([]), extraArgs: ['--worktree', waPath] })
  assert.equal(c4.status, 0)
  assert.equal(c4.json.totalMerged, 1)
  assert.equal(c4.json.windowResources.tokens.addedTokens, 1)
  assert.equal(c4.json.windowResources.tokens.sessionCount, 1)
  assert.deepEqual(c4.json.scopeCatalog.worktrees.map(w => w.id), [`org/alpha::${waPath}`])

  // 5. Path-only P0 majorEvent on wa (no sessionId/runId/PR)
  const p0Wa = { eventId: 'e', kind: 'wrong_env', severity: 'P0', ts: '2026-12-31T21:00:00Z', worktree: waPath }
  const c5 = runCase({ label: 'p0-path-wa', sessions: baseSessions(), requests: baseRequests(), majorEvents: [p0Wa], extraArgs: ['--worktree', waPath] })
  assert.equal(c5.status, 2)
  assert.equal(c5.json.alert.triggered, true)
  assert.equal(c5.json.majorEvents.length, 1)
  assert.equal(c5.json.majorEvents[0].worktree, waPath)
  assert.equal(c5.json.majorEvents[0].worktreeKey, `org/alpha::${waPath}`)

  const c5Sess = runCase({ label: 'p0-sess-wa', sessions: baseSessions(), requests: baseRequests(), majorEvents: [{ ...p0Wa, sessionId: 'sa' }], extraArgs: ['--worktree', waPath] })
  assert.equal(c5Sess.status, 2)
  assert.equal(c5Sess.json.alert.triggered, true)

  const p0Wb = { eventId: 'e', kind: 'wrong_env', severity: 'P0', ts: '2026-12-31T21:00:00Z', worktree: wbPath }
  const c5Other = runCase({ label: 'p0-path-wb-under-wa', sessions: baseSessions(), requests: baseRequests(), majorEvents: [p0Wb], extraArgs: ['--worktree', waPath] })
  assert.equal(c5Other.status, 0)
  assert.equal(c5Other.json.alert.triggered, false)
  assert.equal(c5Other.json.majorEvents.length, 0)

  const c5All = runCase({ label: 'p0-path-wb-all', sessions: baseSessions(), requests: baseRequests(), majorEvents: [p0Wb], extraArgs: ['--projects', 'all'] })
  assert.equal(c5All.status, 2)
  assert.equal(c5All.json.alert.triggered, true)

  // 6. Subdir path-only P0 majorEvent on wa/src
  const p0WaSub = { eventId: 'e', kind: 'wrong_env', severity: 'P0', ts: '2026-12-31T21:00:00Z', worktree: waSrc }
  const c6 = runCase({ label: 'p0-path-wa-sub', sessions: baseSessions(), requests: baseRequests(), majorEvents: [p0WaSub], extraArgs: ['--worktree', waPath] })
  assert.equal(c6.status, 2)
  assert.equal(c6.json.alert.triggered, true)
  assert.equal(c6.json.majorEvents[0].worktree, waPath)
  assert.equal(c6.json.majorEvents[0].worktreeKey, `org/alpha::${waPath}`)

  // Sibling sweep: path-only agentKitEvent (P0 + repo_lock) + sessionless path-only request + explicit --scope-kind worktree --select
  const cSib = runCase({
    label: 'siblings',
    sessions: [],
    requests: [
      { requestId: 'r_wa', sessionId: null, repo: 'org/alpha', cwd: waSrc, timestampMs: 1798750800000, inputTokens: 9, outputTokens: 0 },
      { requestId: 'r_wb', sessionId: null, repo: 'org/beta', cwd: wbSrc, timestampMs: 1798750800000, inputTokens: 900, outputTokens: 0 }
    ],
    events: [
      { eventId: 'ev_p0_path', ts: '2026-12-31T21:00:00Z', kind: 'wrong_env', severity: 'P0', worktree: waSrc },
      { eventId: 'ev_lock_path', ts: '2026-12-31T20:30:00Z', kind: 'bind', skillHash: 'abcd', skillVersionSource: 'repo_lock', worktree: waSrc }
    ],
    extraArgs: ['--worktree', waPath]
  })
  assert.equal(cSib.status, 2)
  assert.equal(cSib.json.windowResources.tokens.addedTokens, 9)
  assert.equal(cSib.json.agentKitEvents.length, 2)
  assert.equal(cSib.json.versionEvidence.repoTimeLock.primaryHash, 'abcd')

  // Sibling sweep: run-only P0 majorEvent on a worktree-scoped run
  const cRun = runCase({
    label: 'run-only-p0',
    sessions: baseSessions(waSrc),
    requests: baseRequests(waSrc),
    runs: [{ runId: 'run_a', source: 'orca', repo: 'org/alpha', workspacePaths: [waPath], startedAt: '2026-12-31T19:00:00Z', endedAt: '2026-12-31T22:00:00Z' }],
    runRetros: {
      run_a: { subject: { id: 'run_a', repo: 'org/alpha', workspacePaths: [waPath], startedAt: '2026-12-31T19:00:00Z', endedAt: '2026-12-31T22:00:00Z' }, facts: {}, breakdowns: {}, eventGraphSummary: {} }
    },
    majorEvents: [{ eventId: 'e_run', kind: 'wrong_env', severity: 'P0', ts: '2026-12-31T21:00:00Z', runId: 'run_a' }],
    extraArgs: ['--worktree', waPath]
  })
  assert.equal(cRun.status, 2)
  assert.equal(cRun.json.alert.triggered, true)
  assert.equal(cRun.json.majorEvents.length, 1)

  // Sibling sweep: explicit --scope-kind worktree --select <wa> (without --worktree)
  const cExp = runCase({
    label: 'explicit-wt-select',
    sessions: baseSessions(waSrc),
    requests: baseRequests(waSrc),
    majorEvents: [p0WaSub],
    extraArgs: ['--projects', 'all', '--scope-kind', 'worktree', '--select', waPath]
  })
  assert.equal(cExp.status, 2)
  assert.equal(cExp.json.windowResources.tokens.addedTokens, 1)
  assert.equal(cExp.json.majorEvents.length, 1)
})
