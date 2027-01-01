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
