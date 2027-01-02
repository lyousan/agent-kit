import test from 'node:test'
import assert from 'node:assert/strict'
import {
  aggregateEvaluation,
  classifyUnit,
  computeConfidence,
  computeProxyHours,
  computeProxySensitivity,
  computeWaitConcurrency,
  DEFAULT_PROXY_GAP_MS,
  FORMULA_VERSION,
  LEGACY_FORMULA_VERSION,
  PHASE_PRIORITY,
  PROXY_SENSITIVITY_GAPS_MS,
  renderMarkdownReport,
  renderV2MarkdownReport,
  scoreDeliveries,
  scoreUnit,
  splitTimelinePhases,
  V2_DIMENSIONS,
  V2_METRICS
} from '../skills/jsk-retro/scripts/score-engine.mjs'

function makeHealthyRun(overrides = {}) {
  return {
    id: 'run_healthy_1',
    label: 'Healthy Wave Run',
    kind: 'run',
    source: 'orca',
    metrics: {
      totalTokens: 200_000,
      estimatedCostUsd: 1.2,
      wallMs: 300_000,
      llmMs: 180_000,
      toolMs: 100_000,
      waitMs: 20_000,
      waitBreakdown: { humanGateMs: 0, workerWaitMs: 20_000 },
      sessionCount: 3,
      requestCount: 40,
      taskCount: 3,
      dispatchCount: 3,
      subagentCount: 0,
      followUpCount: 0,
      retryCount: 0,
      reworkTotal: 0,
      maxChainDepth: 1,
      toolErrorCount: 0,
      consecutiveToolErrorMax: 0,
      errorSessionCount: 0,
      abortedCount: 0,
      compactionCount: 0,
      peakContextPct: 35,
      peakContextUsed: 120_000,
      cacheHitRate: 0.88,
      maxToolOutputSharePct: 30,
      maxInitialOverheadPct: 15,
      failedPreflightCount: 0,
      parallelismRatio: 2.1,
      bottleneckCount: 3,
      topBottleneckSharePct: 45,
      nodeCount: 3,
      topNodeSharePct: 40
    },
    linkCounts: { exact: 3, inferred: 0, unlinked: 0 },
    coordinatorLink: { status: 'bound_exact' },
    eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
    findings: [],
    codeOutput: {
      attribution: 'worktree_window',
      filesChanged: 6,
      insertions: 180,
      deletions: 40,
      costPer100LinesUsd: 0.55,
      changeBreakdown: [
        { key: 'source', lines: 140 },
        { key: 'test', lines: 80 }
      ]
    },
    jsk: {
      hasBinding: true,
      eventCount: 2,
      guardDeniedCount: 0,
      handoffOkCount: 1,
      handoffFailedCount: 0,
      skillDriftCount: 0,
      coordinatorCompactionCount: 0,
      checkpointConflicts: 0,
      mergeGateDriftCount: 0,
      mergeGateBlockedCount: 0,
      skillsLockDrift: false,
      metaTaggedRatio: 1
    },
    ...overrides
  }
}

test('classifyUnit separates run, engineering session, and trivial Q&A', () => {
  assert.deepEqual(classifyUnit({ kind: 'run', metrics: { dispatchCount: 2 } }), { cohort: 'run', isTrivial: false })
  assert.deepEqual(
    classifyUnit({ kind: 'session', metrics: { turnCount: 1, requestCount: 2, totalTokens: 5000, toolMs: 0 } }),
    { cohort: 'session', isTrivial: true }
  )
  assert.deepEqual(
    classifyUnit({ kind: 'session', metrics: { turnCount: 5, requestCount: 12, totalTokens: 120_000, toolMs: 4000 } }),
    { cohort: 'session', isTrivial: false }
  )
})

test('scoreUnit gives healthy run high score with positive endorsements and no legacy auto-endorsements', () => {
  const s = scoreUnit(makeHealthyRun())
  assert.equal(s.formulaVersion, LEGACY_FORMULA_VERSION)
  assert.equal(s.isLegacy, true)
  assert.equal(s.score, 100)
  assert.equal(s.cohort, 'run')
  assert.equal(s.deductions.length, 0)
  assert.equal(s.anomalies.length, 0)
  const codes = s.positiveEndorsements.map(e => e.code)
  assert.ok(codes.includes('clean_handoff'))
  assert.ok(codes.includes('high_cache_efficiency'))
  assert.ok(codes.includes('strong_parallelism'))
  assert.ok(!codes.includes('zero_rework_run'))
})

test('scoreUnit excludes humanGateMs from internal wait penalties', () => {
  const unit = makeHealthyRun({
    metrics: {
      ...makeHealthyRun().metrics,
      wallMs: 1_000_000,
      waitMs: 800_000,
      waitBreakdown: { humanGateMs: 780_000, workerWaitMs: 20_000 }
    }
  })
  const s = scoreUnit(unit)
  assert.equal(s.dimensions.efficiency, 100)
  assert.equal(s.rawMetrics.humanWaitMs, 780_000)
  assert.equal(s.rawMetrics.internalWaitMs, 20_000)
})

test('scoreUnit does not penalize ROI when worktree was deleted (codeOutput unavailable)', () => {
  const unit = makeHealthyRun({
    metrics: { ...makeHealthyRun().metrics, totalTokens: 400_000 },
    codeOutput: { attribution: 'unavailable', filesChanged: 0, insertions: 0, deletions: 0 }
  })
  const s = scoreUnit(unit)
  assert.equal(s.dimensions.roi, 100)
  assert.ok(!s.anomalies.some(a => a.code === 'high_spend_low_yield'))
  assert.ok(s.blindSpots.includes('code_output_unavailable:run_healthy_1'))
})

test('scoreUnit does not endorse guard_denied as guard_saved while penalizing guard miss & drift heavily', () => {
  const guarded = scoreUnit(makeHealthyRun({
    jsk: { ...makeHealthyRun().jsk, guardDeniedCount: 2, mergeGateDriftCount: 1 }
  }))
  assert.ok(!guarded.positiveEndorsements.some(e => e.code === 'guard_saved'))
  assert.ok(guarded.positiveEndorsements.some(e => e.code === 'merge_gate_drift_caught'))
  assert.ok(guarded.dimensions.flow >= 94)

  const missed = scoreUnit(makeHealthyRun({
    jsk: {
      ...makeHealthyRun().jsk,
      handoffOkCount: 0,
      coordinatorCompactionCount: 1,
      skillDriftCount: 1,
      metaTaggedRatio: 0.2
    }
  }))
  assert.ok(missed.dimensions.flow < 70)
  const anomalyCodes = missed.anomalies.map(a => a.code)
  assert.ok(anomalyCodes.includes('coordinator_guard_miss_or_compaction'))
  assert.ok(anomalyCodes.includes('skill_drift_detected'))
  assert.ok(anomalyCodes.includes('meta_attribution_gap'))
})

test('scoreUnit caps severe multi-failure deductions without collapsing below 0', () => {
  const awful = makeHealthyRun({
    id: 'run_awful',
    metrics: {
      ...makeHealthyRun().metrics,
      followUpCount: 10,
      retryCount: 10,
      reworkTotal: 20,
      maxChainDepth: 6,
      toolErrorCount: 40,
      consecutiveToolErrorMax: 12,
      errorSessionCount: 3,
      abortedCount: 5,
      compactionCount: 8,
      peakContextPct: 99,
      cacheHitRate: 0.05,
      maxToolOutputSharePct: 90,
      maxInitialOverheadPct: 55,
      wallMs: 900_000,
      waitMs: 800_000,
      waitBreakdown: { humanGateMs: 0, workerWaitMs: 800_000 },
      failedPreflightCount: 5,
      llmMs: 10_000,
      toolMs: 90_000,
      parallelismRatio: 0.8
    },
    eventGraphSummary: { loopCount: 5 },
    findings: [{ id: 'context_health.cache_cliff' }, { id: 'rework_errors.ping_pong_loop' }],
    codeOutput: { attribution: 'worktree_window', filesChanged: 0, insertions: 0, deletions: 0 }
  })
  const s = scoreUnit(awful)
  assert.ok(s.score >= 0 && s.score < 45)
  for (const v of Object.values(s.dimensions)) assert.ok(v >= 0 && v <= 100)
})

test('standalone session without jsk activity marks flow N/A and renormalizes weights', () => {
  const s = scoreUnit({
    id: 'session:abc',
    label: 'Solo refactor',
    kind: 'session',
    source: 'session',
    metrics: {
      totalTokens: 120_000,
      wallMs: 100_000,
      llmMs: 70_000,
      toolMs: 30_000,
      waitMs: 0,
      turnCount: 6,
      requestCount: 15,
      sessionCount: 1,
      cacheHitRate: 0.85,
      peakContextPct: 30
    },
    jsk: { hasBinding: false, eventCount: 0 }
  })
  assert.equal(s.dimensions.flow, null)
  assert.equal(s.score, 100)
})

