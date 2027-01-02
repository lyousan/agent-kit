import test from 'node:test'
import assert from 'node:assert/strict'
import {
  aggregateEvaluation,
  classifyUnit,
  computeConfidence,
  FORMULA_VERSION,
  renderMarkdownReport,
  scoreUnit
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

test('scoreUnit gives healthy run high score with positive endorsements and itemized deductions', () => {
  const s = scoreUnit(makeHealthyRun())
  assert.equal(s.score, 100)
  assert.equal(s.cohort, 'run')
  assert.equal(s.deductions.length, 0)
  assert.equal(s.anomalies.length, 0)
  const codes = s.positiveEndorsements.map(e => e.code)
  assert.ok(codes.includes('clean_handoff'))
  assert.ok(codes.includes('high_cache_efficiency'))
  assert.ok(codes.includes('strong_parallelism'))
  assert.ok(codes.includes('zero_rework_run'))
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

test('scoreUnit rewards guard_denied as positive endorsement while penalizing guard miss & drift heavily', () => {
  const guarded = scoreUnit(makeHealthyRun({
    jsk: { ...makeHealthyRun().jsk, guardDeniedCount: 2, mergeGateDriftCount: 1 }
  }))
  assert.ok(guarded.positiveEndorsements.some(e => e.code === 'guard_saved'))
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
    priorLedgerEntries: [{ formulaVersion: FORMULA_VERSION, primaryScore: 98, skillsLockHash: 'abc', anomalyCodes: [] }],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true },
    skillsLock: { primaryHash: 'abc123456789' }
  })
  assert.equal(healthy.alert.triggered, false)
  assert.equal(healthy.alert.exitCode, 0)
  assert.equal(healthy.excludedTrivialCount, 1)

  const recurring = aggregateEvaluation({
    target: { project: 'demo', range: '7d' },
    units: [makeHealthyRun({
      metrics: { ...makeHealthyRun().metrics, maxToolOutputSharePct: 70 }
    })],
    priorLedgerEntries: [{ formulaVersion: FORMULA_VERSION, primaryScore: 95, skillsLockHash: 'abc', anomalyCodes: ['tool_io_flood'] }],
    coverageInput: { orcaSourceStatus: 'available', exactLinkRatio: 1, hasJskEvents: true, ghAvailable: true },
    skillsLock: { primaryHash: 'abc123456789' }
  })
  assert.equal(recurring.alert.triggered, true)
  assert.equal(recurring.alert.exitCode, 2)
  assert.ok(recurring.alert.reasons.some(r => r.startsWith('recurring_anomalies:tool_io_flood(2x)')))

  const md = renderMarkdownReport(recurring)
  assert.match(md, /# \/jsk-retro Flow 健康度复盘/)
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
        formulaVersion: FORMULA_VERSION,
        target: { scope: 'run', project: 'demo', runId: 'run_same' },
        primaryScore: 98,
        anomalyCodes: ['tool_io_flood']
      },
      {
        formulaVersion: FORMULA_VERSION,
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
        formulaVersion: FORMULA_VERSION,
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
        formulaVersion: FORMULA_VERSION,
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
        formulaVersion: FORMULA_VERSION,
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
    formulaVersion: FORMULA_VERSION,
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
    formulaVersion: FORMULA_VERSION,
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
  // 1. Mixed loops (3 internal_error_streak + 1 cross_agent_rework, mirrors bodapi run_8b5075f4ccd0)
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