test('computeConfidence tracks blind spots independently of health score', () => {
  const high = computeConfidence({
    orcaSourceStatus: 'available',
    exactLinkRatio: 0.95,
    costCoveragePct: 100,
    hasJskEvents: true,
    codeOutputAvailableRatio: 1,
    eventGraphCoverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false },
    ghAvailable: true,
    runsTruncated: false
  })
  assert.equal(high.level, 'High')
  assert.equal(high.score, 100)

  const low = computeConfidence({
    orcaSourceStatus: 'unavailable',
    exactLinkRatio: 0.2,
    costCoveragePct: 30,
    hasJskEvents: false,
    codeOutputAvailableRatio: 0.2,
    eventGraphCoverage: { inboxAvailable: false, hasLegacyV6Files: true, truncated: true },
    ghAvailable: false,
    runsTruncated: true
  })
  assert.equal(low.level, 'Low')
  assert.ok(low.blindSpots.length >= 6)
})

test('aggregateEvaluation triggers exit 2 on baseline drop, crash unit, P0, or recurrence', () => {
  const healthy = aggregateEvaluation({
    target: { project: 'demo', range: '7d' },
    units: [
      makeHealthyRun(),
      { id: 'session:trivial', kind: 'session', source: 'session', metrics: { turnCount: 1, requestCount: 1, totalTokens: 2000 } }
    ],
    priorLedgerEntries: [
      { formulaVersion: LEGACY_FORMULA_VERSION, primaryScore: 98, skillsLockHash: 'abc', anomalyCodes: [] },
      { formulaVersion: FORMULA_VERSION, primaryScore: 50, skillsLockHash: 'abc', anomalyCodes: ['tool_io_flood'] }
    ],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true },
    skillsLock: { primaryHash: 'abc123456789' }
  })
  assert.equal(healthy.formulaVersion, LEGACY_FORMULA_VERSION)
  assert.equal(healthy.isLegacy, true)
  assert.equal(healthy.alert.legacyCompatibilityOnly, true)
  assert.equal(healthy.trend.priorEntryCount, 1)
  assert.equal(healthy.alert.triggered, false)
  assert.equal(healthy.alert.exitCode, 0)
  assert.equal(healthy.excludedTrivialCount, 1)

  const recurring = aggregateEvaluation({
    target: { project: 'demo', range: '7d' },
    units: [makeHealthyRun({
      metrics: { ...makeHealthyRun().metrics, maxToolOutputSharePct: 70 }
    })],
    priorLedgerEntries: [{ formulaVersion: LEGACY_FORMULA_VERSION, primaryScore: 95, skillsLockHash: 'abc', anomalyCodes: ['tool_io_flood'] }],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true },
    skillsLock: { primaryHash: 'abc123456789' }
  })
  assert.equal(recurring.alert.triggered, true)
  assert.equal(recurring.alert.exitCode, 2)
  assert.ok(recurring.alert.reasons.some(r => r.startsWith('recurring_anomalies:tool_io_flood(2x)')))

  const md = renderMarkdownReport(recurring)
  assert.match(md, /# \/jsk-retro Flow 健康度复盘/)
  assert.match(md, /Legacy v1/)
  assert.match(md, /ALERT \(exit 2\)/)
  assert.match(md, /跨期复发 2x/)
})

test('aggregateEvaluation updates anomaly detail when a later unit escalates severity to P0', () => {
  const p1Unit = makeHealthyRun({
    id: 'run_p1',
    metrics: { ...makeHealthyRun().metrics, followUpCount: 3, reworkTotal: 3, maxChainDepth: 3, dispatchCount: 10 }
  })
  const p0Unit = makeHealthyRun({
    id: 'run_p0',
    metrics: { ...makeHealthyRun().metrics, followUpCount: 7, reworkTotal: 7, maxChainDepth: 4, dispatchCount: 10 }
  })
  const ev = aggregateEvaluation({
    target: { project: 'demo', range: '24h..0h' },
    units: [p1Unit, p0Unit],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  const anom = ev.anomalies.find(a => a.code === 'rework_chain_elevated')
  assert.equal(anom.severity, 'P0')
  assert.match(anom.detail, /followUp=7.*maxChainDepth=4/)
})

test('R1: same-unit same-code anomaly preserves highest severity (P0 > P2) and exits 2', () => {
  const unit = makeHealthyRun({
    id: 'run_wait_and_preflight',
    metrics: {
      ...makeHealthyRun().metrics,
      wallMs: 500_000,
      waitMs: 200_000,
      waitBreakdown: { humanGateMs: 0, workerWaitMs: 200_000 }, // 40% internal wait -> P2 first
      failedPreflightCount: 2 // P0 second on same code preflight_or_internal_wait_block
    }
  })
  const scored = scoreUnit(unit)
  const anom = scored.anomalies.find(a => a.code === 'preflight_or_internal_wait_block')
  assert.ok(anom)
  assert.equal(anom.severity, 'P0')
  assert.match(anom.detail, /failed_preflight/)

  const ev = aggregateEvaluation({
    target: { scope: 'run', project: 'demo', runId: 'run_wait_and_preflight' },
    units: [unit],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  assert.equal(ev.alert.triggered, true)
  assert.equal(ev.alert.exitCode, 2)
  assert.ok(ev.alert.reasons.some(r => r.includes('p0_anomalies:preflight_or_internal_wait_block')))
})

test('R9: recurrence excludes same-run replays, overlapping windows, and mismatched scopes', () => {
  const p2Unit = makeHealthyRun({
    id: 'run_same',
    metrics: { ...makeHealthyRun().metrics, maxToolOutputSharePct: 70 } // P2 tool_io_flood only
  })

  // 1. Re-evaluating the exact same --run does NOT trigger recurrence
  const sameRunReplay = aggregateEvaluation({
    target: { scope: 'run', project: 'demo', runId: 'run_same' },
    units: [p2Unit],
    priorLedgerEntries: [
      {
        formulaVersion: LEGACY_FORMULA_VERSION,
        target: { scope: 'run', project: 'demo', runId: 'run_same' },
        primaryScore: 98,
        anomalyCodes: ['tool_io_flood']
      },
      {
        formulaVersion: LEGACY_FORMULA_VERSION,
        target: { scope: 'project', project: 'demo', range: '7d' },
        primaryScore: 95,
        anomalyCodes: ['tool_io_flood']
      }
    ],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  assert.equal(sameRunReplay.alert.exitCode, 0)
  assert.equal(sameRunReplay.trend.priorEntryCount, 0)
  assert.equal(sameRunReplay.anomalies.find(a => a.code === 'tool_io_flood').recurrence, 1)

  // 2. Evaluating a DIFFERENT --run in the same project DOES count prior run as recurrence
  const diffRun = aggregateEvaluation({
    target: { scope: 'run', project: 'demo', runId: 'run_new' },
    units: [makeHealthyRun({ id: 'run_new', metrics: { ...makeHealthyRun().metrics, maxToolOutputSharePct: 70 } })],
    priorLedgerEntries: [
      {
        formulaVersion: LEGACY_FORMULA_VERSION,
        target: { scope: 'run', project: 'demo', runId: 'run_prev' },
        primaryScore: 98,
        anomalyCodes: ['tool_io_flood']
      }
    ],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  assert.equal(diffRun.alert.exitCode, 2)
  assert.equal(diffRun.anomalies.find(a => a.code === 'tool_io_flood').recurrence, 2)

  // 3. Project window replay (same or overlapping windowStart/windowEnd) excluded; disjoint window included
  const wStart = '2026-04-02T00:00:00.000Z'
  const wEnd = '2026-04-03T00:00:00.000Z'
  const projReplay = aggregateEvaluation({
    target: { scope: 'project', project: 'demo', windowStart: wStart, windowEnd: wEnd },
    units: [p2Unit],
    priorLedgerEntries: [
      {
        formulaVersion: LEGACY_FORMULA_VERSION,
        target: { scope: 'project', project: 'demo', windowStart: wStart, windowEnd: wEnd },
        windowStart: wStart,
        windowEnd: wEnd,
        primaryScore: 98,
        anomalyCodes: ['tool_io_flood']
      }
    ],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  assert.equal(projReplay.alert.exitCode, 0)
  assert.equal(projReplay.trend.priorEntryCount, 0)

  const projDisjoint = aggregateEvaluation({
    target: { scope: 'project', project: 'demo', windowStart: wStart, windowEnd: wEnd },
    units: [p2Unit],
    priorLedgerEntries: [
      {
        formulaVersion: LEGACY_FORMULA_VERSION,
        target: { scope: 'project', project: 'demo', windowStart: '2026-04-01T00:00:00.000Z', windowEnd: wStart },
        windowStart: '2026-04-01T00:00:00.000Z',
        windowEnd: wStart,
        primaryScore: 98,
        anomalyCodes: ['tool_io_flood']
      }
    ],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  assert.equal(projDisjoint.alert.exitCode, 2)
  assert.equal(projDisjoint.anomalies.find(a => a.code === 'tool_io_flood').recurrence, 2)
})

test('R9 Round 2: clusters >=80% overlapping prior ledger entries keeping latest so replays never skew rolling baseline', () => {
  const mkEntry = (startIso, endIso, score, tsIso) => ({
    ts: tsIso,
    formulaVersion: LEGACY_FORMULA_VERSION,
    target: { scope: 'project', project: 'demo', windowStart: startIso, windowEnd: endIso },
    windowStart: startIso,
    windowEnd: endIso,
    primaryScore: score,
    anomalyCodes: []
  })
  // Day 1: 80; Day 2: re-run 4 times 1 minute apart (92, 95, 98, 100 -> latest 100)
  const prior = [
    mkEntry('2026-04-01T00:00:00.000Z', '2026-04-02T00:00:00.000Z', 80, '2026-04-02T00:00:00.000Z'),
    mkEntry('2026-04-02T00:00:00.000Z', '2026-04-03T00:00:00.000Z', 92, '2026-04-03T00:00:00.000Z'),
    mkEntry('2026-04-02T00:01:00.000Z', '2026-04-03T00:01:00.000Z', 95, '2026-04-03T00:01:00.000Z'),
    mkEntry('2026-04-02T00:02:00.000Z', '2026-04-03T00:02:00.000Z', 98, '2026-04-03T00:02:00.000Z'),
    mkEntry('2026-04-02T00:03:00.000Z', '2026-04-03T00:03:00.000Z', 100, '2026-04-03T00:03:00.000Z')
  ]
  // Current Day 3 unit scoring exactly 87 (unclustered baseline 96 -> delta -9 -> false exit 2; clustered baseline 90 -> delta -3 -> exit 0)
  const curUnit = makeHealthyRun({
    id: 'run_day3',
    metrics: {
      ...makeHealthyRun().metrics,
      compactionCount: 1,
      peakContextPct: 95,
      toolMs: 270_000,
      llmMs: 30_000,
      wallMs: 300_000,
      waitMs: 0,
      waitBreakdown: { humanGateMs: 0, workerWaitMs: 0 },
      topBottleneckSharePct: 70,
      topNodeSharePct: 75
    },
    codeOutput: {
      ...makeHealthyRun().codeOutput,
      costPer100LinesUsd: 12
    }
  })
  const ev = aggregateEvaluation({
    target: {
      scope: 'project',
      project: 'demo',
      windowStart: '2026-04-03T00:00:00.000Z',
      windowEnd: '2026-04-04T00:00:00.000Z'
    },
    units: [curUnit],
    priorLedgerEntries: prior,
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  assert.equal(ev.trend.priorEntryCount, 2)
  assert.equal(ev.trend.rollingBaseline, 90) // avg(80, 100) = 90, NOT 96
  assert.equal(ev.primaryScore, 87)
  assert.equal(ev.trend.deltaVsBaseline, -3)
  assert.equal(ev.alert.exitCode, 0)
  assert.ok(!ev.alert.reasons.some(r => r.startsWith('score_drop_vs_baseline')))
})

test('R9 Round 3: later 48h window removes ALL overlapping prior daily entries [80, 100] leaving [90] so next 87 exits 0', () => {
  const mkEntry = (startIso, endIso, score, tsIso) => ({
    ts: tsIso,
    formulaVersion: LEGACY_FORMULA_VERSION,
    target: { scope: 'project', project: 'demo', windowStart: startIso, windowEnd: endIso },
    windowStart: startIso,
    windowEnd: endIso,
    primaryScore: score,
    anomalyCodes: []
  })
  const prior = [
    mkEntry('2026-04-01T00:00:00.000Z', '2026-04-02T00:00:00.000Z', 80, '2026-04-02T00:00:00.000Z'),
    mkEntry('2026-04-02T00:00:00.000Z', '2026-04-03T00:00:00.000Z', 100, '2026-04-03T00:00:00.000Z'),
    // 48h window covering both prior days -> must evict BOTH 80 and 100, leaving only [90]
    mkEntry('2026-04-01T00:00:00.000Z', '2026-04-03T00:00:00.000Z', 90, '2026-04-03T00:05:00.000Z')
  ]
  const curUnit = makeHealthyRun({
    id: 'run_day3',
    metrics: {
      ...makeHealthyRun().metrics,
      compactionCount: 1,
      peakContextPct: 95,
      toolMs: 270_000,
      llmMs: 30_000,
      wallMs: 300_000,
      waitMs: 0,
      waitBreakdown: { humanGateMs: 0, workerWaitMs: 0 },
      topBottleneckSharePct: 70,
      topNodeSharePct: 75
    },
    codeOutput: {
      ...makeHealthyRun().codeOutput,
      costPer100LinesUsd: 12
    }
  })
  const ev = aggregateEvaluation({
    target: {
      scope: 'project',
      project: 'demo',
      windowStart: '2026-04-03T00:00:00.000Z',
      windowEnd: '2026-04-04T00:00:00.000Z'
    },
    units: [curUnit],
    priorLedgerEntries: prior,
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  assert.equal(ev.trend.priorEntryCount, 1)
  assert.equal(ev.trend.rollingBaseline, 90) // only [90], NOT avg(100, 90)=95
  assert.equal(ev.primaryScore, 87)
  assert.equal(ev.trend.deltaVsBaseline, -3)
  assert.equal(ev.alert.exitCode, 0)
})

test('v1.1 Gain 1: ping_pong_loop excludes internal_error_streak while keeping real cross_agent_rework, tool_error_loop, and legacy loopCount', () => {
  // 1. Mixed loops (3 internal_error_streak + 1 cross_agent_rework, mirrors demo-app run_demo_001)
  const mixed = scoreUnit(makeHealthyRun({
    id: 'run_mixed_loops',
    metrics: { ...makeHealthyRun().metrics, toolErrorCount: 4, consecutiveToolErrorMax: 3 },
    eventGraphSummary: {
      loopCount: 4,
      loops: [
        { id: 'loop_err_0', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_err_1', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_err_2', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_rw_3', kind: 'cross_agent_rework', rounds: 2 }
      ]
    },
    findings: [{ id: 'rework_errors.ping_pong_loop' }, { id: 'rework_errors.tool_error_loop' }]
  }))
  assert.equal(mixed.rawMetrics.loopCount, 1)
  assert.equal(mixed.rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(mixed.deductions.find(d => d.id === 'rework.ping_pong_loop')?.penalty, 12)
  assert.equal(mixed.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P1')
  assert.ok(mixed.deductions.some(d => d.id === 'rework.tool_error_loop'))
  assert.ok(mixed.anomalies.some(a => a.code === 'tool_error_streak'))

  // 2. Only internal_error_streak loops -> 0 ping_pong_loop deduction, tool_error_loop still independent
  const errorOnly = scoreUnit(makeHealthyRun({
    id: 'run_err_loops_only',
    metrics: { ...makeHealthyRun().metrics, toolErrorCount: 3, consecutiveToolErrorMax: 3 },
    eventGraphSummary: {
      loopCount: 2,
      loops: [
        { id: 'loop_err_0', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_err_1', kind: 'internal_error_streak', rounds: 3 }
      ]
    },
    findings: [{ id: 'rework_errors.tool_error_loop' }]
  }))
  assert.equal(errorOnly.rawMetrics.loopCount, 0)
  assert.equal(errorOnly.rawMetrics.excludedErrorLoopCount, 2)
  assert.ok(!errorOnly.deductions.some(d => d.id === 'rework.ping_pong_loop'))
  assert.ok(!errorOnly.anomalies.some(a => a.code === 'review_or_ping_pong_loop'))
  assert.ok(errorOnly.deductions.some(d => d.id === 'rework.tool_error_loop'))

  // 3. topIssues fallback (when retro DTO lacks loops array)
  const topIssuesMixed = scoreUnit(makeHealthyRun({
    eventGraphSummary: {
      loopCount: 4,
      topIssues: [
        { nodeId: 'e0', loopId: 'loop_err_0', kind: 'error', label: '3 consecutive failures' },
        { nodeId: 'e1', loopId: 'loop_err_1', kind: 'error', label: '3 consecutive failures' },
        { nodeId: 'e2', loopId: 'loop_err_2', kind: 'error', label: '3 consecutive failures' }
      ]
    },
    findings: [{ id: 'rework_errors.ping_pong_loop' }]
  }))
  assert.equal(topIssuesMixed.rawMetrics.loopCount, 1)
  assert.equal(topIssuesMixed.rawMetrics.excludedErrorLoopCount, 3)

  const topIssuesErrOnly = scoreUnit(makeHealthyRun({
    eventGraphSummary: {
      loopCount: 1,
      topIssues: [{ nodeId: 'e0', loopId: 'loop_err_0', kind: 'error', label: '3 consecutive failures' }]
    },
    findings: []
  }))
  assert.equal(topIssuesErrOnly.rawMetrics.loopCount, 0)
  assert.equal(topIssuesErrOnly.rawMetrics.excludedErrorLoopCount, 1)

  // 4. Duplicate cross-dispatch sessionId on rework loops dedupes cleanly
  const dupSessionLoop = scoreUnit(makeHealthyRun({
    eventGraphSummary: {
      loopCount: 2,
      loops: [
        { id: 'loop_rw_0', kind: 'cross_agent_rework', sessionId: 'sess-dup' },
        { id: 'loop_rw_1', kind: 'cross_agent_rework', sessionId: 'sess-dup' }
      ]
    }
  }))
  assert.equal(dupSessionLoop.rawMetrics.loopCount, 1)

  // 5. Legacy numeric loopCount without loops/topIssues preserves backward compatibility
  const legacy = scoreUnit(makeHealthyRun({
    eventGraphSummary: { loopCount: 2 },
    findings: []
  }))
  assert.equal(legacy.rawMetrics.loopCount, 2)
  assert.equal(legacy.rawMetrics.excludedErrorLoopCount, 0)
  assert.equal(legacy.deductions.find(d => d.id === 'rework.ping_pong_loop')?.penalty, 24)
  assert.equal(legacy.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P0')

  // 6. W2 R1 #4a: 5 loops (4 err + 1 rework) with topIssues capped at 3 errors & no loops array -> proven lower bound 1 (P1, NOT false P0 5-3=2)
  const fallback5 = scoreUnit(makeHealthyRun({
    eventGraphSummary: {
      loopCount: 5,
      topIssues: [
        { nodeId: 'e0', loopId: 'loop_err_0', kind: 'error', label: '3x' },
        { nodeId: 'e1', loopId: 'loop_err_1', kind: 'error', label: '3x' },
        { nodeId: 'e2', loopId: 'loop_err_2', kind: 'error', label: '3x' }
      ]
    },
    findings: [{ id: 'rework_errors.ping_pong_loop' }]
  }))
  assert.equal(fallback5.rawMetrics.loopCount, 1)
  assert.equal(fallback5.rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(fallback5.deductions.find(d => d.id === 'rework.ping_pong_loop')?.penalty, 12)
  assert.equal(fallback5.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P1')

  // 7. W2 R1 #4b: truncated eventGraph.loops returning only 3 error loops + ping_pong_loop finding -> proven lower bound 1 (NOT 0)
  const truncatedLoops = scoreUnit(makeHealthyRun({
    eventGraphSummary: {
      loopCount: 5,
      coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: true },
      loops: [
        { id: 'loop_err_0', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_err_1', kind: 'internal_error_streak', rounds: 3 },
        { id: 'loop_err_2', kind: 'internal_error_streak', rounds: 3 }
      ]
    },
    findings: [{ id: 'rework_errors.ping_pong_loop' }]
  }))
  assert.equal(truncatedLoops.rawMetrics.loopCount, 1)
  assert.equal(truncatedLoops.rawMetrics.excludedErrorLoopCount, 3)
  assert.equal(truncatedLoops.deductions.find(d => d.id === 'rework.ping_pong_loop')?.penalty, 12)
  assert.equal(truncatedLoops.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P1')

  // 8. W2 R2 #4a: 2 error loops pushed out of topIssues by 3 cache issues (no visible error, no ping_pong_loop finding) -> 0 (not P0 2!)
  const cacheCrowded = scoreUnit(makeHealthyRun({
    eventGraphSummary: {
      loopCount: 2,
      topIssues: [
        { nodeId: 'c0', loopId: null, kind: 'cache', label: 'cache cliff 1' },
        { nodeId: 'c1', loopId: null, kind: 'cache', label: 'cache cliff 2' },
        { nodeId: 'c2', loopId: null, kind: 'cache', label: 'cache cliff 3' }
      ]
    },
    findings: []
  }))
  assert.equal(cacheCrowded.rawMetrics.loopCount, 0)
  assert.equal(cacheCrowded.rawMetrics.excludedErrorLoopCount, 2)
  assert.ok(!cacheCrowded.deductions.some(d => d.id === 'rework.ping_pong_loop'))
  assert.ok(!cacheCrowded.anomalies.some(a => a.code === 'review_or_ping_pong_loop'))

  // 9. W2 R2 #4b: truncated loops:[] (or partial) preserves 2 distinct loop_rw already proven in summary topIssues -> stays P0 (2)
  for (const partialLoops of [[], [{ id: 'loop_rw_1', kind: 'cross_agent_rework', rounds: 2 }]]) {
    const preservedP0 = scoreUnit(makeHealthyRun({
      eventGraphSummary: {
        loopCount: 3,
        truncated: true,
        topIssues: [
          { nodeId: 'n1', loopId: 'loop_rw_1', kind: 'loop', label: 'rework 1' },
          { nodeId: 'n2', loopId: 'loop_rw_2', kind: 'loop', label: 'rework 2' },
          { nodeId: 'e0', loopId: 'loop_err_0', kind: 'error', label: 'err 0' }
        ],
        loops: partialLoops
      },
      findings: [{ id: 'rework_errors.ping_pong_loop' }]
    }))
    assert.equal(preservedP0.rawMetrics.loopCount, 2)
    assert.equal(preservedP0.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P0')
  }

  // 10. W2 R3 #4b mixed-key regression: truncated loops keyed by sessionId + topIssues pointing to same loopIds must NOT double count
  const mixedKeyUnit = makeHealthyRun({
    id: 'run_mixed_key_trunc',
    eventGraphSummary: {
      loopCount: 2,
      truncated: true,
      topIssues: [
        { nodeId: 'n1', loopId: 'loop_rw_1', kind: 'loop', label: 'rework 1' },
        { nodeId: 'e0', loopId: 'loop_err_0', kind: 'error', label: 'err 0' }
      ],
      loops: [
        { id: 'loop_rw_1', kind: 'cross_agent_rework', sessionId: 'W', rounds: 2 },
        { id: 'loop_err_0', kind: 'internal_error_streak', sessionId: 'E', rounds: 3 }
      ]
    },
    findings: [{ id: 'rework_errors.ping_pong_loop' }]
  })
  const mixedKeyScored = scoreUnit(mixedKeyUnit)
  assert.equal(mixedKeyScored.rawMetrics.loopCount, 1)
  assert.equal(mixedKeyScored.rawMetrics.excludedErrorLoopCount, 1)
  assert.equal(mixedKeyScored.anomalies.find(a => a.code === 'review_or_ping_pong_loop')?.severity, 'P1')
  const mixedKeyEval = aggregateEvaluation({
    target: { scope: 'run', project: 'demo', runId: 'run_mixed_key_trunc' },
    units: [mixedKeyUnit],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true }
  })
  assert.equal(mixedKeyEval.alert.exitCode, 0)
})

// === Stage 1: jsk-retro v2.0.0 Scoring Engine Tests ===

const T1 = '1111111111111111111111111111111111111111'
const T2 = '2222222222222222222222222222222222222222'
const T3 = '3333333333333333333333333333333333333333'
const MC = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

function makeV2Delivery(overrides = {}) {
  return {
    repo: 'org/alpha',
    prNumber: 101,
    mergedAt: '2027-01-02T05:00:00.000Z',
    mergeCommitSha: MC,
    mergeTreeSha: T1,
    review: {
      firstVerdict: 'REQUEST_CHANGES',
      originalBlockers: [
        { id: 'R1', counterexampleId: 'ce-1', status: 'closed' },
        { id: 'R2', counterexampleId: 'ce-2', status: 'closed' }
      ],
      secondVerdict: 'APPROVE',
      reviewTreeSha: T1,
      reviewKind: 'exact_tree',
      lastReviewReceipt: 'verified',
      ...overrides.review
    },
    mergeGate: {
      status: 'pass',
      passTreeSha: T1,
      ...overrides.mergeGate
    },
    effort: overrides.effort || {
      initial: { inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 300, cacheReadTokens: 9000, reasoningTokens: 50, proxyMs: 600_000 },
      rework: { inputTokens: 500, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 4000, reasoningTokens: 25, proxyMs: 400_000 }
    },
    chain: {
      reviewed: true,
      status: 'continuous',
      issues: [],
      ...overrides.chain
    },
    owner: {
      reviewed: true,
      rounds: [],
      ...overrides.owner
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => !['review', 'mergeGate', 'effort', 'chain', 'owner'].includes(k)))
  }
}

test('v2 constants match contract weights and phase priority', () => {
  assert.equal(FORMULA_VERSION, '2.0.0')
  assert.equal(DEFAULT_PROXY_GAP_MS, 120_000)
  assert.deepEqual(PROXY_SENSITIVITY_GAPS_MS, [60_000, 120_000, 300_000])
  assert.deepEqual(PHASE_PRIORITY, ['wait', 'plan', 'sync', 'hand', 'fix', 'review', 'init', 'test', 'other'])
  assert.equal(V2_DIMENSIONS.reduce((s, d) => s + d.weight, 0), 100)
  assert.equal(V2_METRICS.reduce((s, m) => s + m.weight, 0), 100)
})

test('P02: computeProxyHours checks full 120,000ms gap before window clipping, drops 120,001ms, dedupes, sorts out-of-order, and marks single-request sessions', () => {
  const winStart = 1_000_000
  const winEnd = 2_000_000
  const requests = [
    // Out-of-order + duplicate requestId + exact 120,000ms crossing winStart (60s before, 60s after -> clip to 60,000ms)
    { requestId: 'r2', sessionId: 's1', timestampMs: winStart + 60_000, model: 'm1', inputTokens: 10, outputTokens: 5 },
    { requestId: 'r1', sessionId: 's1', timestampMs: winStart - 60_000, model: 'm1', inputTokens: 10, outputTokens: 5 },
    { requestId: 'r1', sessionId: 's1', timestampMs: winStart - 60_000, model: 'm1', inputTokens: 10, outputTokens: 5 },
    // 120,001ms gap inside window -> ENTIRE segment dropped
    { requestId: 'r3', sessionId: 's1', timestampMs: winStart + 60_000 + 120_001, model: 'm1', inputTokens: 10, outputTokens: 5 },
    // Overlapping parallel session s2 (adds 60,000ms concurrent with s1 inside [winStart, winStart+60_000))
    { sessionId: 's2', timestampMs: winStart, model: 'm1', inputTokens: 1, outputTokens: 1 },
    { sessionId: 's2', timestampMs: winStart + 60_000, model: 'm1', inputTokens: 2, outputTokens: 2 },
    // Fallback dedupe duplicate without requestId
    { sessionId: 's2', timestampMs: winStart + 60_000, model: 'm1', inputTokens: 2, outputTokens: 2 },
    // Single-request session -> unobservable
    { requestId: 'r_solo', sessionId: 's_solo', timestampMs: winStart + 10_000, model: 'm1', inputTokens: 5, outputTokens: 5 }
  ]

  const ph = computeProxyHours(requests, { startMs: winStart, endMs: winEnd, gapMs: 120_000 })
  assert.equal(ph.totalMs, 120_000)
  assert.equal(ph.unionMs, 60_000)
  assert.equal(ph.avgConcurrency, 2)
  assert.equal(ph.includedCount, 2)
  assert.equal(ph.droppedCount, 1)
  assert.equal(ph.duplicateCount, 2)
  assert.equal(ph.unobservableSessions, 1)
  assert.equal(ph.isEstimate, true)

  const sens = computeProxySensitivity(requests, { startMs: winStart, endMs: winEnd })
  assert.equal(sens.byGapMs[60_000].totalMs, 60_000) // s1's 120s gap dropped at 60s cap; s2's 60s kept
  assert.equal(sens.byGapMs[120_000].totalMs, 120_000)
  assert.equal(sens.byGapMs[300_000].totalMs, 120_000 + 120_001) // 120,001ms included at 300s cap
})

test('P04 & P05: original counterexample dedupe, partial/new regression/same-tree reruns, all-first-pass M01=25, and multi-task single delivery', () => {
  // All first-pass approved -> M02/M03 N/A, M01 takes full weight 25
  const allPass = scoreDeliveries({
    deliveries: [
      makeV2Delivery({
        prNumber: 1,
        review: { firstTaskVerdicts: ['APPROVE', 'APPROVE_WITH_NOTES'], reviewTreeSha: T1, lastRoundKind: 'no_rework', lastReviewReceipt: 'verified' },
        effort: { initial: { addedTokens: 1000, proxyMs: 5000 }, hasRework: false }
      })
    ]
  })
  assert.equal(allPass.allFirstPass, true)
  assert.equal(allPass.metrics.M01.effectiveWeight, 25)
  assert.equal(allPass.metrics.M02.status, 'not_applicable')
  assert.equal(allPass.metrics.M03.status, 'not_applicable')
  assert.equal(allPass.score, 100)

  // Mixed sample: 1 partial blocker (stays in denom as not closed) + reused id with distinct counterexample + new regression excluded from M02 denom + same-tree rerun ignored
  const mixed = scoreDeliveries({
    deliveries: [
      makeV2Delivery({
        prNumber: 2,
        review: {
          firstVerdict: 'REQUEST_CHANGES',
          originalBlockers: [
            { id: 'R1', counterexampleId: 'ce-a', status: 'closed' },
            { id: 'R1', counterexampleId: 'ce-b', status: 'partial' }, // same label R1, different counterexample!
            { id: 'R1', counterexampleId: 'ce-a', status: 'closed' }, // duplicate counterexample deduped
            { id: 'R9', counterexampleId: 'ce-new', status: 'new_regression' } // excluded from M02 denom
          ],
          sameTreeReruns: [{ id: 'rerun-1' }],
          secondVerdict: 'REQUEST_CHANGES',
          reviewTreeSha: T1,
          lastReviewReceipt: 'verified'
        }
      })
    ]
  })
  assert.equal(mixed.metrics.M02.numerator, 1)
  assert.equal(mixed.metrics.M02.denominator, 2)
  assert.equal(mixed.metrics.M03.numerator, 0)
  assert.equal(mixed.metrics.M03.denominator, 1)
  assert.equal(mixed.exceptions.newRegressions.length, 1)
  assert.equal(mixed.exceptions.sameTreeReruns.length, 1)
})

test('A01/A04 & P06: no_merges, needs_evidence without fake 100 or guard endorsement, M09 pending_receipt range vs coord_authorized fail, and history isolation', () => {
  // Zero merges
  const empty = scoreDeliveries({ deliveries: [], guardDeniedCount: 5 })
  assert.equal(empty.status, 'no_merges')
  assert.equal(empty.displayLabel, '无合入')
  assert.equal(empty.score, null)
  assert.deepEqual(empty.positiveEndorsements, [])
  assert.equal(empty.guardSummary.status, 'needs_review')
  assert.equal(empty.alert.exitCode, 0)

  // Merged PR lacking evidence -> 待补证, NOT 100, guardDeniedCount gives zero endorsement
  const noEv = scoreDeliveries({
    deliveries: [{ repo: 'org/alpha', prNumber: 9, mergedAt: '2027-01-01T00:00:00Z' }],
    guardDeniedCount: 3
  })
  assert.equal(noEv.status, 'needs_evidence')
  assert.equal(noEv.displayLabel, '待补证')
  assert.equal(noEv.score, null)
  assert.equal(noEv.commonCount, 0)
  assert.equal(noEv.totalMerged, 1)
  assert.equal(noEv.excluded.length, 1)
  assert.deepEqual(noEv.positiveEndorsements, [])
  assert.equal(noEv.alertPolicy.legacyThresholdsSuspended, true)
  assert.equal(noEv.alert.exitCode, 0) // legacy 75/60/-8 suspended!

  // M09 pending_receipt (range) vs coord_authorized (fail, NOT range) + unrounded rounding + priorSummary ignored
  const d1 = makeV2Delivery({ prNumber: 11, review: { firstVerdict: 'REQUEST_CHANGES', originalBlockers: [{ id: 'R1', status: 'closed' }], secondVerdict: 'APPROVE', reviewTreeSha: T1, lastReviewReceipt: 'pending_receipt' } })
  const d2 = makeV2Delivery({ prNumber: 12, review: { firstVerdict: 'REQUEST_CHANGES', originalBlockers: [{ id: 'R1', status: 'closed' }], secondVerdict: 'APPROVE', reviewTreeSha: T1, lastReviewReceipt: 'coord_authorized' } })
  const d3 = makeV2Delivery({ prNumber: 13 }) // verified
  const d4 = { repo: 'org/alpha', prNumber: 14, mergedAt: '2027-01-01T00:00:00Z' } // excluded

  const ev1 = scoreDeliveries({ deliveries: [d1, d2, d3, d4], priorSummary: { avgScore: 10 } })
  const ev2 = scoreDeliveries({ deliveries: [d1, d2, d3, d4], priorSummary: { avgScore: 99 } })
  assert.equal(ev1.status, 'partial_sample')
  assert.equal(ev1.displayLabel, '样本综合评分 3/4')
  assert.equal(ev1.isRange, true)
  assert.equal(ev1.score, null)
  assert.equal(ev1.pendingReceiptCount, 1)
  assert.deepEqual(ev1.exceptions.pendingReceipt, ['org/alpha#11'])
  assert.deepEqual(ev1.exceptions.coordAuthorized, ['org/alpha#12'])
  // M09 has 1 pass / 3 in low, 2 pass / 3 in high; diff = 7.5 * 1 / 3 = 2.5
  assert.equal(ev1.metrics.M09.numerator, 1)
  assert.equal(ev1.metrics.M09.numeratorHigh, 2)
  assert.equal(ev1.metrics.M09.denominator, 3)
  assert.equal(Math.round((ev1.scoreHigh - ev1.scoreLow) * 10) / 10, 2.5)
  assert.equal(ev1.scoreLow, ev2.scoreLow)
  assert.equal(ev1.scoreHigh, ev2.scoreHigh)

  // Low score does NOT trigger legacy 75 threshold; wrong_env P0 risk DOES trigger exit 2
  const p0 = scoreDeliveries({
    deliveries: [makeV2Delivery({ prNumber: 20, chain: { reviewed: true, status: 'disrupted', issues: [{ kind: 'wrong_env', detail: 'migrated wrong stack' }] } })]
  })
  assert.equal(p0.alert.triggered, true)
  assert.equal(p0.alert.exitCode, 2)
  assert.ok(p0.riskEvents.some(r => r.kind === 'wrong_env'))
  const md = renderV2MarkdownReport(ev1)
  assert.match(md, /样本综合评分 3\/4/)
  assert.match(md, /待补回执/)
  assert.match(md, /获准协调复核/)
  assert.match(md, /旧版 v1 的 75\/60\/-8 阈值已挂起/)
})

test('P07: M04, M05, M09 evaluate three Git trees independently and treat CI-only or unknown tree as pending', () => {
  const onlyCi = scoreDeliveries({
    deliveries: [makeV2Delivery({ prNumber: 31, mergeGate: { status: 'pass', onlyCiGreen: true, passTreeSha: T1 } })]
  })
  assert.equal(onlyCi.commonCount, 0)
  assert.ok(onlyCi.excluded[0].reasons.includes('missing_m05_gate_tree'))

  const unknownTree = scoreDeliveries({
    deliveries: [makeV2Delivery({ prNumber: 32, mergeGate: { status: 'pass', passTreeSha: null } })]
  })
  assert.equal(unknownTree.commonCount, 0)
  assert.ok(unknownTree.excluded[0].reasons.includes('missing_m05_gate_tree'))

  const mismatch = scoreDeliveries({
    deliveries: [
      makeV2Delivery({
        prNumber: 33,
        mergeTreeSha: T1,
        review: { firstVerdict: 'REQUEST_CHANGES', originalBlockers: [{ id: 'R1', status: 'closed' }], secondVerdict: 'APPROVE', reviewTreeSha: T2, reviewKind: 'mechanical_sync', lastRoundKind: 'mechanical_sync' },
        mergeGate: { status: 'pass', passTreeSha: T3 }
      })
    ]
  })
  assert.equal(mismatch.metrics.M04.numerator, 0) // T2 !== T1
  assert.equal(mismatch.metrics.M05.numerator, 0) // T3 !== T1
  assert.equal(mismatch.metrics.M09.numerator, 1) // mechanical sync doesn't fail M09
  assert.deepEqual(mismatch.exceptions.mechanicalSync, ['org/alpha#33'])
})

test('P08: splitTimelinePhases enforces priority order, sum === rowDurationMs, crossWindow flag, and wait concurrency processes -1 before +1', () => {
  const tl1 = splitTimelinePhases(
    {
      repo: 'org/alpha',
      prNumber: 1,
      startMs: 50,
      endMs: 500,
      phases: [
        { phase: 'init', startMs: 50, endMs: 200 },
        { phase: 'fix', startMs: 120, endMs: 300 },
        { phase: 'wait', startMs: 150, endMs: 250, label: 'wait-1' },
        { phase: 'sync', startMs: 240, endMs: 320 }
      ]
    },
    { windowStartMs: 100, windowEndMs: 400, mode: 'window' }
  )
  assert.equal(tl1.crossWindow, true)
  assert.equal(tl1.rowDurationMs, 300)
  const segSum = tl1.segments.reduce((s, seg) => s + seg.durationMs, 0)
  assert.equal(segSum, tl1.rowDurationMs)
  // [100,120)=init, [120,150)=fix, [150,250)=wait (beats sync & fix), [250,320)=sync (beats fix), [320,400)=other
  assert.equal(tl1.byPhaseMs.init, 20)
  assert.equal(tl1.byPhaseMs.fix, 30)
  assert.equal(tl1.byPhaseMs.wait, 100)
  assert.equal(tl1.byPhaseMs.sync, 70)
  assert.equal(tl1.byPhaseMs.other, 80)

  const tlFull = splitTimelinePhases(
    { repo: 'org/alpha', prNumber: 1, startMs: 50, endMs: 500, phases: [{ phase: 'init', startMs: 50, endMs: 200 }] },
    { windowStartMs: 100, windowEndMs: 400, mode: 'full' }
  )
  assert.equal(tlFull.rowDurationMs, 450)
  assert.equal(tlFull.segments.reduce((s, seg) => s + seg.durationMs, 0), 450)

  // Half-open [s, e) concurrency: PR1 wait ends at 250, PR2 wait starts at 250 -> peak MUST be 1, NOT 2!
  const tl2 = splitTimelinePhases({ repo: 'org/alpha', prNumber: 2, startMs: 200, endMs: 400, phases: [{ phase: 'wait', startMs: 250, endMs: 350 }] })
  const tl3 = splitTimelinePhases({ repo: 'org/beta', prNumber: 1, startMs: 200, endMs: 400, phases: [{ phase: 'wait', startMs: 300, endMs: 350 }] })
  const conc = computeWaitConcurrency([tl1, tl2, tl3])
  assert.equal(conc.unionMs, 200)
  assert.equal(conc.peakCount, 2) // only [300, 350) with org/alpha#2 and org/beta#1
  assert.equal(conc.peaks.length, 1)
  assert.equal(conc.peaks[0].startMs, 300)
  assert.equal(conc.peaks[0].endMs, 350)
  assert.deepEqual(conc.peaks[0].deliveryKeys, ['org/alpha#2', 'org/beta#1'])
})

test('P09: M10 dedupes cross-PR Owner messageId and excludes routine merge approvals, initial briefs, and machine receipts', () => {
  const sharedRound = { messageId: 'owner-msg-1', kind: 'additional_auth', inWindow: true }
  const ev = scoreDeliveries({
    deliveries: [
      makeV2Delivery({
        repo: 'org/alpha',
        prNumber: 1,
        owner: {
          reviewed: true,
          rounds: [
            sharedRound,
            { messageId: 'm-init', kind: 'initial_brief' },
            { messageId: 'm-merge', kind: 'routine_merge' },
            { messageId: 'm-bot', kind: 'machine_receipt' }
          ]
        }
      }),
      makeV2Delivery({
        repo: 'org/beta',
        prNumber: 1,
        owner: {
          reviewed: true,
          rounds: [
            sharedRound, // same messageId across different PR/repo -> deduped to 1 round total!
            { messageId: 'owner-msg-2', kind: 'correction', inWindow: false }
          ]
        }
      })
    ]
  })
  assert.equal(ev.totalMerged, 2)
  assert.equal(ev.metrics.M10.numerator, 2)
  assert.equal(ev.metrics.M10.denominator, 4) // 2 deliveries + 2 unique additional rounds
  assert.equal(ev.metrics.M10.dedupedRoundCount, 2)
  assert.equal(ev.metrics.M10.dedupedInWindowRoundCount, 1)
  assert.equal(ev.metrics.M10.score, 50)
})

test('P10: 60/120/300s sensitivity changes ONLY M07; added tokens exclude cacheRead and duplicate reasoning; unpriced models report unknown', () => {
  const baseTs = 1_000_000
  const initReqs = [
    { requestId: 'i1', sessionId: 'si', timestampMs: baseTs, model: 'priced-m', inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 100, cacheReadTokens: 8000, reasoningTokens: 50, estimatedCostUsd: 0.5 },
    { requestId: 'i2', sessionId: 'si', timestampMs: baseTs + 50_000, model: 'unpriced-m', inputTokens: 500, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 2000, reasoningTokens: 20, estimatedCostUsd: null }
  ]
  const reworkReqs = [
    { requestId: 'r1', sessionId: 'sr', timestampMs: baseTs + 200_000, model: 'priced-m', inputTokens: 500, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 2500, reasoningTokens: 0, estimatedCostUsd: 0.12 },
    { requestId: 'r2', sessionId: 'sr', timestampMs: baseTs + 220_000, model: 'priced-m', inputTokens: 500, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 2500, reasoningTokens: 0, estimatedCostUsd: 0.13 },
    { requestId: 'r3', sessionId: 'sr', timestampMs: baseTs + 220_000 + 180_000, model: 'priced-m', inputTokens: 1000, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 5000, reasoningTokens: 0, estimatedCostUsd: 0.25 }
  ]
  const ev = scoreDeliveries(
    {
      requests: [...initReqs, ...reworkReqs, { requestId: 'unpriced-only', sessionId: 'su', timestampMs: baseTs + 10_000, model: 'ghost', inputTokens: 10, outputTokens: 10, estimatedCostUsd: null }],
      deliveries: [
        makeV2Delivery({
          effort: {
            initial: { requests: initReqs },
            rework: { requests: reworkReqs }
          }
        })
      ]
    },
    { gapMs: 120_000, windowStartMs: baseTs, windowEndMs: baseTs + 500_000 }
  )
  // Added tokens = (1000+200+100) + (500+100) = 1900 initial; 2000 rework; cacheRead excluded; reasoning NOT doubled
  assert.equal(ev.metrics.M06.numerator, 1900)
  assert.equal(ev.metrics.M06.denominator, 3900)
  // M07 sensitivity across 60/120/300s (observable 20s rework gap keeps PR valid in all 3 caps)
  assert.equal(ev.sensitivityByGapMs[60_000].m07.numerator, 50_000)
  assert.equal(ev.sensitivityByGapMs[60_000].m07.denominator, 70_000)
  assert.equal(ev.sensitivityByGapMs[120_000].m07.numerator, 50_000)
  assert.equal(ev.sensitivityByGapMs[120_000].m07.denominator, 70_000)
  assert.equal(ev.sensitivityByGapMs[300_000].m07.numerator, 50_000)
  assert.equal(ev.sensitivityByGapMs[300_000].m07.denominator, 250_000)
  assert.ok(ev.sensitivityByGapMs[300_000].score < ev.sensitivityByGapMs[120_000].score)
  // Window resources track cacheRead separately and partial/unknown pricing
  assert.equal(ev.resourceSummary.tokens.cacheReadTokens, 20_000)
  assert.equal(ev.resourceSummary.tokens.costStatus, 'partial')
  assert.deepEqual(ev.resourceSummary.tokens.missingPriceModels, ['ghost', 'unpriced-m'])

  // Completely unpriced requests report estimatedCostUsd === null and costStatus === 'unknown'
  const unpricedEv = scoreDeliveries({
    requests: [{ requestId: 'u1', sessionId: 'su', timestampMs: baseTs, model: 'ghost', inputTokens: 100, outputTokens: 10, estimatedCostUsd: null }],
    deliveries: []
  })
  assert.equal(unpricedEv.resourceSummary.tokens.estimatedCostUsd, null)
  assert.equal(unpricedEv.resourceSummary.tokens.costStatus, 'unknown')
})

test('pre-review P1 #2: computeConfidence deducts for missing request granularity, attribution conflicts, and truncated requests', () => {
  const full = computeConfidence({
    orcaSourceStatus: 'available',
    hasRequestLevel: true,
    requestGranularity: 'request',
    hasJskEvents: true,
    ghAvailable: true,
    attributionConflicts: 0,
    requestsTruncated: false
  })
  assert.equal(full.score, 100)
  assert.equal(full.level, 'High')

  const degraded = computeConfidence({
    orcaSourceStatus: 'available',
    hasRequestLevel: false,
    requestGranularity: 'session_summary',
    hasJskEvents: true,
    ghAvailable: true,
    attributionConflicts: 7,
    requestsTruncated: true,
    requestsSampled: 200,
    requestsTotal: 500
  })
  assert.ok(degraded.score < 80, `expected degraded confidence < 80, got ${degraded.score}`)
  assert.notEqual(degraded.level, 'High')
  assert.ok(degraded.blindSpots.includes('request_level_granularity_missing'))
  assert.ok(degraded.blindSpots.includes('attribution_conflicts:7'))
  assert.ok(degraded.blindSpots.includes('requests_sampled_capped:200/500'))
})

test('R4: legacy scoreUnit marks 1.0.0 and refuses fake 100 or auto-endorsements on missing evidence', () => {
  const missing = scoreUnit({
    kind: 'run',
    id: 'r',
    metrics: { totalTokens: 200_000, dispatchCount: 3 },
    jsk: {},
    codeOutput: { attribution: 'unavailable' }
  })
  assert.equal(missing.formulaVersion, LEGACY_FORMULA_VERSION)
  assert.equal(missing.isLegacy, true)
  assert.equal(missing.status, 'needs_evidence')
  assert.equal(missing.score, null)
  assert.deepEqual(missing.positiveEndorsements, [])

  const withGuard = scoreUnit({
    kind: 'run',
    id: 'r',
    metrics: { totalTokens: 200_000, dispatchCount: 3 },
    jsk: { guardDeniedCount: 1 },
    codeOutput: { attribution: 'unavailable' }
  })
  assert.equal(withGuard.formulaVersion, LEGACY_FORMULA_VERSION)
  assert.equal(withGuard.status, 'needs_evidence')
  assert.equal(withGuard.score, null)
  assert.deepEqual(withGuard.positiveEndorsements, [])
})

test('R5: M05 stays pending and excluded without a verifiable final PASS tree', () => {
  const base = makeV2Delivery({
    review: { firstVerdict: 'APPROVE', reviewTreeSha: T1, lastReviewReceipt: 'verified' },
    effort: { initial: { addedTokens: 100, proxyMs: 1000 }, hasRework: false }
  })
  const samePass = scoreDeliveries({ deliveries: [{ ...base, prNumber: 1, mergeGate: { status: 'pass', passTreeSha: T1 } }] })
  assert.equal(samePass.commonCount, 1)
  assert.equal(samePass.deliveries[0].m05.status, 'pass')

  const diffPass = scoreDeliveries({ deliveries: [{ ...base, prNumber: 2, mergeGate: { status: 'pass', passTreeSha: T2 } }] })
  assert.equal(diffPass.commonCount, 1)
  assert.equal(diffPass.deliveries[0].m05.status, 'fail')

  for (const st of ['timeout', 'drift', 'fail', 'waiting', 'pending']) {
    const res = scoreDeliveries({ deliveries: [{ ...base, prNumber: 3, mergeGate: { status: st, treeSha: T2 } }] })
    assert.equal(res.commonCount, 0, `${st} must exit common sample`)
    assert.equal(res.deliveries[0].m05.status, 'pending', `${st} must keep M05 pending`)
    assert.equal(res.deliveries[0].gateStatus, st)
    assert.equal(res.deliveries[0].m05.gateStatus, st)
    assert.equal(res.deliveries[0].m05.passTreeSha, null)
    assert.ok(res.excluded[0].exclusionReasons.includes('missing_m05_gate_tree'))
  }

  const explicitNullPass = scoreDeliveries({ deliveries: [{ ...base, prNumber: 4, mergeGate: { status: 'pass', passTreeSha: null, treeSha: T1 } }] })
  assert.equal(explicitNullPass.commonCount, 0)
  assert.equal(explicitNullPass.deliveries[0].m05.status, 'pending')
})

test('R6: unknown or unobservable rework effort never defaults to zero or no_rework shortcut', () => {
  const baseTs = 1_000_000
  // Counterexample 1: firstVerdict APPROVE, no lastReviewReceipt, hasRework true, single rework request
  const ce1 = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 1,
      review: { firstVerdict: 'APPROVE', reviewTreeSha: T1, lastReviewReceipt: undefined },
      effort: {
        initial: { addedTokens: 100, proxyMs: 1000 },
        hasRework: true,
        rework: { requests: [{ requestId: 'rw-solo', sessionId: 'sr', timestampMs: baseTs, addedTokens: 20 }] }
      }
    })]
  })
  assert.equal(ce1.commonCount, 0)
  assert.equal(ce1.deliveries[0].m07.status, 'pending')
  assert.equal(ce1.deliveries[0].m09.status, 'pending')
  assert.ok(ce1.excluded[0].exclusionReasons.includes('missing_m07_proxy_hours'))
  assert.ok(ce1.excluded[0].exclusionReasons.includes('unobservable_rework_proxy_hours'))

  // Counterexample 2: postReviewDelta substantive + pending_receipt + missing rework effort
  const ce2 = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 2,
      review: {
        firstVerdict: 'APPROVE',
        reviewTreeSha: T1,
        postReviewDelta: { kind: 'substantive', filesChanged: 2, insertions: 10, deletions: 4 },
        lastReviewReceipt: 'pending_receipt'
      },
      effort: { initial: { addedTokens: 100, proxyMs: 1000 } }
    })]
  })
  assert.equal(ce2.commonCount, 0)
  assert.ok(ce2.excluded[0].exclusionReasons.includes('missing_m06_tokens'))
  assert.ok(ce2.excluded[0].exclusionReasons.includes('missing_m07_proxy_hours'))

  // All-over-cap rework bucket: excluded at 120s, included at 300s with 60s/120s sensitivity marked pending (not 0!)
  const overCapRework = [
    { requestId: 'oc1', sessionId: 'soc', timestampMs: baseTs, inputTokens: 100, outputTokens: 0 },
    { requestId: 'oc2', sessionId: 'soc', timestampMs: baseTs + 180_000, inputTokens: 100, outputTokens: 0 }
  ]
  const at120 = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 3,
      effort: { initial: { addedTokens: 100, proxyMs: 5000 }, rework: { requests: overCapRework } }
    })]
  }, { gapMs: 120_000 })
  assert.equal(at120.commonCount, 0)
  assert.ok(at120.excluded[0].exclusionReasons.includes('unobservable_rework_proxy_hours'))

  const at300 = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 3,
      effort: { initial: { addedTokens: 100, proxyMs: 5000 }, rework: { requests: overCapRework } }
    })]
  }, { gapMs: 300_000 })
  assert.equal(at300.commonCount, 1)
  assert.equal(at300.sensitivityByGapMs[300_000].m07.status, 'scored')
  assert.equal(at300.sensitivityByGapMs[120_000].status, 'pending')
  assert.equal(at300.sensitivityByGapMs[120_000].m07.status, 'pending')
  assert.equal(at300.sensitivityByGapMs[120_000].score, null)
  assert.deepEqual(at300.sensitivityByGapMs[120_000].unobservableDeliveryKeys, ['org/alpha#3'])
  assert.equal(at300.sensitivityByGapMs[60_000].status, 'pending')

  // Pure mechanical_sync does NOT trigger substantive rework; coord_authorized remains explicit fail
  const mech = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 4,
      review: {
        firstVerdict: 'APPROVE',
        reviewTreeSha: T1,
        postReviewDelta: { kind: 'mechanical_sync', filesChanged: 1, insertions: 2, deletions: 2 },
        lastReviewReceipt: undefined
      },
      effort: { initial: { addedTokens: 100, proxyMs: 1000 } }
    })]
  })
  assert.equal(mech.commonCount, 1)
  assert.equal(mech.score, 100)
  assert.equal(mech.deliveries[0].m09.exception, 'mechanical_sync')

  const coordAuth = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 5,
      review: { firstVerdict: 'APPROVE', reviewTreeSha: T1, lastReviewReceipt: 'coord_authorized' },
      effort: { initial: { addedTokens: 100, proxyMs: 1000 }, hasRework: false }
    })]
  })
  assert.equal(coordAuth.commonCount, 1)
  assert.equal(coordAuth.deliveries[0].m09.status, 'fail')
  assert.equal(coordAuth.deliveries[0].m09.exception, 'coord_authorized')

  // Conflicting explicit hasRework: false with reworkChains / reviewRounds>1 still demands rework effort
  const conflictChain = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 6,
      review: { firstVerdict: 'APPROVE', reviewTreeSha: T1, lastRoundKind: 'no_rework', lastReviewReceipt: undefined },
      effort: { initial: { addedTokens: 100, proxyMs: 1000 }, hasRework: false },
      reworkChains: [{ kind: 'native_subagent', role: 'fixer', sessionId: 's1', dispatchId: null, status: 'closed', receipt: 'ok', successor: null }]
    })]
  })
  assert.equal(conflictChain.commonCount, 0)
  assert.ok(conflictChain.excluded[0].exclusionReasons.includes('missing_m06_tokens'))
  assert.ok(conflictChain.excluded[0].exclusionReasons.includes('missing_m09_receipt'))
})

test('R7: M10 rejects unverified or empty owner objects and empty optional objects never pass', () => {
  const baseDelivery = makeV2Delivery({
    review: { firstVerdict: 'APPROVE', reviewTreeSha: T1, lastReviewReceipt: 'verified' },
    effort: { initial: { addedTokens: 100, proxyMs: 1000 }, hasRework: false }
  })
  for (const badOwner of [undefined, null, {}, { reviewed: true }, { rounds: [] }, { reviewed: false, rounds: [] }, { reviewed: true, status: 'pending', rounds: [] }]) {
    const res = scoreDeliveries({
      deliveries: [{ ...baseDelivery, prNumber: 1, owner: badOwner }]
    })
    assert.equal(res.commonCount, 0, `owner=${JSON.stringify(badOwner)} must exit common sample`)
    assert.equal(res.deliveries[0].m10.status, 'pending')
    assert.ok(res.excluded[0].exclusionReasons.includes('missing_m10_owner'))
  }

  const valid = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 2,
      review: { firstVerdict: 'APPROVE', reviewTreeSha: T1, lastReviewReceipt: 'verified' },
      effort: { initial: { addedTokens: 100, proxyMs: 1000 }, hasRework: false },
      owner: { reviewed: true, rounds: [] }
    })]
  })
  assert.equal(valid.commonCount, 1)
  assert.equal(valid.metrics.M10.score, 100)

  const allEmpty = scoreDeliveries({
    deliveries: [{ repo: 'org/alpha', prNumber: 3, review: {}, mergeGate: {}, effort: {}, chain: {}, owner: {} }]
  })
  assert.equal(allEmpty.commonCount, 0)
  for (const reason of ['missing_m01_first_review', 'missing_m04_tree', 'missing_m05_gate_tree', 'missing_m06_tokens', 'missing_m07_proxy_hours', 'missing_m08_chain', 'missing_m09_receipt', 'missing_m10_owner']) {
    assert.ok(allEmpty.excluded[0].exclusionReasons.includes(reason), `expected ${reason}`)
  }
})

test('R13: scoreDeliveries retains full sanitized evidence structures and needs_evidence markdown prints partialMetrics', () => {
  const res = scoreDeliveries({
    deliveries: [makeV2Delivery({
      prNumber: 42,
      mergeGate: { status: 'timeout' },
      review: {
        firstVerdict: 'REQUEST_CHANGES',
        originalBlockers: [
          { id: 'B1', entry: 'src/a.mjs:10', condition: 'null input', status: 'closed', firstCandidate: T1, resolution: 'guard added', verificationReceipt: 'r2-ok' },
          { id: 'B2', entry: 'src/b.mjs:20', condition: 'stale cache', status: 'open', firstCandidate: T1, resolution: null, verificationReceipt: null },
          { id: 'N1', entry: 'src/c.mjs:30', condition: 'new crash', status: 'new_regression', firstCandidate: T2, resolution: 'reverted', verificationReceipt: 'r3-ok' }
        ],
        secondVerdict: 'REQUEST_CHANGES',
        reviewTreeSha: T1,
        reviewRounds: [
          { round: 1, verdict: 'REQUEST_CHANGES', candidateSha: MC, candidateTreeSha: T1, receipt: 'rev-1', closedBlockerIds: [], newRegressionIds: [] },
          { round: 2, verdict: 'REQUEST_CHANGES', candidateSha: MC, candidateTreeSha: T2, receipt: 'rev-2', closedBlockerIds: ['B1'], newRegressionIds: ['N1'] }
        ],
        postReviewDelta: { kind: 'substantive', filesChanged: 1, insertions: 5, deletions: 2, summary: 'fix null', verifier: 'reviewer-2', receipt: 'vr-2', exception: null },
        lastReviewReceipt: 'verified'
      },
      reworkChains: [
        { kind: 'fixer', role: 'fixer', sessionId: 'sess-f1', dispatchId: 'disp-1', status: 'closed', receipt: 'r2', successor: null },
        { kind: 'failed_redispatch', role: 'fixer', sessionId: 'sess-f0', dispatchId: 'disp-0', status: 'failed', receipt: null, successor: 'disp-1' }
      ]
    })]
  })
  assert.equal(res.status, 'needs_evidence')
  assert.equal(res.commonCount, 0)
  const d = res.deliveries[0]
  assert.equal(d.originalBlockers.length, 2)
  assert.equal(d.newRegressions.length, 1)
  assert.equal(d.originalBlockers[0].entry, 'src/a.mjs:10')
  assert.equal(d.originalBlockers[0].condition, 'null input')
  assert.equal(d.originalBlockers[0].firstCandidate, T1)
  assert.equal(d.originalBlockers[0].resolution, 'guard added')
  assert.equal(d.originalBlockers[0].verificationReceipt, 'r2-ok')
  assert.equal(d.reviewRounds.length, 2)
  assert.deepEqual(d.reviewRounds[1].closedBlockerIds, ['B1'])
  assert.deepEqual(d.reviewRounds[1].newRegressionIds, ['N1'])
  assert.equal(d.postReviewDelta.kind, 'substantive')
  assert.equal(d.postReviewDelta.filesChanged, 1)
  assert.equal(d.postReviewDelta.verifier, 'reviewer-2')
  assert.equal(d.reworkChains.length, 2)
  assert.equal(d.reworkChains[1].successor, 'disp-1')

  const ex = res.excluded[0]
  assert.deepEqual(ex.exclusionReasons, ['missing_m05_gate_tree'])
  assert.equal(ex.originalBlockers.length, 2)
  assert.equal(ex.newRegressions.length, 1)
  assert.equal(ex.reviewRounds.length, 2)
  assert.equal(ex.postReviewDelta.kind, 'substantive')
  assert.equal(ex.reworkChains.length, 2)

  const md = renderV2MarkdownReport(res)
  assert.match(md, /可核分项（partialMetrics，不合成总分）/)
  assert.match(md, /M02 首修关闭原阻塞 \| 1\/2/)
  assert.match(md, /交付证据摘要/)
  assert.match(md, /\[原反例 B1\] closed/)
  assert.match(md, /\[新增回归 N1\] new_regression/)
  assert.match(md, /末审增量：substantive/)
})
