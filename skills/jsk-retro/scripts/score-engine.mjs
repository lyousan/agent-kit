/**
 * Deterministic Flow Health Scoring Engine for /jsk-retro (pure ESM, zero I/O).
 * Evaluates normalized engineering units (Orca Runs & standalone sessions),
 * produces itemized capped deductions, anomaly signatures, positive endorsements,
 * independent evidence confidence, cohort aggregation, trend/recurrence alerts,
 * and concise Markdown reports.
 */
export const FORMULA_VERSION = '2.0.0'
export const LEGACY_FORMULA_VERSION = '1.0.0'

export const DIMENSION_WEIGHTS = Object.freeze({
  rework: 0.25,
  context: 0.20,
  efficiency: 0.20,
  flow: 0.20,
  roi: 0.15
})

export const DIMENSION_LABELS = Object.freeze({
  rework: '返工与收敛',
  context: '上下文与执行卫生',
  efficiency: '编排与时效',
  flow: 'Flow 纪律与护栏',
  roi: '产出与成本 ROI'
})

const ANOMALY_BUCKETS = Object.freeze({
  agentKitBug: 'agent-kit 规则/脚本缺陷',
  agentKitOverkill: 'agent-kit 流程过重/错配',
  projectGuard: '目标项目仓规/守卫缺失',
  upstream: 'orca-insighter / Orca 上游',
  model: '执行模型能力/偶发',
  humanScope: '人工派工/需求边界不清'
})

export const FLAGSHIP_MODEL_RE = /(?:opus|gpt-5(?:\.\d+)?-pro|o1|o3|gemini-.*ultra|argon|carbon.*high|neon.*xhigh)/i

const SEV_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2 })

function parseIsoOrNumMs(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'string' && raw.trim()) {
    const t = Date.parse(raw)
    return Number.isFinite(t) ? t : null
  }
  return null
}

function getTargetScope(t = {}) {
  if (t?.scope) return t.scope
  if (t?.runId) return 'run'
  if (t?.worktree) return 'worktree'
  return 'project'
}

function isSameOrOverlappingWindow(aStart, aEnd, bStart, bEnd) {
  if (!aStart || !aEnd || !bStart || !bEnd) return false
  if (aStart === bStart && aEnd === bEnd) return true
  const as = parseIsoOrNumMs(aStart)
  const ae = parseIsoOrNumMs(aEnd)
  const bs = parseIsoOrNumMs(bStart)
  const be = parseIsoOrNumMs(bEnd)
  if (as === null || ae === null || bs === null || be === null) return false
  if (ae <= as || be <= bs) return false
  const overlap = Math.min(ae, be) - Math.max(as, bs)
  if (overlap <= 0) return false
  const minDur = Math.min(ae - as, be - bs)
  return overlap / minDur >= 0.8
}

function entryTargetKey(e, curScope) {
  const et = e?.target || null
  if (!et) return `${curScope}:*`
  if (curScope === 'run') return `run:${et.project || '*'}`
  if (curScope === 'worktree') return `worktree:${et.worktree || '*'}`
  return `project:${et.project || '*'}`
}

function entryTsMs(e) {
  return parseIsoOrNumMs(e?.ts) ?? parseIsoOrNumMs(e?.windowEnd ?? e?.target?.windowEnd) ?? null
}

function isSamePriorCluster(a, b, curScope) {
  if (entryTargetKey(a, curScope) !== entryTargetKey(b, curScope)) return false
  if (curScope === 'run') {
    const aRun = a?.target?.runId || null
    const bRun = b?.target?.runId || null
    if (aRun && bRun && aRun === bRun) return true
  }
  const aStart = a?.windowStart ?? a?.target?.windowStart ?? null
  const aEnd = a?.windowEnd ?? a?.target?.windowEnd ?? null
  const bStart = b?.windowStart ?? b?.target?.windowStart ?? null
  const bEnd = b?.windowEnd ?? b?.target?.windowEnd ?? null
  return isSameOrOverlappingWindow(aStart, aEnd, bStart, bEnd)
}

function filterComparablePriorEntries(target = {}, priorLedgerEntries = []) {
  const curScope = getTargetScope(target)
  const curStart = target?.windowStart || null
  const curEnd = target?.windowEnd || null
  let clusters = []

  for (const e of priorLedgerEntries || []) {
    if (!e || e.formulaVersion !== LEGACY_FORMULA_VERSION) continue
    const et = e.target || null
    if (et) {
      const priorScope = getTargetScope(et)
      if (priorScope !== curScope) continue
      if (curScope === 'run') {
        if (target.runId && et.runId && et.runId === target.runId) continue
        if (target.project && et.project && et.project !== target.project) continue
      } else if (curScope === 'worktree') {
        if (target.worktree && et.worktree && et.worktree !== target.worktree) continue
      } else if (curScope === 'project') {
        if (target.project && et.project && et.project !== target.project) continue
      }
    }
    const eStart = e.windowStart ?? et?.windowStart ?? null
    const eEnd = e.windowEnd ?? et?.windowEnd ?? null
    if (isSameOrOverlappingWindow(curStart, curEnd, eStart, eEnd)) continue

    // Cluster prior replays by same target + same runId or >=80% overlapping window, removing ALL overlapping older entries
    const overlapping = clusters.filter(existing => isSamePriorCluster(existing, e, curScope))
    if (!overlapping.length) {
      clusters.push(e)
    } else {
      const curTs = entryTsMs(e)
      const maxPrevTs = overlapping.reduce((max, item) => {
        const t = entryTsMs(item)
        return t !== null && (max === null || t > max) ? t : max
      }, null)
      if (maxPrevTs === null || curTs === null || curTs >= maxPrevTs) {
        clusters = clusters.filter(existing => !isSamePriorCluster(existing, e, curScope))
        clusters.push(e)
      }
    }
  }
  return clusters
}

const clampScore = v => Math.max(0, Math.min(100, Math.round(v)))
const round1 = v => Math.round(v * 10) / 10
const round2 = v => Math.round(v * 100) / 100
const fmtPct = ratio => (typeof ratio === 'number' && Number.isFinite(ratio) ? `${round1(ratio * 100)}%` : '—')
const fmtDur = ms => {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ''}`
  const h = Math.floor(m / 60)
  return `${h}h${m % 60 ? `${m % 60}m` : ''}`
}

function scalePenalty(value, start, full, maxPenalty) {
  if (!Number.isFinite(value) || value <= start) return 0
  if (value >= full) return maxPenalty
  return Math.max(1, Math.round(((value - start) / (full - start)) * maxPenalty))
}

function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function optNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function hasFinding(findings, idSubstr) {
  return (findings || []).some(f => String(f?.id || '').includes(idSubstr))
}

function isErrorStreakLoop(loop) {
  if (!loop || typeof loop !== 'object') return false
  const kind = String(loop.kind || '').toLowerCase()
  if (kind === 'internal_error_streak' || kind === 'error' || kind === 'tool_error_streak') return true
  return /^loop_err_/i.test(String(loop.id || loop.loopId || ''))
}

function collectTopIssueLoopSets(eg) {
  const errorIds = new Set()
  const reworkIds = new Set()
  const topIssues = Array.isArray(eg?.topIssues) ? eg.topIssues : []
  for (const issue of topIssues) {
    if (!issue || typeof issue !== 'object') continue
    const key = issue.loopId ? `id:${issue.loopId}` : (issue.nodeId ? `node:${issue.nodeId}` : null)
    if (!key) continue
    if (issue.kind === 'error' || /^loop_err_/i.test(String(issue.loopId || ''))) {
      errorIds.add(key)
    } else if (issue.kind === 'loop' || /^loop_(?:pp|rw)_/i.test(String(issue.loopId || ''))) {
      reworkIds.add(key)
    }
  }
  return { hasTopIssues: Array.isArray(eg?.topIssues), errorIds, reworkIds }
}

/**
 * Resolves real rework/ping-pong loop count from Event Graph telemetry,
 * excluding pure tool-error streaks (`internal_error_streak`) so they are
 * not double-penalized alongside `rework.tool_error_loop`.
 * Backward-compatible with legacy fixtures that only provide numeric `loopCount`.
 */
export function resolveReworkLoopCounts(eg, findings = []) {
  const pingPongHit = hasFinding(findings, 'ping_pong_loop')
  const { hasTopIssues, errorIds: topErrIds, reworkIds: topRwIds } = collectTopIssueLoopSets(eg)

  if (Array.isArray(eg?.loops)) {
    const isTruncated = Boolean(eg.truncated || eg.coverage?.truncated)
    const reworkKeys = new Set()
    const errorKeys = new Set()
    const seenDetailLoopIds = new Set()
    eg.loops.forEach((loop, idx) => {
      if (!loop || typeof loop !== 'object') return
      const kind = String(loop.kind || 'loop').toLowerCase()
      const rawLoopId = loop.id || loop.loopId || null
      if (rawLoopId) seenDetailLoopIds.add(`id:${rawLoopId}`)
      const key = loop.sessionId
        ? `${kind}:sid:${loop.sessionId}`
        : (rawLoopId ? `id:${rawLoopId}` : `idx:${idx}`)
      if (isErrorStreakLoop(loop)) errorKeys.add(key)
      else reworkKeys.add(key)
    })
    if (isTruncated) {
      for (const id of topRwIds) if (!seenDetailLoopIds.has(id)) reworkKeys.add(id)
      for (const id of topErrIds) if (!seenDetailLoopIds.has(id)) errorKeys.add(id)
    }
    const reworkLoopCount = isTruncated
      ? Math.max(reworkKeys.size, pingPongHit ? 1 : 0)
      : (reworkKeys.size > 0 ? reworkKeys.size : (errorKeys.size === 0 && pingPongHit ? 1 : 0))
    return { reworkLoopCount, excludedErrorLoopCount: errorKeys.size }
  }

  const rawLoopCount = num(eg?.loopCount)
  if (hasTopIssues) {
    // Structured EventGraphSummary without full loops: use proven lower bound only
    const reworkLoopCount = Math.max(topRwIds.size, pingPongHit ? 1 : 0)
    const excludedErrorLoopCount = reworkLoopCount === 0 && rawLoopCount > 0
      ? rawLoopCount
      : Math.min(rawLoopCount, topErrIds.size)
    return { reworkLoopCount, excludedErrorLoopCount }
  }

  return {
    reworkLoopCount: rawLoopCount > 0 ? rawLoopCount : (pingPongHit ? 1 : 0),
    excludedErrorLoopCount: 0
  }
}

/**
 * Splits units into `run` vs `session` cohorts and flags trivial Q&A sessions
 * so non-engineering chatter never dilutes health scores.
 */
export function classifyUnit(unit) {
  const m = unit?.metrics || {}
  const isRun = unit?.kind === 'run' || num(m.dispatchCount) >= 1 || num(m.subagentCount) >= 1
  const cohort = isRun ? 'run' : 'session'
  let isTrivial = false
  if (cohort === 'session') {
    const turnCount = num(m.turnCount)
    const requestCount = num(m.requestCount)
    const totalTokens = num(m.totalTokens)
    const filesChanged = num(unit?.codeOutput?.filesChanged)
    const toolMs = num(m.toolMs)
    const toolErrorCount = num(m.toolErrorCount)
    isTrivial =
      (turnCount < 3 && requestCount < 4) ||
      (totalTokens < 15_000 && filesChanged === 0 && toolMs === 0 && toolErrorCount === 0)
  }
  return { cohort, isTrivial }
}

/**
 * Deterministic 5-dimension scorer for a single Run or standalone session unit.
 */
export function scoreUnit(unit) {
  const { cohort, isTrivial } = classifyUnit(unit)
  const m = unit?.metrics || {}
  const jsk = unit?.jsk || {}
  const eg = unit?.eventGraphSummary || null
  const findings = Array.isArray(unit?.findings) ? unit.findings : []
  const code = unit?.codeOutput || null
  const ev = Array.isArray(unit?.evidence) && unit.evidence.length
    ? unit.evidence
    : [unit?.id].filter(Boolean)

  const deductions = []
  const anomalies = []
  const positiveEndorsements = []
  const blindSpots = []

  const deduct = (bucket, id, dimension, metric, value, threshold, penalty, evidence = ev) => {
    const p = Math.max(0, Math.round(penalty))
    if (p <= 0) return 0
    deductions.push({ id, dimension, metric, value, threshold, penalty: p, evidence })
    bucket.total += p
    return p
  }

  const addAnomaly = (codeName, severity, dimension, suggestedBucket, title, detail, evidence = ev) => {
    const existing = anomalies.find(a => a.code === codeName)
    if (existing) {
      if ((SEV_RANK[severity] ?? 99) < (SEV_RANK[existing.severity] ?? 99)) {
        existing.severity = severity
        existing.dimension = dimension
        existing.suggestedBucket = suggestedBucket
        existing.title = title
        existing.detail = detail
      }
      for (const e of evidence || []) {
        if (!existing.evidence.includes(e)) existing.evidence.push(e)
      }
      return
    }
    anomalies.push({ code: codeName, severity, dimension, suggestedBucket, title, detail, evidence: [...(evidence || [])] })
  }

  const addEndorsement = (codeName, title, detail, evidence = ev) => {
    positiveEndorsements.push({ code: codeName, title, detail, evidence })
  }

  // --- Dim 1: rework (25%) ---
  const reworkAcc = { total: 0 }
  const dispatchCount = num(m.dispatchCount)
  const followUpCount = num(m.followUpCount)
  const retryCount = num(m.retryCount)
  const reworkTotal = m.reworkTotal !== undefined ? num(m.reworkTotal) : followUpCount + retryCount
  const maxChainDepth = num(m.maxChainDepth)
  const requestCount = Math.max(1, num(m.requestCount, 1))
  const toolErrorCount = num(m.toolErrorCount)
  const consecutiveToolErrorMax = num(m.consecutiveToolErrorMax)
  const errorSessionCount = num(m.errorSessionCount)
  const abortedCount = num(m.abortedCount)
  const { reworkLoopCount: effLoops, excludedErrorLoopCount } = resolveReworkLoopCounts(eg, findings)

  if (reworkTotal >= 2) {
    const denom = Math.max(1, cohort === 'run' ? dispatchCount : 2)
    const rate = reworkTotal / denom
    const chainBump = maxChainDepth >= 3 ? Math.min(8, (maxChainDepth - 2) * 4) : 0
    const pen = Math.min(30, Math.round(scalePenalty(rate, 0.25, 1.5, 22) + chainBump))
    deduct(reworkAcc, 'rework.follow_up_retry', 'rework', 'reworkRate', round2(rate), 0.25, pen || Math.min(10, reworkTotal * 3))
    if (reworkTotal >= 4 || maxChainDepth >= 3 || rate >= 0.6) {
      addAnomaly(
        'rework_chain_elevated',
        reworkTotal >= 6 || maxChainDepth >= 4 ? 'P0' : 'P1',
        'rework',
        ANOMALY_BUCKETS.humanScope,
        '返工/续派链偏高',
        `followUp=${followUpCount}, retry=${retryCount}, maxChainDepth=${maxChainDepth} (rate=${round2(rate)})`
      )
    }
  }

  if (effLoops > 0) {
    deduct(reworkAcc, 'rework.ping_pong_loop', 'rework', 'loopCount', effLoops, 0, Math.min(25, effLoops * 12))
    addAnomaly(
      'review_or_ping_pong_loop',
      effLoops >= 2 ? 'P0' : 'P1',
      'rework',
      ANOMALY_BUCKETS.humanScope,
      '审修/派工往返循环',
      `Event Graph 检测到 ${effLoops} 个循环往返`
    )
  }

  const toolErrRate = toolErrorCount / requestCount
  if (consecutiveToolErrorMax >= 3 || (toolErrorCount >= 5 && toolErrRate >= 0.12)) {
    const streakPen = consecutiveToolErrorMax >= 3 ? scalePenalty(consecutiveToolErrorMax, 2, 7, 25) : 0
    const ratePen = toolErrorCount >= 5 && toolErrRate >= 0.12 ? scalePenalty(toolErrRate, 0.1, 0.35, 18) : 0
    deduct(
      reworkAcc,
      'rework.tool_error_loop',
      'rework',
      consecutiveToolErrorMax >= 3 ? 'consecutiveToolErrorMax' : 'toolErrorRate',
      consecutiveToolErrorMax >= 3 ? consecutiveToolErrorMax : round2(toolErrRate),
      consecutiveToolErrorMax >= 3 ? 3 : 0.12,
      Math.min(25, Math.max(streakPen, ratePen))
    )
    addAnomaly(
      'tool_error_streak',
      consecutiveToolErrorMax >= 5 ? 'P0' : 'P1',
      'rework',
      ANOMALY_BUCKETS.projectGuard,
      '工具报错/连续失败循环',
      `toolErrorCount=${toolErrorCount} (${fmtPct(toolErrRate)}), maxStreak=${consecutiveToolErrorMax}`
    )
  }

  if (errorSessionCount > 0 || abortedCount > 0) {
    const errPen = Math.min(20, errorSessionCount * 10 + abortedCount * 5)
    deduct(reworkAcc, 'rework.error_aborted', 'rework', 'errorOrAborted', errorSessionCount + abortedCount, 0, errPen)
    if (errorSessionCount >= 1 || abortedCount >= 2) {
      addAnomaly(
        'errored_or_aborted_session',
        errorSessionCount >= 2 ? 'P0' : 'P1',
        'rework',
        ANOMALY_BUCKETS.model,
        '存在异常终止/报错会话',
        `errorSessionCount=${errorSessionCount}, abortedCount=${abortedCount}`
      )
    }
  }

  const reworkScore = clampScore(100 - reworkAcc.total)

  // --- Dim 2: context (20%) ---
  const contextAcc = { total: 0 }
  const sessionCount = Math.max(1, num(m.sessionCount, 1))
  const totalTokens = num(m.totalTokens)
  const compactionCount = num(m.compactionCount)
  const compactionsPerSession = compactionCount / sessionCount
  const peakContextPct = optNum(m.peakContextPct)
  const peakContextUsed = optNum(m.peakContextUsed)
  const cacheHitRate = optNum(m.cacheHitRate)
  const maxToolOutputSharePct = optNum(m.maxToolOutputSharePct)
  const maxInitialOverheadPct = optNum(m.maxInitialOverheadPct)

  if (compactionCount >= 1) {
    const compPen = Math.min(30, Math.round(scalePenalty(compactionCount, 0, 5, 22) + scalePenalty(compactionsPerSession, 0.5, 2.5, 8)))
    deduct(contextAcc, 'context.compactions', 'context', 'compactionCount', compactionCount, 1, Math.max(4, compPen))
    if (compactionCount >= 2 || compactionsPerSession >= 1.5) {
      addAnomaly(
        'compaction_spiral',
        compactionCount >= 4 || compactionsPerSession >= 2 ? 'P0' : 'P1',
        'context',
        ANOMALY_BUCKETS.agentKitOverkill,
        '上下文压缩频繁',
        `累计压缩 ${compactionCount} 次（${round2(compactionsPerSession)}/会话）`
      )
    }
  }

  if (peakContextPct !== null && peakContextPct >= 75) {
    deduct(contextAcc, 'context.peak_pct', 'context', 'peakContextPct', round1(peakContextPct), 75, scalePenalty(peakContextPct, 70, 98, 25))
  } else if (peakContextPct === null && peakContextUsed !== null && peakContextUsed >= 300_000) {
    deduct(contextAcc, 'context.peak_tokens', 'context', 'peakContextUsed', peakContextUsed, 300_000, scalePenalty(peakContextUsed, 250_000, 650_000, 25))
  }

  const cacheCliff = hasFinding(findings, 'cache_cliff')
  if (cacheHitRate !== null && totalTokens >= 50_000 && cacheHitRate < 0.55) {
    const pen = Math.min(25, scalePenalty(0.55 - cacheHitRate, 0, 0.40, 25) + (cacheCliff ? 10 : 0))
    deduct(contextAcc, 'context.cache_hit', 'context', 'cacheHitRate', round2(cacheHitRate), 0.55, pen)
    addAnomaly(
      'cache_cliff_or_low_hit',
      cacheHitRate < 0.20 || cacheCliff ? 'P0' : 'P1',
      'context',
      ANOMALY_BUCKETS.upstream,
      '提示词缓存命中偏低/雪崩',
      `cacheHitRate=${fmtPct(cacheHitRate)}${cacheCliff ? '，命中 Event Graph cache_cliff' : ''}`
    )
  } else if (cacheCliff) {
    deduct(contextAcc, 'context.cache_cliff', 'context', 'cacheCliff', 1, 0, 12)
    addAnomaly(
      'cache_cliff_or_low_hit',
      'P0',
      'context',
      ANOMALY_BUCKETS.upstream,
      '检测到缓存悬崖 (cache_cliff)',
      'Event Graph 检测到显著缓存命中骤降'
    )
  }

  if (maxToolOutputSharePct !== null && maxToolOutputSharePct >= 65) {
    deduct(contextAcc, 'context.tool_io_flood', 'context', 'maxToolOutputSharePct', round1(maxToolOutputSharePct), 65, scalePenalty(maxToolOutputSharePct, 60, 92, 15))
    addAnomaly(
      'tool_io_flood',
      maxToolOutputSharePct >= 80 ? 'P1' : 'P2',
      'context',
      ANOMALY_BUCKETS.projectGuard,
      'Tool I/O 占用过高上下文',
      `样本最高 Tool I/O 占比 ${round1(maxToolOutputSharePct)}%`
    )
  }

  if (maxInitialOverheadPct !== null && maxInitialOverheadPct >= 25) {
    deduct(contextAcc, 'context.initial_overhead', 'context', 'maxInitialOverheadPct', round1(maxInitialOverheadPct), 25, scalePenalty(maxInitialOverheadPct, 22, 50, 12))
    addAnomaly(
      'initial_overhead_bloat',
      maxInitialOverheadPct >= 40 ? 'P1' : 'P2',
      'context',
      ANOMALY_BUCKETS.agentKitOverkill,
      '初始系统/工具/规则开销偏高',
      `样本最高初始开销占比 ${round1(maxInitialOverheadPct)}%`
    )
  }

  const contextScore = clampScore(100 - contextAcc.total)

  // --- Dim 3: efficiency (20%) ---
  const effAcc = { total: 0 }
  const wallMs = num(m.wallMs)
  const llmMs = num(m.llmMs)
  const toolMs = num(m.toolMs)
  const waitMs = num(m.waitMs)
  const wb = m.waitBreakdown || {}
  const humanWaitMs = num(wb.humanGateMs)
  const internalWaitMs = wb.workerWaitMs !== undefined && wb.workerWaitMs !== null
    ? num(wb.workerWaitMs)
    : Math.max(0, waitMs - humanWaitMs)
  const nonHumanWallMs = Math.max(1, wallMs - humanWaitMs)
  const failedPreflightCount = num(m.failedPreflightCount)
  const parallelismRatio = optNum(m.parallelismRatio)
  const taskCount = num(m.taskCount)
  const bottleneckCount = num(m.bottleneckCount)
  const topBottleneckSharePct = optNum(m.topBottleneckSharePct)

  let waitBlockPen = 0
  if (wallMs >= 60_000 && internalWaitMs / nonHumanWallMs >= 0.35) {
    const ratio = internalWaitMs / nonHumanWallMs
    waitBlockPen += scalePenalty(ratio, 0.30, 0.75, 30)
    deduct(effAcc, 'efficiency.internal_wait', 'efficiency', 'internalWaitRatio', round2(ratio), 0.35, Math.min(30, waitBlockPen))
    addAnomaly(
      'preflight_or_internal_wait_block',
      ratio >= 0.6 ? 'P1' : 'P2',
      'efficiency',
      ANOMALY_BUCKETS.upstream,
      '内部等待占比偏高（已剔除人工 Gate）',
      `internalWait=${fmtDur(internalWaitMs)} / nonHumanWall=${fmtDur(nonHumanWallMs)} (${fmtPct(ratio)}), humanGate=${fmtDur(humanWaitMs)}`
    )
  }
  if (failedPreflightCount > 0) {
    const prePen = Math.min(25, Math.max(0, Math.min(35 - waitBlockPen, failedPreflightCount * 10)))
    waitBlockPen += prePen
    deduct(effAcc, 'efficiency.failed_preflight', 'efficiency', 'failedPreflightCount', failedPreflightCount, 0, prePen || 1)
    addAnomaly(
      'preflight_or_internal_wait_block',
      failedPreflightCount >= 2 ? 'P0' : 'P1',
      'efficiency',
      ANOMALY_BUCKETS.upstream,
      '派工预检失败 (failed_preflight)',
      `累计 ${failedPreflightCount} 次 failed_preflight`
    )
  }
  if (hasFinding(findings, 'wait_or_preflight_block') && waitBlockPen < 35) {
    const extra = Math.min(10, 35 - waitBlockPen)
    deduct(effAcc, 'efficiency.wait_finding', 'efficiency', 'waitOrPreflightBlock', 1, 0, extra)
  }

  const execMs = llmMs + toolMs
  if (execMs >= 60_000 && toolMs / execMs >= 0.65) {
    const toolRatio = toolMs / execMs
    deduct(effAcc, 'efficiency.tool_heavy', 'efficiency', 'toolTimeRatio', round2(toolRatio), 0.65, scalePenalty(toolRatio, 0.60, 0.90, 15))
  }

  if (cohort === 'run' && taskCount >= 3 && wallMs >= 120_000 && parallelismRatio !== null && parallelismRatio < 1.25) {
    deduct(effAcc, 'efficiency.low_parallelism', 'efficiency', 'parallelismRatio', round2(parallelismRatio), 1.25, scalePenalty(1.25 - parallelismRatio, 0, 0.45, 15))
    addAnomaly(
      'low_parallelism_or_bottleneck',
      'P2',
      'efficiency',
      ANOMALY_BUCKETS.humanScope,
      '多任务并行度偏低',
      `${taskCount} 任务实测并行倍率 ${round2(parallelismRatio)}×（门槛 1.25×）`
    )
  }

  if (cohort === 'run' && bottleneckCount >= 3 && topBottleneckSharePct !== null && topBottleneckSharePct >= 65) {
    deduct(effAcc, 'efficiency.bottleneck', 'efficiency', 'topBottleneckSharePct', round1(topBottleneckSharePct), 65, 8)
  }

  const efficiencyScore = clampScore(100 - effAcc.total)

  // --- Dim 4: flow (20%; N/A for standalone sessions without jsk bindings/events) ---
  const hasJskActivity =
    cohort === 'run' ||
    Boolean(jsk.hasBinding || jsk.eventCount > 0 || jsk.skillsLockDrift)
  let flowScore = null
  if (hasJskActivity) {
    const flowAcc = { total: 0 }
    const guardDeniedCount = num(jsk.guardDeniedCount)
    const handoffOkCount = num(jsk.handoffOkCount)
    const handoffFailedCount = num(jsk.handoffFailedCount)
    const skillDriftCount = num(jsk.skillDriftCount)
    const coordinatorCompactionCount = num(jsk.coordinatorCompactionCount)
    const checkpointConflicts = num(jsk.checkpointConflicts)
    const mergeGateDriftCount = num(jsk.mergeGateDriftCount)
    const mergeGateBlockedCount = num(jsk.mergeGateBlockedCount)
    const metaTaggedRatio = optNum(jsk.metaTaggedRatio)
    const unlinkedCount = num(unit?.linkCounts?.unlinked)
    const coordStatus = unit?.coordinatorLink?.status || null

    if (guardDeniedCount > 0) {
      deduct(flowAcc, 'flow.guard_friction', 'flow', 'guardDeniedCount', guardDeniedCount, 0, Math.min(8, guardDeniedCount * 2))
    }

    if (handoffOkCount > 0 && compactionCount === 0) {
      addEndorsement('clean_handoff', '压缩前主动交接', `完成 ${handoffOkCount} 次 handoff 且零上下文压缩`)
    }

    if (cohort === 'run' && coordinatorCompactionCount >= 1 && handoffOkCount === 0) {
      deduct(flowAcc, 'flow.coord_compaction_miss', 'flow', 'coordinatorCompactionCount', coordinatorCompactionCount, 0, 18)
      addAnomaly(
        'coordinator_guard_miss_or_compaction',
        'P0',
        'flow',
        ANOMALY_BUCKETS.agentKitBug,
        'Coordinator 发生压缩且未主动交接',
        `coordinatorCompactionCount=${coordinatorCompactionCount}, handoffOkCount=${handoffOkCount}`
      )
    }

    if (handoffFailedCount > 0) {
      deduct(flowAcc, 'flow.handoff_failed', 'flow', 'handoffFailedCount', handoffFailedCount, 0, 12)
      addAnomaly(
        'handoff_failed',
        'P1',
        'flow',
        ANOMALY_BUCKETS.agentKitBug,
        '自动交接 handoff 失败',
        `handoffFailedCount=${handoffFailedCount}`
      )
    }

    if (skillDriftCount > 0 || jsk.skillsLockDrift) {
      deduct(flowAcc, 'flow.skill_drift', 'flow', 'skillDriftCount', skillDriftCount || 1, 0, 15)
      addAnomaly(
        'skill_drift_detected',
        'P0',
        'flow',
        ANOMALY_BUCKETS.agentKitBug,
        '检测到技能版本/锁文件漂移',
        `skillDriftCount=${skillDriftCount}, skillsLockDrift=${Boolean(jsk.skillsLockDrift)}`
      )
    }

    if (unit?.source === 'orca' && ['unlinked', 'missing', 'ambiguous'].includes(coordStatus)) {
      deduct(flowAcc, 'flow.coord_unlinked', 'flow', 'coordinatorLink.status', coordStatus, 'bound_exact', 10)
    }

    if (unit?.source === 'orca' && dispatchCount >= 2 && metaTaggedRatio !== null && metaTaggedRatio < 0.5) {
      const pen = Math.min(15, scalePenalty(0.5 - metaTaggedRatio, 0, 0.5, 15))
      deduct(flowAcc, 'flow.meta_gap', 'flow', 'metaTaggedRatio', round2(metaTaggedRatio), 0.5, Math.max(4, pen))
      addAnomaly(
        'meta_attribution_gap',
        'P1',
        'flow',
        ANOMALY_BUCKETS.humanScope,
        '派工缺乏角色/元信息标注',
        `<!-- meta --> 标注覆盖率仅 ${fmtPct(metaTaggedRatio)} (${dispatchCount} dispatches)`
      )
    }

    if (unit?.source === 'orca' && unlinkedCount > 0) {
      deduct(flowAcc, 'flow.unlinked_dispatches', 'flow', 'unlinkedCount', unlinkedCount, 0, Math.min(15, unlinkedCount * 5))
    }

    if (checkpointConflicts >= 2) {
      deduct(flowAcc, 'flow.checkpoint_conflicts', 'flow', 'checkpointConflicts', checkpointConflicts, 1, 8)
    }

    if (mergeGateDriftCount > 0) {
      addEndorsement('merge_gate_drift_caught', 'Merge Gate 提前拦截基线漂移', `捕获 ${mergeGateDriftCount} 次 base 漂移`)
      deduct(flowAcc, 'flow.merge_gate_drift_friction', 'flow', 'mergeGateDriftCount', mergeGateDriftCount, 0, 2)
    }

    if (mergeGateBlockedCount >= 2) {
      deduct(flowAcc, 'flow.merge_gate_blocks', 'flow', 'mergeGateBlockedCount', mergeGateBlockedCount, 1, 6)
    }

    flowScore = clampScore(100 - flowAcc.total)
  }

  // --- Dim 5: roi (15%) ---
  const roiAcc = { total: 0 }
  const codeAvailable = Boolean(code && code.attribution && code.attribution !== 'unavailable')
  const filesChanged = num(code?.filesChanged)
  const insertions = num(code?.insertions)
  const deletions = num(code?.deletions)
  const totalChangedLines = insertions + deletions
  const costPer100LinesUsd = optNum(code?.costPer100LinesUsd)
  const topNodeSharePct = optNum(m.topNodeSharePct)
  const nodeCount = num(m.nodeCount)
  const scoutSpendUsd = optNum(m.scoutFlagshipSpendUsd)
  const isReadOnlyUnit = Boolean(unit?.isReadOnly)

  if (!codeAvailable) {
    if (cohort === 'run') blindSpots.push(`code_output_unavailable:${unit?.id || 'unknown'}`)
  } else {
    if (totalTokens >= 150_000 && filesChanged === 0 && !isReadOnlyUnit) {
      deduct(roiAcc, 'roi.zero_changes', 'roi', 'filesChanged', 0, 1, 25)
      addAnomaly(
        'high_spend_low_yield',
        'P1',
        'roi',
        ANOMALY_BUCKETS.humanScope,
        '高消耗但未检测到代码改动',
        `消耗 ${totalTokens} tokens 但改动文件数为 0`
      )
    }
    if (totalChangedLines >= 20 && costPer100LinesUsd !== null && costPer100LinesUsd >= 5) {
      deduct(roiAcc, 'roi.cost_per_100_lines', 'roi', 'costPer100LinesUsd', round2(costPer100LinesUsd), 5, scalePenalty(costPer100LinesUsd, 4, 20, 25))
    }
    const breakdown = Array.isArray(code?.changeBreakdown) ? code.changeBreakdown : []
    const srcLines = num(breakdown.find(c => c.key === 'source')?.lines)
    const testLines = num(breakdown.find(c => c.key === 'test')?.lines)
    if (srcLines >= 150 && testLines === 0) {
      deduct(roiAcc, 'roi.no_test_changes', 'roi', 'testLinesForLargeSrc', 0, 1, 10)
    }
    if (cohort === 'run' && dispatchCount >= 5 && totalChangedLines > 0 && totalChangedLines < 20) {
      deduct(roiAcc, 'roi.process_overkill', 'roi', 'dispatchPerLines', round2(dispatchCount / totalChangedLines), 0.25, 10)
      addAnomaly(
        'process_overkill_or_tier_mismatch',
        'P2',
        'roi',
        ANOMALY_BUCKETS.agentKitOverkill,
        '小改动过度重编排',
        `${dispatchCount} dispatches 仅产出 ${totalChangedLines} 行变更`
      )
    }
  }

  if (topNodeSharePct !== null && topNodeSharePct >= 70 && nodeCount >= 3 && totalTokens >= 100_000) {
    deduct(roiAcc, 'roi.spend_concentration', 'roi', 'topNodeSharePct', round1(topNodeSharePct), 70, 8)
  }

  if (scoutSpendUsd !== null && scoutSpendUsd > 2) {
    deduct(roiAcc, 'roi.scout_tier_mismatch', 'roi', 'scoutFlagshipSpendUsd', round2(scoutSpendUsd), 2, 10)
    addAnomaly(
      'process_overkill_or_tier_mismatch',
      'P2',
      'roi',
      ANOMALY_BUCKETS.agentKitOverkill,
      '只读 Scout 使用旗舰高价模型',
      `Scout 阶段花费 $${round2(scoutSpendUsd)}`
    )
  }

  const roiScore = clampScore(100 - roiAcc.total)

  // Exemplary endorsements
  if (cacheHitRate !== null && cacheHitRate >= 0.80 && totalTokens >= 100_000) {
    addEndorsement('high_cache_efficiency', '缓存命中表现优秀', `命中率 ${fmtPct(cacheHitRate)}`)
  }
  if (cohort === 'run' && parallelismRatio !== null && parallelismRatio >= 1.8) {
    addEndorsement('strong_parallelism', '多 Agent 并行加速明显', `实测并行倍率 ${round2(parallelismRatio)}×`)
  }

  const hasFlowEvidence = Boolean(
    jsk.hasBinding || jsk.eventCount > 0 || jsk.skillsLockDrift ||
    num(jsk.handoffOkCount) > 0 || num(jsk.handoffFailedCount) > 0 ||
    num(jsk.coordinatorCompactionCount) > 0 || optNum(jsk.metaTaggedRatio) !== null
  )
  const isEvidenceMissing = cohort === 'run' && !codeAvailable && !hasFlowEvidence

  const dimensions = {
    rework: isEvidenceMissing ? null : reworkScore,
    context: isEvidenceMissing ? null : contextScore,
    efficiency: isEvidenceMissing ? null : efficiencyScore,
    flow: isEvidenceMissing ? null : flowScore,
    roi: isEvidenceMissing ? null : roiScore
  }

  let wSum = 0
  let vSum = 0
  for (const [k, w] of Object.entries(DIMENSION_WEIGHTS)) {
    if (dimensions[k] !== null) {
      wSum += w
      vSum += dimensions[k] * w
    }
  }
  const score = isEvidenceMissing ? null : (wSum > 0 ? clampScore(vSum / wSum) : 0)
  const unitEndorsements = isEvidenceMissing ? [] : positiveEndorsements

  return {
    id: unit?.id || 'unknown',
    label: unit?.label || unit?.id || 'unnamed',
    kind: unit?.kind || cohort,
    source: unit?.source || cohort,
    cohort,
    isTrivial,
    formulaVersion: LEGACY_FORMULA_VERSION,
    isLegacy: true,
    status: isEvidenceMissing ? 'needs_evidence' : 'scored',
    score,
    dimensions,
    deductions,
    anomalies,
    positiveEndorsements: unitEndorsements,
    blindSpots,
    rawMetrics: {
      totalTokens,
      estimatedCostUsd: optNum(m.estimatedCostUsd),
      wallMs,
      humanWaitMs,
      internalWaitMs,
      dispatchCount,
      sessionCount,
      requestCount: num(m.requestCount),
      reworkTotal,
      maxChainDepth,
      loopCount: effLoops,
      excludedErrorLoopCount,
      toolErrorCount,
      consecutiveToolErrorMax,
      errorSessionCount,
      abortedCount,
      compactionCount,
      peakContextPct,
      peakContextUsed,
      cacheHitRate,
      failedPreflightCount,
      parallelismRatio,
      filesChanged: codeAvailable ? filesChanged : null,
      totalChangedLines: codeAvailable ? totalChangedLines : null,
      costPer100LinesUsd: codeAvailable ? costPer100LinesUsd : null,
      codeAttribution: code?.attribution || 'unavailable'
    }
  }
}

/**
 * Independent evidence confidence badge (never mixed into the health score).
 */
export function computeConfidence(cov = {}) {
  let score = 100
  const blindSpots = []

  if (cov.orcaSourceStatus === 'unavailable') {
    score -= 30
    blindSpots.push('orca_source_unavailable')
  } else if (cov.orcaSourceStatus === 'partial') {
    score -= 12
    blindSpots.push('orca_source_partial')
  }

  if (typeof cov.exactLinkRatio === 'number') {
    if (cov.exactLinkRatio < 0.5) {
      score -= 22
      blindSpots.push(`low_exact_link_ratio:${fmtPct(cov.exactLinkRatio)}`)
    } else if (cov.exactLinkRatio < 0.8) {
      score -= 10
      blindSpots.push(`partial_exact_link_ratio:${fmtPct(cov.exactLinkRatio)}`)
    }
  }

  if (typeof cov.costCoveragePct === 'number' && cov.costCoveragePct < 80) {
    score -= cov.costCoveragePct < 40 ? 15 : 8
    blindSpots.push(`pricing_coverage_pct:${round1(cov.costCoveragePct)}%`)
  }

  if (!cov.hasJskEvents) {
    score -= 12
    blindSpots.push('jsk_events_jsonl_missing_legacy_fallback')
  }

  if (typeof cov.codeOutputAvailableRatio === 'number' && cov.codeOutputAvailableRatio < 0.8) {
    score -= cov.codeOutputAvailableRatio < 0.4 ? 12 : 6
    blindSpots.push(`worktree_removed_code_output_unavailable:${fmtPct(1 - cov.codeOutputAvailableRatio)}`)
  }

  if (cov.eventGraphCoverage) {
    if (cov.eventGraphCoverage.inboxAvailable === false) {
      score -= 8
      blindSpots.push('event_graph_inbox_unavailable')
    }
    if (cov.eventGraphCoverage.hasLegacyV6Files) {
      score -= 6
      blindSpots.push('event_graph_legacy_v6_files')
    }
    if (cov.eventGraphCoverage.truncated) {
      score -= 5
      blindSpots.push('event_graph_truncated')
    }
  }

  if (cov.runsTruncated) {
    score -= 5
    blindSpots.push(`runs_sampled_capped:${cov.runsSampled || 0}/${cov.runsTotal || 0}`)
  }

  if (cov.hasRequestLevel === false || cov.requestGranularity === 'session_summary') {
    score -= 22
    blindSpots.push('request_level_granularity_missing')
  }

  if (typeof cov.attributionConflicts === 'number' && cov.attributionConflicts > 0) {
    score -= Math.min(15, 3 + cov.attributionConflicts)
    blindSpots.push(`attribution_conflicts:${cov.attributionConflicts}`)
  }

  if (cov.requestsTruncated) {
    score -= 6
    blindSpots.push(`requests_sampled_capped:${cov.requestsSampled || 0}/${cov.requestsTotal || 0}`)
  }

  if (cov.sessionsTruncated) {
    score -= 4
    blindSpots.push(`sessions_sampled_capped:${cov.sessionsSampled || 0}/${cov.sessionsTotal || 0}`)
  }

  if (cov.ghAvailable === false) {
    score -= 5
    blindSpots.push('github_enrichment_unavailable')
  }

  if (cov.worktreeDeleted) {
    blindSpots.push('target_worktree_deleted_using_main_repo_fallback')
  }

  if (Array.isArray(cov.failedRunFetchIds) && cov.failedRunFetchIds.length > 0) {
    score -= Math.min(18, cov.failedRunFetchIds.length * 6)
    const sample = cov.failedRunFetchIds.slice(0, 4).join(',')
    const more = cov.failedRunFetchIds.length > 4 ? ',...' : ''
    blindSpots.push(`run_deep_fetch_failed:${cov.failedRunFetchIds.length}/${cov.runsSelected || cov.failedRunFetchIds.length}(${sample}${more})`)
  }

  if (cov.invalidTimestampDrops && typeof cov.invalidTimestampDrops === 'object') {
    const parts = Object.entries(cov.invalidTimestampDrops)
      .filter(([, n]) => typeof n === 'number' && n > 0)
      .map(([k, n]) => `${k}=${n}`)
    if (parts.length) {
      blindSpots.push(`invalid_timestamp_excluded:${parts.join(',')}`)
    }
  }

  const finalScore = clampScore(score)
  const level = finalScore >= 80 ? 'High' : finalScore >= 55 ? 'Medium' : 'Low'
  return { level, score: finalScore, blindSpots }
}

function weightedAverage(items, valueFn, weightFn) {
  let wSum = 0
  let vSum = 0
  for (const item of items) {
    const v = valueFn(item)
    if (v === null || v === undefined || !Number.isFinite(v)) continue
    const w = weightFn(item)
    wSum += w
    vSum += v * w
  }
  return wSum > 0 ? Math.round(vSum / wSum) : null
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null
  const idx = Math.max(0, Math.min(sortedNums.length - 1, Math.floor((sortedNums.length - 1) * p)))
  return sortedNums[idx]
}

function summarizeCohort(scoredUnits) {
  if (!scoredUnits.length) {
    return { count: 0, score: null, p25Score: null, minScore: null, worstUnit: null, dimensions: { rework: null, context: null, efficiency: null, flow: null, roi: null } }
  }
  const weightFn = u => Math.max(1, Math.log10(Math.max(10_000, u.rawMetrics.totalTokens || 0)) + (u.rawMetrics.dispatchCount || 1))
  const scores = scoredUnits.map(u => u.score).sort((a, b) => a - b)
  const worst = [...scoredUnits].sort((a, b) => a.score - b.score || b.rawMetrics.totalTokens - a.rawMetrics.totalTokens)[0]
  const dimensions = {}
  for (const k of Object.keys(DIMENSION_WEIGHTS)) {
    dimensions[k] = weightedAverage(scoredUnits, u => u.dimensions[k], weightFn)
  }
  return {
    count: scoredUnits.length,
    score: weightedAverage(scoredUnits, u => u.score, weightFn),
    p25Score: percentile(scores, 0.25),
    minScore: scores[0],
    worstUnit: { id: worst.id, label: worst.label, score: worst.score, cohort: worst.cohort },
    dimensions
  }
}

/**
 * Aggregates scored units into cohorts, compares against prior ledger entries,
 * and computes alert triggers (exit code 0 healthy / 2 alert).
 */
export function aggregateEvaluation({
  target = {},
  units = [],
  priorLedgerEntries = [],
  coverageInput = {},
  skillsLock = null,
  gitSummary = null,
  ghSummary = null,
  jskSummary = null,
  nowIso = new Date().toISOString()
}) {
  const scored = units.map(scoreUnit)
  const flowUnits = scored.filter(u => u.cohort === 'run')
  const standaloneUnits = scored.filter(u => u.cohort === 'session' && !u.isTrivial)
  const trivialUnits = scored.filter(u => u.cohort === 'session' && u.isTrivial)
  const engineeringUnits = [...flowUnits, ...standaloneUnits]

  const flowCohort = summarizeCohort(flowUnits)
  const standaloneCohort = summarizeCohort(standaloneUnits)
  const primaryCohort = flowCohort.count > 0 ? flowCohort : standaloneCohort
  const primaryScore = primaryCohort.score

  const overallWorst = [...engineeringUnits].sort((a, b) => a.score - b.score)[0] || null

  const anomalyMap = new Map()
  const endorsementMap = new Map()
  const unitBlindSpots = new Set()

  const sevRank = SEV_RANK
  for (const u of engineeringUnits) {
    for (const bs of u.blindSpots) unitBlindSpots.add(bs)
    for (const a of u.anomalies) {
      const prev = anomalyMap.get(a.code)
      if (!prev) {
        anomalyMap.set(a.code, { ...a, count: 1, evidence: [...a.evidence] })
      } else {
        prev.count++
        if ((sevRank[a.severity] ?? 99) < (sevRank[prev.severity] ?? 99)) {
          prev.severity = a.severity
          prev.dimension = a.dimension
          prev.suggestedBucket = a.suggestedBucket
          prev.title = a.title
          prev.detail = a.detail
        }
        for (const e of a.evidence) if (prev.evidence.length < 6 && !prev.evidence.includes(e)) prev.evidence.push(e)
      }
    }
    for (const e of u.positiveEndorsements) {
      const prev = endorsementMap.get(e.code)
      if (!prev) endorsementMap.set(e.code, { ...e, count: 1, evidence: [...e.evidence] })
      else {
        prev.count++
        for (const id of e.evidence) if (prev.evidence.length < 6 && !prev.evidence.includes(id)) prev.evidence.push(id)
      }
    }
  }

  // Trend & recurrence vs comparable independent prior ledger entries sharing the same formulaVersion
  const compatiblePrior = filterComparablePriorEntries(target, priorLedgerEntries)
  const recentPrior = compatiblePrior.slice(-5)
  const priorScores = recentPrior.map(e => optNum(e.primaryScore)).filter(v => v !== null)
  const rollingBaseline = priorScores.length
    ? Math.round(priorScores.reduce((s, v) => s + v, 0) / priorScores.length)
    : null
  const deltaVsBaseline = primaryScore !== null && rollingBaseline !== null ? primaryScore - rollingBaseline : null

  const byVersion = {}
  for (const entry of compatiblePrior) {
    const hash = entry.skillsLockHash || 'unknown'
    if (!byVersion[hash]) byVersion[hash] = { runs: 0, scoreSum: 0, scoredRuns: 0 }
    byVersion[hash].runs++
    if (typeof entry.primaryScore === 'number') {
      byVersion[hash].scoreSum += entry.primaryScore
      byVersion[hash].scoredRuns++
    }
  }
  const versionSummary = Object.entries(byVersion).map(([hash, v]) => ({
    skillsLockHash: hash,
    entries: v.runs,
    avgScore: v.scoredRuns ? Math.round(v.scoreSum / v.scoredRuns) : null
  }))

  const anomalies = [...anomalyMap.values()].map(a => {
    const priorHits = recentPrior.filter(e => Array.isArray(e.anomalyCodes) && e.anomalyCodes.includes(a.code)).length
    return { ...a, recurrence: priorHits + 1 }
  }).sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || b.recurrence - a.recurrence || b.count - a.count)

  const positiveEndorsements = [...endorsementMap.values()].sort((a, b) => b.count - a.count)

  // Confidence badge
  const confidence = computeConfidence(coverageInput)
  for (const bs of unitBlindSpots) {
    if (confidence.blindSpots.length < 16 && !confidence.blindSpots.includes(bs)) {
      confidence.blindSpots.push(bs)
    }
  }

  // Alert evaluation
  const reasons = []
  if (primaryScore !== null && primaryScore < 75) reasons.push(`primary_score_below_75:${primaryScore}`)
  if (deltaVsBaseline !== null && deltaVsBaseline <= -8) reasons.push(`score_drop_vs_baseline:${deltaVsBaseline}`)
  if (overallWorst && overallWorst.score < 60) reasons.push(`crash_unit_below_60:${overallWorst.id}=${overallWorst.score}`)
  const p0s = anomalies.filter(a => a.severity === 'P0')
  if (p0s.length) reasons.push(`p0_anomalies:${p0s.map(a => a.code).join(',')}`)
  const recurring = anomalies.filter(a => a.recurrence >= 2)
  if (recurring.length) reasons.push(`recurring_anomalies:${recurring.map(a => `${a.code}(${a.recurrence}x)`).join(',')}`)

  const alert = {
    triggered: reasons.length > 0,
    exitCode: reasons.length > 0 ? 2 : 0,
    reasons,
    legacyCompatibilityOnly: true,
    note: 'Legacy v1 compatibility alert (75/60/-8); never applies to v2.0.0 scores.'
  }

  return {
    generatedAt: nowIso,
    formulaVersion: LEGACY_FORMULA_VERSION,
    isLegacy: true,
    target,
    skillsLock,
    primaryScore,
    flowCohort,
    standaloneCohort,
    excludedTrivialCount: trivialUnits.length,
    confidence,
    trend: {
      priorEntryCount: compatiblePrior.length,
      rollingBaseline,
      deltaVsBaseline,
      byVersion: versionSummary
    },
    alert,
    anomalies,
    positiveEndorsements,
    jskSummary,
    gitSummary,
    ghSummary,
    units: engineeringUnits.sort((a, b) => a.score - b.score || b.rawMetrics.totalTokens - a.rawMetrics.totalTokens)
  }
}

export function renderMarkdownReport(ev) {
  const fmtDim = v => (v === null || v === undefined ? 'N/A' : String(v))
  const t = ev.target || {}
  const winLabel = t.windowLabel || t.range || '7d'
  const scopeDesc = t.runId
    ? `run:${t.runId}`
    : t.worktree
      ? `worktree:${t.worktree}${t.windowLabel ? ` (${t.windowLabel})` : ''}`
      : `project:${t.project || 'unknown'} (${winLabel})`
  const lockHash = ev.skillsLock?.primaryHash ? ev.skillsLock.primaryHash.slice(0, 12) : 'unknown'
  const deltaStr = ev.trend.deltaVsBaseline === null
    ? '首次基线'
    : `${ev.trend.deltaVsBaseline >= 0 ? '+' : ''}${ev.trend.deltaVsBaseline}（对比前 ${Math.min(5, ev.trend.priorEntryCount)} 期均值 ${ev.trend.rollingBaseline}）`

  const lines = [
    `# /jsk-retro Flow 健康度复盘 · ${scopeDesc}（Legacy v1 兼容口径）`,
    '',
    `- 生成时间：${ev.generatedAt} · 公式版本：\`v${ev.formulaVersion}\`（历史兼容，非 v2.0.0） · \`skills-lock\`：\`${lockHash}\``,
    ...(t.windowStart || t.windowEnd ? [`- 评估时间窗：\`${winLabel}\`（\`${t.windowStart || '—'}\` ~ \`${t.windowEnd || '—'}\`）`] : []),
    `- 告警状态：${ev.alert.triggered ? `**ALERT (exit 2)** — ${ev.alert.reasons.join('；')}` : 'HEALTHY (exit 0)'}`,
    `- 证据置信度：**${ev.confidence.level} (${ev.confidence.score}/100)**（独立指标，不计入健康分）`,
    ...((ev.gitSummary?.available || ev.ghSummary?.available) ? [[
      '- 窗口 Git/PR：',
      ev.gitSummary?.available
        ? `commits=${ev.gitSummary.commitsCount} (+${ev.gitSummary.insertions}/-${ev.gitSummary.deletions}, ${ev.gitSummary.filesChanged} files)`
        : 'git=N/A',
      ' · ',
      ev.ghSummary?.available
        ? `PR=${ev.ghSummary.prCount} (merged=${ev.ghSummary.mergedCount ?? 0})`
        : 'PR=N/A'
    ].join('')] : []),
    '',
    '## 总览与分群对照',
    '',
    '| 群组 | 单元数 | 投入加权分 | P25 | 最低分（最差单元） | 返工 | 上下文 | 时效 | Flow | ROI |',
    '| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |',
    `| **jsk 编排 Run 主群** | ${ev.flowCohort.count} | ${fmtDim(ev.flowCohort.score)} | ${fmtDim(ev.flowCohort.p25Score)} | ${ev.flowCohort.worstUnit ? `${ev.flowCohort.minScore} (${ev.flowCohort.worstUnit.id})` : '—'} | ${fmtDim(ev.flowCohort.dimensions.rework)} | ${fmtDim(ev.flowCohort.dimensions.context)} | ${fmtDim(ev.flowCohort.dimensions.efficiency)} | ${fmtDim(ev.flowCohort.dimensions.flow)} | ${fmtDim(ev.flowCohort.dimensions.roi)} |`,
    `| 非编排独立会话对照 | ${ev.standaloneCohort.count} | ${fmtDim(ev.standaloneCohort.score)} | ${fmtDim(ev.standaloneCohort.p25Score)} | ${ev.standaloneCohort.worstUnit ? `${ev.standaloneCohort.minScore} (${ev.standaloneCohort.worstUnit.id})` : '—'} | ${fmtDim(ev.standaloneCohort.dimensions.rework)} | ${fmtDim(ev.standaloneCohort.dimensions.context)} | ${fmtDim(ev.standaloneCohort.dimensions.efficiency)} | ${fmtDim(ev.standaloneCohort.dimensions.flow)} | ${fmtDim(ev.standaloneCohort.dimensions.roi)} |`,
    '',
    `- 跨期趋势：${deltaStr} · 已过滤轻问答会话：${ev.excludedTrivialCount} 个`,
    ''
  ]

  if (ev.positiveEndorsements.length) {
    lines.push('## agent-kit 正向背书', '')
    for (const e of ev.positiveEndorsements.slice(0, 8)) {
      lines.push(`- **${e.title}**（${e.count}x）：${e.detail} · 证据：\`${e.evidence.slice(0, 3).join(', ')}\``)
    }
    lines.push('')
  }

  lines.push('## 确定性异常清单（供 Layer 2 根因抽象）', '')
  if (!ev.anomalies.length) {
    lines.push('- 未命中确定性异常签名。', '')
  } else {
    for (const a of ev.anomalies.slice(0, 12)) {
      const rec = a.recurrence >= 2 ? ` · **跨期复发 ${a.recurrence}x**` : ''
      const evIds = a.evidence.slice(0, 3).map(id => `\`${id}\``).join(', ')
      lines.push(`- **[${a.severity}] \`${a.code}\`**（${DIMENSION_LABELS[a.dimension] || a.dimension} · 命中 ${a.count} 单元${rec}）→ 建议归属：${a.suggestedBucket}`)
      lines.push(`  - 现象：${a.detail}`)
      lines.push(`  - 证据：${evIds || '—'}`)
    }
    lines.push('')
  }

  const worstUnits = ev.units.slice(0, 5)
  if (worstUnits.length) {
    lines.push('## 低分/高消耗单元明细（Top 5）', '')
    lines.push('| 单元 | 群组 | 总分 | Tokens | 返工 | 压缩 | 最高扣分项 |', '| --- | --- | ---: | ---: | ---: | ---: | --- |')
    for (const u of worstUnits) {
      const topDed = [...u.deductions].sort((a, b) => b.penalty - a.penalty).slice(0, 2).map(d => `${d.id}(-${d.penalty})`).join(', ') || '—'
      const tokStr = u.rawMetrics.totalTokens >= 1_000_000 ? `${round1(u.rawMetrics.totalTokens / 1_000_000)}M` : `${Math.round(u.rawMetrics.totalTokens / 1000)}k`
      lines.push(`| \`${u.id}\` | ${u.cohort} | ${u.score} | ${tokStr} | ${u.rawMetrics.reworkTotal} | ${u.rawMetrics.compactionCount} | ${topDed} |`)
    }
    lines.push('')
  }

  if (ev.confidence.blindSpots.length) {
    lines.push('## 数据盲区（Blind Spots）', '')
    for (const bs of ev.confidence.blindSpots) lines.push(`- \`${bs}\``)
    lines.push('')
  }

  lines.push(
    '## Layer 2 深度归因与落点建议（待 LLM 补充）',
    '',
    '> 仅基于上述确定性硬证据与 Top-3 异常按需深挖；**严禁篡改硬分与置信度**。逐条输出「症状 → 直接诱因 → 机制根因 → 正向/反事实背书 → 归属桶（6 类）→ Retro-to-Guard 分级」。',
    ''
  )

  return lines.join('\n')
}

// === JSK-RETRO V2 PURE ENGINE START ===

export const DEFAULT_PROXY_GAP_MS = 120_000
export const PROXY_SENSITIVITY_GAPS_MS = Object.freeze([60_000, 120_000, 300_000])

export const PHASE_PRIORITY = Object.freeze([
  'wait',
  'plan',
  'sync',
  'hand',
  'fix',
  'review',
  'init',
  'test',
  'other'
])

export const V2_DIMENSIONS = Object.freeze([
  Object.freeze({ id: 'firstPassQuality', label: '首次质量与返修', weight: 25, metricIds: Object.freeze(['M01', 'M02', 'M03']) }),
  Object.freeze({ id: 'deliveryAssurance', label: '交付保障', weight: 20, metricIds: Object.freeze(['M04', 'M05']) }),
  Object.freeze({ id: 'executionEfficiency', label: '执行效率', weight: 25, metricIds: Object.freeze(['M06', 'M07']) }),
  Object.freeze({ id: 'orchestrationQuality', label: '编排质量', weight: 15, metricIds: Object.freeze(['M08', 'M09']) }),
  Object.freeze({ id: 'ownerBurden', label: 'Owner 负担', weight: 15, metricIds: Object.freeze(['M10']) })
])

export const V2_METRICS = Object.freeze([
  Object.freeze({ id: 'M01', dimension: 'firstPassQuality', label: '首审通过', weight: 10 }),
  Object.freeze({ id: 'M02', dimension: 'firstPassQuality', label: '首修关闭原阻塞', weight: 8 }),
  Object.freeze({ id: 'M03', dimension: 'firstPassQuality', label: '二审通过', weight: 7 }),
  Object.freeze({ id: 'M04', dimension: 'deliveryAssurance', label: '独审与合入同树', weight: 10 }),
  Object.freeze({ id: 'M05', dimension: 'deliveryAssurance', label: '门禁与合入同树', weight: 10 }),
  Object.freeze({ id: 'M06', dimension: 'executionEfficiency', label: '首版新增 token 占比', weight: 12.5 }),
  Object.freeze({ id: 'M07', dimension: 'executionEfficiency', label: '首版代理工时占比', weight: 12.5 }),
  Object.freeze({ id: 'M08', dimension: 'orchestrationQuality', label: '协调连续性', weight: 7.5 }),
  Object.freeze({ id: 'M09', dimension: 'orchestrationQuality', label: '末轮独审凭证', weight: 7.5 }),
  Object.freeze({ id: 'M10', dimension: 'ownerBurden', label: '追加介入折算', weight: 15 })
])

const V2_PHASE_RANK = Object.freeze(
  PHASE_PRIORITY.reduce((acc, name, idx) => { acc[name] = idx; return acc }, {})
)
const V2_APPROVE_VERDICTS = new Set(['APPROVE', 'APPROVE_WITH_NOTES'])
const V2_REJECT_VERDICTS = new Set(['REQUEST_CHANGES', 'INCOMPLETE'])
const V2_EXCLUDED_OWNER_KINDS = new Set([
  'routine_merge',
  'initial_brief',
  'machine_receipt',
  'template_forward',
  'status_query'
])
const V2_DISRUPTING_CHAIN_KINDS = new Set([
  'cross_run',
  'wrong_env',
  'false_guard_block',
  'interrupt_reattach',
  'interrupted'
])
const V2_SUBSTANTIVE_ROUND_KINDS = new Set([
  'substantive',
  'ci_fix',
  'test_fix',
  'feature_fix',
  'bugfix',
  'hotfix',
  'rework'
])

function v2Round1(value) {
  return Math.round(value * 10) / 10
}

function v2FiniteNum(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function v2ParseMs(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim()
    if (/^-?\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s)
      return Number.isFinite(n) ? n : null
    }
    const t = Date.parse(s)
    return Number.isFinite(t) ? t : null
  }
  return null
}

function v2NormSha(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  return s && /^[0-9a-f]{40}$/.test(s) ? s : null
}

function v2MergeIntervals(intervals) {
  const valid = intervals
    .filter(iv => Array.isArray(iv) && iv.length === 2 && Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] > iv[0])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = []
  for (const [s, e] of valid) {
    const last = merged[merged.length - 1]
    if (!last || s > last[1]) merged.push([s, e])
    else if (e > last[1]) last[1] = e
  }
  return merged
}

function v2RequestDedupeKey(req, tsMs) {
  if (req?.requestId !== undefined && req?.requestId !== null && String(req.requestId).trim() !== '') {
    return `id:${String(req.requestId).trim()}`
  }
  const sid = String(req?.sessionId || '')
  const model = String(req?.model || '')
  const inTok = v2FiniteNum(req?.inputTokens) ?? 0
  const outTok = v2FiniteNum(req?.outputTokens) ?? 0
  const cwTok = v2FiniteNum(req?.cacheWriteTokens) ?? 0
  return `fb:${sid}|${tsMs}|${model}|${inTok}|${outTok}|${cwTok}`
}

function v2RequestAddedTokens(req) {
  const explicit = v2FiniteNum(req?.addedTokens)
  const hasBreakdown = v2FiniteNum(req?.inputTokens) !== null || v2FiniteNum(req?.outputTokens) !== null || v2FiniteNum(req?.cacheWriteTokens) !== null
  if (hasBreakdown) {
    // inputTokens excludes cacheRead/cacheWrite; reasoningTokens is already inside outputTokens.
    return (v2FiniteNum(req?.inputTokens) ?? 0) +
      (v2FiniteNum(req?.outputTokens) ?? 0) +
      (v2FiniteNum(req?.cacheWriteTokens) ?? 0)
  }
  return explicit ?? 0
}

function v2DedupeRequests(requests) {
  const seen = new Set()
  const unique = []
  let duplicateCount = 0
  let invalidTimestampCount = 0
  for (const req of Array.isArray(requests) ? requests : []) {
    if (!req || typeof req !== 'object') continue
    const tsMs = v2ParseMs(req.timestampMs ?? req.timestamp ?? req.ts)
    if (tsMs === null) {
      invalidTimestampCount++
      continue
    }
    const key = v2RequestDedupeKey(req, tsMs)
    if (seen.has(key)) {
      duplicateCount++
      continue
    }
    seen.add(key)
    unique.push({ req, tsMs, key })
  }
  return { unique, duplicateCount, invalidTimestampCount }
}

function v2SummarizeTokenBucket(requests) {
  const { unique, duplicateCount, invalidTimestampCount } = v2DedupeRequests(requests)
  let addedTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let inputTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let costSum = 0
  let pricedCount = 0
  let unpricedCount = 0
  const missingPriceModels = new Set()

  for (const { req } of unique) {
    const inTok = v2FiniteNum(req.inputTokens) ?? 0
    const outTok = v2FiniteNum(req.outputTokens) ?? 0
    const cwTok = v2FiniteNum(req.cacheWriteTokens) ?? 0
    const crTok = v2FiniteNum(req.cacheReadTokens) ?? 0
    const rTok = v2FiniteNum(req.reasoningTokens) ?? 0
    inputTokens += inTok
    outputTokens += outTok
    cacheWriteTokens += cwTok
    cacheReadTokens += crTok
    reasoningTokens += rTok
    addedTokens += v2RequestAddedTokens(req)
    const cost = v2FiniteNum(req.estimatedCostUsd)
    if (cost !== null) {
      costSum += cost
      pricedCount++
    } else {
      unpricedCount++
      if (req.model) missingPriceModels.add(String(req.model))
    }
  }

  return {
    requestCount: unique.length,
    duplicateCount,
    invalidTimestampCount,
    inputTokens,
    outputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    reasoningTokens,
    addedTokens,
    totalWithCacheReadTokens: addedTokens + cacheReadTokens,
    estimatedCostUsd: pricedCount > 0 ? costSum : null,
    costStatus: unique.length === 0 ? 'empty' : unpricedCount === 0 ? 'complete' : pricedCount > 0 ? 'partial' : 'unknown',
    pricingCoverage: {
      priced: pricedCount,
      unpriced: unpricedCount,
      total: unique.length,
      pct: unique.length > 0 ? v2Round1((pricedCount / unique.length) * 100) : null
    },
    missingPriceModels: [...missingPriceModels].sort()
  }
}

export function computeProxyHours(requests, { startMs, endMs, gapMs = DEFAULT_PROXY_GAP_MS } = {}) {
  const effectiveGap = Number.isFinite(gapMs) && gapMs > 0 ? gapMs : DEFAULT_PROXY_GAP_MS
  const winStart = v2ParseMs(startMs)
  const winEnd = v2ParseMs(endMs)
  const { unique, duplicateCount, invalidTimestampCount } = v2DedupeRequests(requests)
  const bySession = new Map()
  let missingSessionCount = 0

  for (const item of unique) {
    const sid = typeof item.req.sessionId === 'string' && item.req.sessionId.trim()
      ? item.req.sessionId.trim()
      : null
    if (!sid) {
      missingSessionCount++
      continue
    }
    let list = bySession.get(sid)
    if (!list) {
      list = []
      bySession.set(sid, list)
    }
    list.push(item)
  }

  let totalMs = 0
  let includedCount = 0
  let droppedCount = 0
  let unobservableSessions = 0
  const rawIntervals = []
  const perSession = {}

  for (const [sid, list] of bySession) {
    list.sort((a, b) => a.tsMs - b.tsMs)
    if (list.length <= 1) {
      unobservableSessions++
      perSession[sid] = 0
      continue
    }
    let sessionMs = 0
    for (let i = 1; i < list.length; i++) {
      const prevTs = list[i - 1].tsMs
      const currTs = list[i].tsMs
      const delta = currTs - prevTs
      if (delta <= 0) continue
      const overlapsWindow = (winStart === null || currTs > winStart) && (winEnd === null || prevTs < winEnd)
      // Check the FULL inter-request gap before clipping to [startMs, endMs).
      if (delta > effectiveGap) {
        if (overlapsWindow) droppedCount++
        continue
      }
      const segStart = winStart !== null ? Math.max(prevTs, winStart) : prevTs
      const segEnd = winEnd !== null ? Math.min(currTs, winEnd) : currTs
      if (segEnd > segStart) {
        const dur = segEnd - segStart
        rawIntervals.push([segStart, segEnd])
        sessionMs += dur
        totalMs += dur
        includedCount++
      }
    }
    perSession[sid] = sessionMs
  }

  const intervals = v2MergeIntervals(rawIntervals)
  const unionMs = intervals.reduce((sum, [s, e]) => sum + (e - s), 0)
  return {
    gapMs: effectiveGap,
    totalMs,
    unionMs,
    avgConcurrency: unionMs > 0 ? totalMs / unionMs : 0,
    includedCount,
    droppedCount,
    dedupedCount: unique.length,
    duplicateCount,
    invalidTimestampCount,
    missingSessionCount,
    unobservableSessions,
    sessionCount: bySession.size,
    perSession,
    intervals,
    isEstimate: true
  }
}

export function computeProxySensitivity(requests, opts = {}) {
  const byGapMs = {}
  const items = []
  for (const gapMs of PROXY_SENSITIVITY_GAPS_MS) {
    const res = computeProxyHours(requests, { ...opts, gapMs })
    byGapMs[gapMs] = res
    items.push(res)
  }
  return { byGapMs, items }
}

function v2NormalizePhaseName(raw) {
  const name = String(raw || 'other').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(V2_PHASE_RANK, name) ? name : 'other'
}

function v2DeliveryKey(delivery) {
  const pr = delivery?.prNumber ?? delivery?.pr
  const repo = typeof delivery?.repo === 'string' && delivery.repo.trim() ? delivery.repo.trim() : null
  if (repo && pr !== undefined && pr !== null) return `${repo}#${pr}`
  if (delivery?.key && typeof delivery.key === 'string' && delivery.key.trim()) return delivery.key.trim()
  return `unknown#${pr ?? 'unknown'}`
}

export function splitTimelinePhases(delivery, { windowStartMs, windowEndMs, mode = 'window' } = {}) {
  const winStart = v2ParseMs(windowStartMs)
  const winEnd = v2ParseMs(windowEndMs)
  const deliveryKey = v2DeliveryKey(delivery)
  const rawPhases = Array.isArray(delivery?.phases) ? delivery.phases : []
  const unresolvedWaits = []
  const validRaw = []

  for (const p of rawPhases) {
    if (!p || typeof p !== 'object') continue
    const phase = v2NormalizePhaseName(p.phase ?? p.kind)
    const s = v2ParseMs(p.startMs ?? p.start)
    const e = v2ParseMs(p.endMs ?? p.end)
    if (phase === 'wait' && (p.open === true || e === null)) {
      unresolvedWaits.push({ deliveryKey, startMs: s, label: p.label || null, reason: p.reason || null, ref: p.ref || null })
      continue
    }
    if (s === null || e === null || e <= s) continue
    validRaw.push({
      phase,
      startMs: s,
      endMs: e,
      label: p.label || null,
      reason: p.reason || null,
      ref: p.ref || null
    })
  }

  let rawStart = v2ParseMs(delivery?.startMs ?? delivery?.startedAt)
  let rawEnd = v2ParseMs(delivery?.endMs ?? delivery?.mergedAt)
  if (rawStart === null && validRaw.length) rawStart = Math.min(...validRaw.map(p => p.startMs))
  if (rawEnd === null && validRaw.length) rawEnd = Math.max(...validRaw.map(p => p.endMs))

  const hasSpan = rawStart !== null && rawEnd !== null && rawEnd > rawStart
  const crossWindow = Boolean(hasSpan && winStart !== null && rawStart < winStart)
  const effStart = !hasSpan ? (rawStart ?? null) : (mode === 'window' && winStart !== null ? Math.max(rawStart, winStart) : rawStart)
  const effEnd = !hasSpan ? (rawEnd ?? null) : (mode === 'window' && winEnd !== null ? Math.min(rawEnd, winEnd) : rawEnd)
  const rowDurationMs = effStart !== null && effEnd !== null && effEnd > effStart ? effEnd - effStart : 0

  if (rowDurationMs === 0) {
    return {
      deliveryKey,
      repo: delivery?.repo || null,
      prNumber: delivery?.prNumber ?? delivery?.pr ?? null,
      mode,
      crossWindow,
      rawStartMs: rawStart,
      rawEndMs: rawEnd,
      startMs: effStart,
      endMs: effEnd,
      rowDurationMs: 0,
      segments: [],
      byPhaseMs: {},
      rawCoverageByPhaseMs: {},
      unresolvedWaits
    }
  }

  const clipped = []
  const rawByPhase = {}
  const boundaries = new Set([effStart, effEnd])

  for (const p of validRaw) {
    const cs = Math.max(p.startMs, effStart)
    const ce = Math.min(p.endMs, effEnd)
    if (ce <= cs) continue
    const item = { ...p, startMs: cs, endMs: ce }
    clipped.push(item)
    boundaries.add(cs)
    boundaries.add(ce)
    if (!rawByPhase[p.phase]) rawByPhase[p.phase] = []
    rawByPhase[p.phase].push([cs, ce])
  }

  const sortedBounds = [...boundaries].sort((a, b) => a - b)
  const atomic = []
  for (let i = 1; i < sortedBounds.length; i++) {
    const s = sortedBounds[i - 1]
    const e = sortedBounds[i]
    if (e <= s) continue
    const covering = clipped
      .filter(p => p.startMs <= s && p.endMs >= e)
      .sort((a, b) => V2_PHASE_RANK[a.phase] - V2_PHASE_RANK[b.phase])
    const winner = covering.length ? covering[0].phase : 'other'
    atomic.push({
      deliveryKey,
      phase: winner,
      startMs: s,
      endMs: e,
      durationMs: e - s,
      unlocated: covering.length === 0,
      overlaps: covering.map(c => ({
        phase: c.phase,
        startMs: c.startMs,
        endMs: c.endMs,
        label: c.label,
        reason: c.reason,
        ref: c.ref
      }))
    })
  }

  const overlapKey = list => list.map(o => `${o.phase}:${o.startMs}:${o.endMs}:${o.ref || ''}`).join('|')
  const segments = []
  for (const seg of atomic) {
    const prev = segments[segments.length - 1]
    if (prev && prev.phase === seg.phase && prev.endMs === seg.startMs && prev.unlocated === seg.unlocated && overlapKey(prev.overlaps) === overlapKey(seg.overlaps)) {
      prev.endMs = seg.endMs
      prev.durationMs += seg.durationMs
    } else {
      segments.push(seg)
    }
  }

  const byPhaseMs = {}
  for (const seg of segments) {
    byPhaseMs[seg.phase] = (byPhaseMs[seg.phase] || 0) + seg.durationMs
  }

  const rawCoverageByPhaseMs = {}
  for (const [phase, ivs] of Object.entries(rawByPhase)) {
    rawCoverageByPhaseMs[phase] = v2MergeIntervals(ivs).reduce((sum, [s, e]) => sum + (e - s), 0)
  }

  return {
    deliveryKey,
    repo: delivery?.repo || null,
    prNumber: delivery?.prNumber ?? delivery?.pr ?? null,
    mode,
    crossWindow,
    rawStartMs: rawStart,
    rawEndMs: rawEnd,
    startMs: effStart,
    endMs: effEnd,
    rowDurationMs,
    segments,
    byPhaseMs,
    rawCoverageByPhaseMs,
    unresolvedWaits
  }
}

export function computeWaitConcurrency(timelines) {
  const events = []
  for (const tl of Array.isArray(timelines) ? timelines : []) {
    const deliveryKey = tl?.deliveryKey || v2DeliveryKey(tl)
    for (const seg of Array.isArray(tl?.segments) ? tl.segments : []) {
      if (seg?.phase !== 'wait') continue
      const s = v2ParseMs(seg.startMs)
      const e = v2ParseMs(seg.endMs)
      if (s === null || e === null || e <= s) continue
      const item = {
        deliveryKey,
        startMs: s,
        endMs: e,
        label: seg.overlaps?.find(o => o.phase === 'wait')?.label || null,
        reason: seg.overlaps?.find(o => o.phase === 'wait')?.reason || null,
        ref: seg.overlaps?.find(o => o.phase === 'wait')?.ref || null
      }
      events.push({ t: s, delta: 1, deliveryKey, item })
      events.push({ t: e, delta: -1, deliveryKey, item })
    }
  }

  // Half-open [s, e): process end (-1) strictly before start (+1) at identical timestamps.
  events.sort((a, b) => a.t - b.t || a.delta - b.delta)

  const active = new Map()
  const trajectory = []
  let idx = 0

  while (idx < events.length) {
    const t = events[idx].t
    while (idx < events.length && events[idx].t === t) {
      const ev = events[idx]
      let list = active.get(ev.deliveryKey)
      if (ev.delta < 0) {
        if (list) {
          const pos = list.indexOf(ev.item)
          if (pos >= 0) list.splice(pos, 1)
          if (!list.length) active.delete(ev.deliveryKey)
        }
      } else {
        if (!list) {
          list = []
          active.set(ev.deliveryKey, list)
        }
        list.push(ev.item)
      }
      idx++
    }
    const nextT = idx < events.length ? events[idx].t : null
    if (nextT !== null && nextT > t && active.size > 0) {
      const deliveryKeys = [...active.keys()].sort()
      const items = [...active.values()].flat()
      const prev = trajectory[trajectory.length - 1]
      const sameSet = prev && prev.endMs === t && prev.count === deliveryKeys.length && prev.deliveryKeys.every((k, i) => k === deliveryKeys[i])
      if (sameSet) {
        prev.endMs = nextT
        prev.durationMs += nextT - t
        for (const it of items) if (!prev.items.includes(it)) prev.items.push(it)
      } else {
        trajectory.push({ startMs: t, endMs: nextT, durationMs: nextT - t, count: deliveryKeys.length, deliveryKeys, items })
      }
    }
  }

  const unionMs = trajectory.reduce((sum, seg) => sum + seg.durationMs, 0)
  const peakCount = trajectory.reduce((max, seg) => Math.max(max, seg.count), 0)
  const peaks = peakCount > 0 ? trajectory.filter(seg => seg.count === peakCount) : []
  return { unionMs, peakCount, peaks, trajectory }
}

function v2HasAnyReworkSignal(bucket) {
  if (!bucket || typeof bucket !== 'object') return false
  if (Array.isArray(bucket.requests) && bucket.requests.length > 0) return true
  for (const field of ['addedTokens', 'inputTokens', 'outputTokens', 'cacheWriteTokens', 'proxyMs']) {
    const n = v2FiniteNum(bucket[field])
    if (n !== null && n > 0) return true
  }
  if (bucket.proxyMsByGap && typeof bucket.proxyMsByGap === 'object') {
    for (const v of Object.values(bucket.proxyMsByGap)) {
      const n = v2FiniteNum(v)
      if (n !== null && n > 0) return true
    }
  }
  return false
}

function v2NormalizeOriginalBlocker(b) {
  if (!b || typeof b !== 'object') return null
  const stRaw = typeof b.status === 'string' ? b.status.trim().toLowerCase() : ''
  const status = stRaw || (b.partial === true ? 'partial' : b.closed === true ? 'closed' : b.closed === false ? 'open' : 'pending')
  return {
    id: b.id ?? null,
    ...(b.counterexampleId !== undefined ? { counterexampleId: b.counterexampleId } : {}),
    ...(b.taskId !== undefined ? { taskId: b.taskId } : {}),
    entry: b.entry ?? b.file ?? b.location ?? null,
    condition: b.condition ?? b.repro ?? b.counterexample ?? b.summary ?? null,
    status,
    firstCandidate: b.firstCandidate ?? b.candidateSha ?? b.firstCandidateSha ?? null,
    resolution: b.resolution ?? b.fix ?? null,
    verificationReceipt: b.verificationReceipt ?? b.receipt ?? b.verifiedBy ?? null
  }
}

function v2NormalizeRegression(r, defaultStatus = 'new_regression') {
  if (!r || typeof r !== 'object') {
    return { id: r ?? null, entry: null, condition: null, status: defaultStatus, firstCandidate: null, resolution: null, verificationReceipt: null }
  }
  return {
    id: r.id ?? null,
    ...(r.counterexampleId !== undefined ? { counterexampleId: r.counterexampleId } : {}),
    entry: r.entry ?? r.file ?? r.location ?? null,
    condition: r.condition ?? r.repro ?? r.summary ?? null,
    status: typeof r.status === 'string' && r.status.trim() ? r.status.trim().toLowerCase() : defaultStatus,
    firstCandidate: r.firstCandidate ?? r.candidateSha ?? null,
    resolution: r.resolution ?? r.fix ?? null,
    verificationReceipt: r.verificationReceipt ?? r.receipt ?? r.verifiedBy ?? null
  }
}

function v2NormalizeReviewRound(r, idx) {
  if (!r || typeof r !== 'object') return null
  return {
    round: r.round ?? idx + 1,
    verdict: typeof r.verdict === 'string' ? r.verdict.trim().toUpperCase() : (r.verdict ?? null),
    candidateSha: v2NormSha(r.candidateSha) ?? r.candidateSha ?? null,
    candidateTreeSha: v2NormSha(r.candidateTreeSha ?? r.treeSha) ?? r.candidateTreeSha ?? r.treeSha ?? null,
    receipt: r.receipt ?? r.verificationReceipt ?? null,
    closedBlockerIds: Array.isArray(r.closedBlockerIds) ? [...r.closedBlockerIds] : [],
    newRegressionIds: Array.isArray(r.newRegressionIds) ? [...r.newRegressionIds] : []
  }
}

function v2NormalizePostReviewDelta(delta) {
  if (!delta || typeof delta !== 'object') return null
  return {
    kind: typeof delta.kind === 'string' && delta.kind.trim() ? delta.kind.trim().toLowerCase() : null,
    filesChanged: v2FiniteNum(delta.filesChanged),
    insertions: v2FiniteNum(delta.insertions),
    deletions: v2FiniteNum(delta.deletions),
    summary: delta.summary ?? null,
    verifier: delta.verifier ?? null,
    receipt: delta.receipt ?? delta.verificationReceipt ?? null,
    exception: delta.exception ?? null
  }
}

function v2NormalizeReworkChain(c) {
  if (!c || typeof c !== 'object') return null
  return {
    kind: typeof c.kind === 'string' && c.kind.trim() ? c.kind.trim().toLowerCase() : null,
    role: c.role ?? null,
    sessionId: c.sessionId ?? null,
    dispatchId: c.dispatchId ?? null,
    status: typeof c.status === 'string' && c.status.trim() ? c.status.trim().toLowerCase() : null,
    receipt: c.receipt ?? c.verificationReceipt ?? null,
    successor: c.successor ?? null
  }
}

function v2GetRawReworkChains(delivery) {
  if (Array.isArray(delivery?.reworkChains)) return delivery.reworkChains
  if (Array.isArray(delivery?.review?.reworkChains)) return delivery.review.reworkChains
  if (Array.isArray(delivery?.chain?.reworkChains)) return delivery.chain.reworkChains
  return []
}

function v2ResolveM01Status(review) {
  const taskVerdicts = Array.isArray(review?.firstTaskVerdicts) && review.firstTaskVerdicts.length ? review.firstTaskVerdicts : null
  if (taskVerdicts) {
    const norm = taskVerdicts.map(v => String(v || '').trim().toUpperCase())
    if (norm.some(v => !V2_APPROVE_VERDICTS.has(v) && !V2_REJECT_VERDICTS.has(v))) return 'pending'
    return norm.every(v => V2_APPROVE_VERDICTS.has(v)) ? 'pass' : 'fail'
  }
  if (typeof review?.firstVerdict === 'string') {
    const v = review.firstVerdict.trim().toUpperCase()
    if (V2_APPROVE_VERDICTS.has(v)) return 'pass'
    if (V2_REJECT_VERDICTS.has(v)) return 'fail'
  }
  return 'pending'
}

export function v2DetectSubstantiveRevision(delivery, m01Status) {
  const review = delivery?.review || {}
  const effort = delivery?.effort || {}
  const effectiveM01 = m01Status !== undefined ? m01Status : v2ResolveM01Status(review)
  const lastRoundKind = typeof review.lastRoundKind === 'string'
    ? review.lastRoundKind.trim().toLowerCase()
    : null
  const isSubstantiveRoundKind = Boolean(lastRoundKind && V2_SUBSTANTIVE_ROUND_KINDS.has(lastRoundKind))
  const postReviewDelta = v2NormalizePostReviewDelta(review.postReviewDelta)
  const postReviewDeltaKind = postReviewDelta?.kind || null
  const reviewRounds = Array.isArray(review.reviewRounds) ? review.reviewRounds.filter(r => r && typeof r === 'object') : []
  const reworkChains = v2GetRawReworkChains(delivery).filter(c => {
    if (!c || typeof c !== 'object') return false
    const ck = typeof c.kind === 'string' ? c.kind.trim().toLowerCase() : ''
    return ck !== 'same_tree_rerun'
  })
  return Boolean(
    effort.hasRework === true ||
    effort.unquantifiableRework ||
    effectiveM01 === 'fail' ||
    isSubstantiveRoundKind ||
    reviewRounds.length > 1 ||
    v2HasAnyReworkSignal(effort.rework) ||
    postReviewDeltaKind === 'substantive' ||
    reworkChains.length > 0
  )
}

function v2ResolveEffortBucket(bucket, gapMs) {
  if (!bucket || typeof bucket !== 'object') {
    return { addedTokens: null, cacheReadTokens: null, reasoningTokens: null, proxyMs: null, hasRequests: false, proxyUnobservable: false, costSummary: null }
  }
  const hasReqs = Array.isArray(bucket.requests)
  let addedTokens = null
  let cacheReadTokens = null
  let reasoningTokens = null
  let costSummary = null
  if (hasReqs && bucket.requests.length > 0) {
    const tok = v2SummarizeTokenBucket(bucket.requests)
    addedTokens = tok.addedTokens
    cacheReadTokens = tok.cacheReadTokens
    reasoningTokens = tok.reasoningTokens
    costSummary = tok
  } else {
    const hasBreakdown = v2FiniteNum(bucket.inputTokens) !== null || v2FiniteNum(bucket.outputTokens) !== null || v2FiniteNum(bucket.cacheWriteTokens) !== null
    if (hasBreakdown) {
      addedTokens = (v2FiniteNum(bucket.inputTokens) ?? 0) + (v2FiniteNum(bucket.outputTokens) ?? 0) + (v2FiniteNum(bucket.cacheWriteTokens) ?? 0)
      cacheReadTokens = v2FiniteNum(bucket.cacheReadTokens) ?? 0
      reasoningTokens = v2FiniteNum(bucket.reasoningTokens) ?? 0
    } else if (v2FiniteNum(bucket.addedTokens) !== null) {
      addedTokens = v2FiniteNum(bucket.addedTokens)
      cacheReadTokens = v2FiniteNum(bucket.cacheReadTokens) ?? 0
      reasoningTokens = v2FiniteNum(bucket.reasoningTokens) ?? 0
    }
  }

  let proxyMs = null
  let proxyUnobservable = false
  if (hasReqs && bucket.requests.length > 0) {
    const ph = computeProxyHours(bucket.requests, { gapMs })
    if (ph.includedCount > 0 && ph.totalMs > 0) {
      proxyMs = ph.totalMs
    } else {
      proxyMs = null
      proxyUnobservable = true
    }
  } else if (bucket.proxyMsByGap && v2FiniteNum(bucket.proxyMsByGap[gapMs]) !== null) {
    proxyMs = v2FiniteNum(bucket.proxyMsByGap[gapMs])
  } else if (v2FiniteNum(bucket.proxyMs) !== null) {
    proxyMs = v2FiniteNum(bucket.proxyMs)
  }

  return { addedTokens, cacheReadTokens, reasoningTokens, proxyMs, hasRequests: hasReqs, proxyUnobservable, costSummary }
}

function v2EvaluateDelivery(delivery, gapMs) {
  const key = v2DeliveryKey(delivery)
  const repo = typeof delivery?.repo === 'string' && delivery.repo.trim() ? delivery.repo.trim() : null
  const prNumber = delivery?.prNumber ?? delivery?.pr ?? null
  const mergeTreeSha = v2NormSha(delivery?.mergeTreeSha)
  const mergeCommitSha = v2NormSha(delivery?.mergeCommitSha)
  const review = delivery?.review || {}
  const gate = delivery?.mergeGate || {}
  const chain = delivery?.chain || null
  const owner = delivery?.owner || null
  const effort = delivery?.effort || {}
  const exclusionReasons = []

  if (!repo || prNumber === null || prNumber === undefined) exclusionReasons.push('missing_repo_identity')

  // M01: First formal independent review
  const m01Status = v2ResolveM01Status(review)
  if (m01Status === 'pending') exclusionReasons.push('missing_m01_first_review')

  // M02: First fix closes original blocking counterexamples
  let m02Status = 'pending'
  let m02Closed = 0
  let m02Total = 0
  const m02Breakdown = { closed: 0, open: 0, partial: 0, reopened: 0, newRegressions: 0, preExisting: 0, sameTreeReruns: 0 }
  const originalBlockers = []
  const newRegressions = Array.isArray(review.newRegressions) ? review.newRegressions.map(r => v2NormalizeRegression(r, 'new_regression')) : []
  const preExisting = Array.isArray(review.preExisting) ? review.preExisting.map(r => v2NormalizeRegression(r, 'pre_existing')) : []
  const sameTreeReruns = Array.isArray(review.sameTreeReruns) ? [...review.sameTreeReruns] : []
  const reviewRounds = Array.isArray(review.reviewRounds) ? review.reviewRounds.map((r, i) => v2NormalizeReviewRound(r, i)).filter(Boolean) : []
  const postReviewDelta = v2NormalizePostReviewDelta(review.postReviewDelta)
  const postReviewDeltaKind = postReviewDelta?.kind || null
  const hasUnknownPostReviewDelta = Boolean(
    review.postReviewDelta &&
    typeof review.postReviewDelta === 'object' &&
    (!postReviewDeltaKind || postReviewDeltaKind === 'unknown' || postReviewDeltaKind === 'pending')
  )
  const reworkChains = v2GetRawReworkChains(delivery).map(v2NormalizeReworkChain).filter(Boolean)
  m02Breakdown.sameTreeReruns = sameTreeReruns.length

  if (Array.isArray(review.originalBlockers)) {
    const seen = new Set()
    for (const b of review.originalBlockers) {
      if (!b || typeof b !== 'object') continue
      const st = String(b.status || '').trim().toLowerCase()
      if (st === 'new_regression') {
        newRegressions.push(v2NormalizeRegression(b, 'new_regression'))
        continue
      }
      if (st === 'pre_existing') {
        preExisting.push(v2NormalizeRegression(b, 'pre_existing'))
        continue
      }
      const norm = v2NormalizeOriginalBlocker(b)
      const dedupeId = norm.counterexampleId
        ? `ce:${String(norm.counterexampleId).trim()}`
        : `${norm.taskId || ''}:${String(norm.id || '').trim()}`
      if (dedupeId && dedupeId !== ':' && seen.has(dedupeId)) continue
      if (dedupeId && dedupeId !== ':') seen.add(dedupeId)
      originalBlockers.push(norm)
    }
  }

  if (m01Status === 'pass') {
    m02Status = 'not_applicable'
  } else if (m01Status === 'fail') {
    if (Array.isArray(review.originalBlockers)) {
      let hasPending = review.originalBlockers.some(b => !b || typeof b !== 'object')
      for (const norm of originalBlockers) {
        const st = norm.status
        if (st === 'closed') {
          m02Closed++
          m02Total++
          m02Breakdown.closed++
        } else if (st === 'partial') {
          m02Total++
          m02Breakdown.partial++
        } else if (st === 'reopened') {
          m02Total++
          m02Breakdown.reopened++
        } else if (st === 'open') {
          m02Total++
          m02Breakdown.open++
        } else {
          hasPending = true
        }
      }
      if (!hasPending && m02Total > 0) m02Status = 'scored'
      else m02Status = 'pending'
    } else if (v2FiniteNum(review.m02TotalCount) !== null && v2FiniteNum(review.m02TotalCount) > 0 && v2FiniteNum(review.m02ClosedCount) !== null) {
      m02Total = review.m02TotalCount
      m02Closed = Math.max(0, Math.min(m02Total, review.m02ClosedCount))
      m02Breakdown.closed = m02Closed
      m02Breakdown.open = m02Total - m02Closed
      m02Status = 'scored'
    }
    if (m02Status === 'pending') exclusionReasons.push('missing_m02_verification')
  }
  m02Breakdown.newRegressions = newRegressions.length
  m02Breakdown.preExisting = preExisting.length

  // M03: Second review pass
  let m03Status = 'pending'
  if (m01Status === 'pass') {
    m03Status = 'not_applicable'
  } else if (m01Status === 'fail' && typeof review.secondVerdict === 'string') {
    const v = review.secondVerdict.trim().toUpperCase()
    if (V2_APPROVE_VERDICTS.has(v)) m03Status = 'pass'
    else if (V2_REJECT_VERDICTS.has(v)) m03Status = 'fail'
  }
  if (m01Status === 'fail' && m03Status === 'pending') exclusionReasons.push('missing_m03_second_review')

  // M04: Independent review candidate tree === merge tree
  const reviewTreeSha = v2NormSha(review.reviewTreeSha)
  const reviewKind = review.reviewKind || null
  let m04Status = 'pending'
  if (reviewTreeSha && mergeTreeSha) {
    m04Status = reviewTreeSha === mergeTreeSha ? 'pass' : 'fail'
  }
  if (m04Status === 'pending') exclusionReasons.push('missing_m04_tree')

  // M05: Merge Gate PASS tree === merge tree (only verifiable final PASS tree may score pass/fail)
  const gateStatus = typeof gate.status === 'string' ? gate.status.trim().toLowerCase() : null
  const gateOnlyCiOrText = Boolean(gate.onlyCiGreen || gate.onlyPassText || gateStatus === 'ci_only')
  const rawPassTree = Object.prototype.hasOwnProperty.call(gate, 'passTreeSha') ? gate.passTreeSha : gate.treeSha
  const passTreeSha = gateStatus === 'pass' && !gateOnlyCiOrText ? v2NormSha(rawPassTree) : null
  let m05Status = 'pending'
  if (!gateOnlyCiOrText && gateStatus === 'pass' && passTreeSha && mergeTreeSha) {
    m05Status = passTreeSha === mergeTreeSha ? 'pass' : 'fail'
  }
  if (m05Status === 'pending') exclusionReasons.push('missing_m05_gate_tree')

  // M06 & M07: Direct effort (initial + rework); aggregate ALL revision signals before allowing zero rework
  const hasSubstantiveRevision = v2DetectSubstantiveRevision(delivery, m01Status)
  const initialEffort = v2ResolveEffortBucket(effort.initial, gapMs)
  const reworkEffort = effort.rework
    ? v2ResolveEffortBucket(effort.rework, gapMs)
    : (hasSubstantiveRevision ? null : { addedTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, proxyMs: 0, hasRequests: false, proxyUnobservable: false })

  const m06InitTok = initialEffort.addedTokens
  const m06ReworkTok = reworkEffort ? reworkEffort.addedTokens : null
  let m06Status = 'pending'
  if (effort.unquantifiableRework || effort.mixedSessionUnresolved) {
    exclusionReasons.push(effort.unquantifiableRework ? 'unquantifiable_rework_effort' : 'mixed_session_unresolved')
  } else if (m06InitTok !== null && m06ReworkTok !== null && (m06InitTok + m06ReworkTok) > 0) {
    m06Status = 'scored'
  } else {
    exclusionReasons.push('missing_m06_tokens')
  }

  const m07InitMs = initialEffort.proxyMs
  const m07ReworkMs = reworkEffort ? reworkEffort.proxyMs : null
  let m07Status = 'pending'
  if (effort.unquantifiableRework || effort.mixedSessionUnresolved) {
    // Reason already recorded above.
  } else if (m07InitMs !== null && m07ReworkMs !== null && (m07InitMs + m07ReworkMs) > 0) {
    m07Status = 'scored'
  } else {
    exclusionReasons.push('missing_m07_proxy_hours')
    if (reworkEffort?.proxyUnobservable) exclusionReasons.push('unobservable_rework_proxy_hours')
  }

  // M08: Orchestration continuity
  let m08Status = 'pending'
  const chainIssues = Array.isArray(chain?.issues) ? chain.issues : []
  const hasDisruptingIssue = chainIssues.some(i => V2_DISRUPTING_CHAIN_KINDS.has(String(i?.kind || '').toLowerCase()))
  if (chain && chain.reviewed !== false) {
    const cs = String(chain.status || '').trim().toLowerCase()
    if (cs === 'disrupted' || hasDisruptingIssue) m08Status = 'fail'
    else if (cs === 'continuous') m08Status = 'pass'
  }
  if (m08Status === 'pending') exclusionReasons.push('missing_m08_chain')

  // M09: Last-round independent review receipt (unique range exception: pending_receipt)
  const receipt = typeof review.lastReviewReceipt === 'string' ? review.lastReviewReceipt.trim().toLowerCase() : null
  const lastRoundKind = typeof review.lastRoundKind === 'string'
    ? review.lastRoundKind.trim().toLowerCase()
    : postReviewDeltaKind
  let m09Status = 'pending'
  let m09Exception = null
  if (receipt === 'verified') {
    m09Status = 'pass'
  } else if (receipt === 'coord_authorized') {
    m09Status = 'fail'
    m09Exception = 'coord_authorized'
  } else if (receipt === 'pending_receipt') {
    m09Status = 'pending_receipt'
    m09Exception = 'pending_receipt'
  } else if (lastRoundKind === 'no_rework' && m01Status === 'pass' && !hasSubstantiveRevision && !hasUnknownPostReviewDelta) {
    m09Status = 'pass'
  } else if (lastRoundKind === 'mechanical_sync' && postReviewDeltaKind !== 'substantive') {
    m09Status = m04Status === 'pending' ? 'pending' : 'pass'
    m09Exception = 'mechanical_sync'
  }
  if (m09Status === 'pending') exclusionReasons.push('missing_m09_receipt')

  // M10: Owner additional intervention rounds (must explicitly confirm reviewed === true and array rounds)
  let m10Status = 'pending'
  const countedOwnerRounds = []
  const excludedOwnerRounds = []
  const ownerStatus = typeof owner?.status === 'string' ? owner.status.trim().toLowerCase() : null
  const ownerVerified = Boolean(
    owner &&
    typeof owner === 'object' &&
    owner.reviewed === true &&
    ownerStatus !== 'pending' &&
    ownerStatus !== 'missing' &&
    ownerStatus !== 'unknown' &&
    Array.isArray(owner.rounds)
  )
  if (ownerVerified) {
    m10Status = 'scored'
    const rounds = owner.rounds
    for (let i = 0; i < rounds.length; i++) {
      const r = rounds[i]
      if (!r || typeof r !== 'object') continue
      const kind = String(r.kind || '').trim().toLowerCase()
      const msgKey = typeof r.messageId === 'string' && r.messageId.trim()
        ? `msg:${r.messageId.trim()}`
        : `row:${key}:${i}`
      const isExcluded = r.countsAsIntervention === false || V2_EXCLUDED_OWNER_KINDS.has(kind)
      const entry = { messageKey: msgKey, messageId: r.messageId || null, kind, inWindow: r.inWindow !== false, summary: r.summary || null, deliveryKey: key }
      if (isExcluded) excludedOwnerRounds.push(entry)
      else countedOwnerRounds.push(entry)
    }
  } else {
    exclusionReasons.push('missing_m10_owner')
  }

  return {
    key,
    repo,
    prNumber,
    title: delivery?.title || null,
    mergedAt: delivery?.mergedAt || null,
    mergeCommitSha,
    mergeTreeSha,
    reviewTreeSha,
    reviewKind,
    passTreeSha,
    gateStatus,
    gateOnlyCiOrText,
    m01: { status: m01Status },
    m02: { status: m02Status, closed: m02Closed, total: m02Total, breakdown: m02Breakdown },
    m03: { status: m03Status },
    m04: { status: m04Status, reviewKind, matched: m04Status === 'pass', reviewTreeSha, mergeTreeSha },
    m05: { status: m05Status, matched: m05Status === 'pass', passTreeSha, mergeTreeSha, gateStatus, onlyCiOrText: gateOnlyCiOrText },
    m06: { status: m06Status, initialTokens: m06InitTok, reworkTokens: m06ReworkTok, totalTokens: m06Status === 'scored' ? m06InitTok + m06ReworkTok : null },
    m07: { status: m07Status, initialMs: m07InitMs, reworkMs: m07ReworkMs, totalMs: m07Status === 'scored' ? m07InitMs + m07ReworkMs : null },
    m08: { status: m08Status, issues: chainIssues },
    m09: { status: m09Status, exception: m09Exception, lastRoundKind },
    m10: { status: m10Status, countedRounds: countedOwnerRounds, excludedRounds: excludedOwnerRounds },
    originalBlockers,
    newRegressions,
    preExisting,
    sameTreeReruns,
    reviewRounds,
    postReviewDelta,
    reworkChains,
    inCommonSample: exclusionReasons.length === 0,
    exclusionReasons
  }
}

function v2ComputeMetricsForSample(sample, { allowPartial = false } = {}) {
  const mkEmpty = def => ({
    id: def.id,
    dimension: def.dimension,
    label: def.label,
    weight: def.weight,
    effectiveWeight: def.weight,
    status: 'pending',
    numerator: 0,
    denominator: 0,
    numeratorHigh: 0,
    score: null,
    scoreLow: null,
    scoreHigh: null,
    contribution: null,
    contributionLow: null,
    contributionHigh: null,
    isRange: false,
    pendingCount: 0,
    notApplicableCount: 0
  })

  const out = {}
  for (const def of V2_METRICS) out[def.id] = mkEmpty(def)

  // M01
  const m01Items = sample.filter(d => d.m01.status === 'pass' || d.m01.status === 'fail')
  out.M01.denominator = m01Items.length
  out.M01.numerator = m01Items.filter(d => d.m01.status === 'pass').length
  out.M01.numeratorHigh = out.M01.numerator
  out.M01.pendingCount = sample.filter(d => d.m01.status === 'pending').length

  const allFirstPass = out.M01.denominator > 0 && out.M01.numerator === out.M01.denominator && !allowPartial
  if (allFirstPass) {
    out.M01.effectiveWeight = 25
    out.M02.effectiveWeight = 0
    out.M03.effectiveWeight = 0
    out.M02.status = 'not_applicable'
    out.M03.status = 'not_applicable'
    out.M02.notApplicableCount = sample.length
    out.M03.notApplicableCount = sample.length
  } else {
    // M02
    const m02Items = sample.filter(d => d.m02.status === 'scored')
    out.M02.notApplicableCount = sample.filter(d => d.m02.status === 'not_applicable').length
    out.M02.pendingCount = sample.filter(d => d.m02.status === 'pending').length
    out.M02.numerator = m02Items.reduce((s, d) => s + d.m02.closed, 0)
    out.M02.denominator = m02Items.reduce((s, d) => s + d.m02.total, 0)
    out.M02.numeratorHigh = out.M02.numerator

    // M03
    const m03Items = sample.filter(d => d.m03.status === 'pass' || d.m03.status === 'fail')
    out.M03.notApplicableCount = sample.filter(d => d.m03.status === 'not_applicable').length
    out.M03.pendingCount = sample.filter(d => d.m03.status === 'pending').length
    out.M03.numerator = m03Items.filter(d => d.m03.status === 'pass').length
    out.M03.denominator = m03Items.length
    out.M03.numeratorHigh = out.M03.numerator
  }

  // M04
  const m04Items = sample.filter(d => d.m04.status === 'pass' || d.m04.status === 'fail')
  out.M04.denominator = m04Items.length
  out.M04.numerator = m04Items.filter(d => d.m04.status === 'pass').length
  out.M04.numeratorHigh = out.M04.numerator
  out.M04.pendingCount = sample.filter(d => d.m04.status === 'pending').length

  // M05
  const m05Items = sample.filter(d => d.m05.status === 'pass' || d.m05.status === 'fail')
  out.M05.denominator = m05Items.length
  out.M05.numerator = m05Items.filter(d => d.m05.status === 'pass').length
  out.M05.numeratorHigh = out.M05.numerator
  out.M05.pendingCount = sample.filter(d => d.m05.status === 'pending').length

  // M06
  const m06Items = sample.filter(d => d.m06.status === 'scored')
  out.M06.numerator = m06Items.reduce((s, d) => s + d.m06.initialTokens, 0)
  out.M06.denominator = m06Items.reduce((s, d) => s + d.m06.totalTokens, 0)
  out.M06.numeratorHigh = out.M06.numerator
  out.M06.pendingCount = sample.filter(d => d.m06.status === 'pending').length

  // M07
  const m07Items = sample.filter(d => d.m07.status === 'scored')
  out.M07.numerator = m07Items.reduce((s, d) => s + d.m07.initialMs, 0)
  out.M07.denominator = m07Items.reduce((s, d) => s + d.m07.totalMs, 0)
  out.M07.numeratorHigh = out.M07.numerator
  out.M07.pendingCount = sample.filter(d => d.m07.status === 'pending').length

  // M08
  const m08Items = sample.filter(d => d.m08.status === 'pass' || d.m08.status === 'fail')
  out.M08.denominator = m08Items.length
  out.M08.numerator = m08Items.filter(d => d.m08.status === 'pass').length
  out.M08.numeratorHigh = out.M08.numerator
  out.M08.pendingCount = sample.filter(d => d.m08.status === 'pending').length

  // M09 (unique range exception: pending_receipt)
  const m09Items = sample.filter(d => d.m09.status === 'pass' || d.m09.status === 'fail' || d.m09.status === 'pending_receipt')
  const m09Pass = m09Items.filter(d => d.m09.status === 'pass').length
  const m09PendingReceipt = m09Items.filter(d => d.m09.status === 'pending_receipt').length
  out.M09.denominator = m09Items.length
  out.M09.numerator = m09Pass
  out.M09.numeratorHigh = m09Pass + m09PendingReceipt
  out.M09.pendingCount = m09PendingReceipt + sample.filter(d => d.m09.status === 'pending').length
  out.M09.isRange = m09PendingReceipt > 0
  out.M09.pendingReceiptCount = m09PendingReceipt

  // M10 (cross-PR unique Owner intervention rounds)
  const m10Items = sample.filter(d => d.m10.status === 'scored')
  const uniqueRoundKeys = new Set()
  const uniqueInWindowKeys = new Set()
  for (const d of m10Items) {
    for (const r of d.m10.countedRounds) {
      uniqueRoundKeys.add(r.messageKey)
      if (r.inWindow) uniqueInWindowKeys.add(r.messageKey)
    }
  }
  out.M10.numerator = m10Items.length
  out.M10.denominator = m10Items.length + uniqueRoundKeys.size
  out.M10.numeratorHigh = out.M10.numerator
  out.M10.dedupedRoundCount = uniqueRoundKeys.size
  out.M10.dedupedInWindowRoundCount = uniqueInWindowKeys.size
  out.M10.pendingCount = sample.filter(d => d.m10.status === 'pending').length

  // Raw contributions (unrounded!)
  for (const def of V2_METRICS) {
    const m = out[def.id]
    if (m.status === 'not_applicable') continue
    if (m.denominator > 0) {
      m.status = m.isRange ? 'range' : 'scored'
      m.rawScoreLow = (100 * m.numerator) / m.denominator
      m.rawScoreHigh = (100 * m.numeratorHigh) / m.denominator
      m.rawContributionLow = (m.effectiveWeight * m.numerator) / m.denominator
      m.rawContributionHigh = (m.effectiveWeight * m.numeratorHigh) / m.denominator
      m.scoreLow = v2Round1(m.rawScoreLow)
      m.scoreHigh = v2Round1(m.rawScoreHigh)
      m.score = m.isRange ? null : m.scoreLow
      m.contributionLow = v2Round1(m.rawContributionLow)
      m.contributionHigh = v2Round1(m.rawContributionHigh)
      m.contribution = m.isRange ? null : m.contributionLow
    } else {
      m.status = 'pending'
    }
  }

  return { metrics: out, allFirstPass }
}

function v2ComputeDimensions(metrics) {
  const dimensions = {}
  for (const dim of V2_DIMENSIONS) {
    const ms = dim.metricIds.map(id => metrics[id])
    const active = ms.filter(m => m.status !== 'not_applicable')
    const hasUnscored = active.some(m => m.status === 'pending')
    if (!active.length || hasUnscored) {
      dimensions[dim.id] = {
        id: dim.id,
        label: dim.label,
        weight: dim.weight,
        status: 'pending',
        score: null,
        scoreLow: null,
        scoreHigh: null,
        contribution: null,
        contributionLow: null,
        contributionHigh: null,
        isRange: false
      }
      continue
    }
    const rawLow = active.reduce((s, m) => s + (m.rawContributionLow ?? 0), 0)
    const rawHigh = active.reduce((s, m) => s + (m.rawContributionHigh ?? 0), 0)
    const isRange = active.some(m => m.isRange)
    dimensions[dim.id] = {
      id: dim.id,
      label: dim.label,
      weight: dim.weight,
      status: isRange ? 'range' : 'scored',
      rawContributionLow: rawLow,
      rawContributionHigh: rawHigh,
      scoreLow: v2Round1((100 * rawLow) / dim.weight),
      scoreHigh: v2Round1((100 * rawHigh) / dim.weight),
      score: isRange ? null : v2Round1((100 * rawLow) / dim.weight),
      contributionLow: v2Round1(rawLow),
      contributionHigh: v2Round1(rawHigh),
      contribution: isRange ? null : v2Round1(rawLow),
      isRange
    }
  }
  return dimensions
}

function v2StripRaw(metrics, dimensions) {
  const cleanMetrics = {}
  for (const [k, m] of Object.entries(metrics)) {
    const { rawScoreLow: _a, rawScoreHigh: _b, rawContributionLow: _c, rawContributionHigh: _d, ...rest } = m
    cleanMetrics[k] = rest
  }
  const cleanDimensions = {}
  for (const [k, d] of Object.entries(dimensions)) {
    const { rawContributionLow: _a, rawContributionHigh: _b, ...rest } = d
    cleanDimensions[k] = rest
  }
  return { metrics: cleanMetrics, dimensions: cleanDimensions }
}

function v2EvaluateFixedCommonSample(commonEvaluated) {
  const { metrics, allFirstPass } = v2ComputeMetricsForSample(commonEvaluated)
  const dimensions = v2ComputeDimensions(metrics)
  let rawTotalLow = 0
  let rawTotalHigh = 0
  for (const def of V2_METRICS) {
    const m = metrics[def.id]
    if (m.status === 'not_applicable') continue
    rawTotalLow += m.rawContributionLow ?? 0
    rawTotalHigh += m.rawContributionHigh ?? 0
  }
  const pendingReceiptCount = metrics.M09.pendingReceiptCount || 0
  const isRange = pendingReceiptCount > 0
  const scoreLow = v2Round1(rawTotalLow)
  const scoreHigh = v2Round1(rawTotalHigh)
  return {
    allFirstPass,
    pendingReceiptCount,
    isRange,
    rawTotalLow,
    rawTotalHigh,
    scoreLow,
    scoreHigh,
    score: isRange ? null : scoreLow,
    ...v2StripRaw(metrics, dimensions)
  }
}

export function scoreDeliveries(factSet = {}, { gapMs = DEFAULT_PROXY_GAP_MS, windowStartMs, windowEndMs, alertPolicy } = {}) {
  const effectiveGap = Number.isFinite(gapMs) && gapMs > 0 ? gapMs : DEFAULT_PROXY_GAP_MS
  const rawDeliveries = Array.isArray(factSet?.deliveries) ? factSet.deliveries : []

  // Deduplicate deliveries strictly by repo#prNumber; flag duplicates as conflict.
  const byKey = new Map()
  const duplicateDeliveryKeys = []
  for (const d of rawDeliveries) {
    const key = v2DeliveryKey(d)
    if (byKey.has(key)) {
      duplicateDeliveryKeys.push(key)
      continue
    }
    byKey.set(key, d)
  }

  const evaluated = [...byKey.values()].map(d => v2EvaluateDelivery(d, effectiveGap))
  const totalMerged = evaluated.length
  const commonEvaluated = evaluated.filter(d => d.inCommonSample)
  const excludedEvaluated = evaluated.filter(d => !d.inCommonSample)
  const commonCount = commonEvaluated.length

  const events = Array.isArray(factSet?.events) ? factSet.events : []
  const guardDeniedEvents = events.filter(e => e?.kind === 'guard_denied')
  const rawGuardDeniedCount = v2FiniteNum(factSet?.guardDeniedCount) ?? guardDeniedEvents.length
  const guardSummary = {
    guardDeniedCount: rawGuardDeniedCount,
    status: rawGuardDeniedCount > 0 ? 'needs_review' : 'none',
    endorsements: [],
    note: rawGuardDeniedCount > 0 ? '仅凭拦截次数不生成正向背书，须逐条核实真拦/误拦/待核。' : null
  }

  // Window bounds (used for both risk-event filtering and request summaries)
  const rawWindowRequests = Array.isArray(factSet?.requests) ? factSet.requests : null
  const winStartNum = v2ParseMs(windowStartMs)
  const winEndNum = v2ParseMs(windowEndMs)

  // Collect explicit P0 risk events (e.g. wrong_env writes, hard policy violations)
  const riskEvents = []
  for (const d of evaluated) {
    for (const issue of d.m08.issues) {
      if (issue?.triggersAlert === false) continue
      if (winStartNum !== null || winEndNum !== null) {
        const issueTs = v2ParseMs(issue?.ts ?? issue?.timestampMs ?? issue?.timestamp)
        if (issueTs !== null) {
          if (winStartNum !== null && issueTs < winStartNum) continue
          if (winEndNum !== null && issueTs >= winEndNum) continue
        }
      }
      if (String(issue?.kind || '').toLowerCase() === 'wrong_env' || issue?.severity === 'P0') {
        riskEvents.push({
          severity: 'P0',
          kind: issue.kind || 'chain_risk',
          deliveryKey: d.key,
          detail: issue.detail || issue.summary || String(issue.kind || 'P0 risk')
        })
      }
    }
  }
  for (const ev of events) {
    if (ev?.severity === 'P0' || ev?.kind === 'wrong_env') {
      riskEvents.push({
        severity: 'P0',
        kind: ev.kind || 'event_risk',
        deliveryKey: ev.deliveryKey || null,
        detail: ev.detail || ev.summary || String(ev.kind || 'P0 risk')
      })
    }
  }

  // Window-level resources & proxy sensitivity (if requests provided)
  const filteredWindowRequests = rawWindowRequests
    ? rawWindowRequests.filter(req => {
        if (winStartNum === null && winEndNum === null) return true
        const tsMs = v2ParseMs(req?.timestampMs ?? req?.timestamp ?? req?.ts)
        if (tsMs === null) return false
        if (winStartNum !== null && tsMs < winStartNum) return false
        if (winEndNum !== null && tsMs >= winEndNum) return false
        return true
      })
    : null
  const resourceSummary = rawWindowRequests
    ? {
        tokens: v2SummarizeTokenBucket(filteredWindowRequests),
        proxyHours: computeProxyHours(rawWindowRequests, { startMs: windowStartMs, endMs: windowEndMs, gapMs: effectiveGap }),
        proxySensitivity: computeProxySensitivity(rawWindowRequests, { startMs: windowStartMs, endMs: windowEndMs })
      }
    : null

  let status = 'no_merges'
  let displayLabel = '无合入'
  let score = null
  let scoreLow = null
  let scoreHigh = null
  let isRange = false
  let pendingReceiptCount = 0
  let allFirstPass = false
  let metrics = {}
  let dimensions = {}
  let partialMetrics = null
  let sensitivityByGapMs = null

  if (totalMerged === 0) {
    const empty = v2StripRaw(v2ComputeMetricsForSample([]).metrics, v2ComputeDimensions(v2ComputeMetricsForSample([]).metrics))
    metrics = empty.metrics
    dimensions = empty.dimensions
  } else if (commonCount === 0) {
    status = 'needs_evidence'
    displayLabel = '待补证'
    const emptyRaw = v2ComputeMetricsForSample([])
    const emptyClean = v2StripRaw(emptyRaw.metrics, v2ComputeDimensions(emptyRaw.metrics))
    metrics = emptyClean.metrics
    dimensions = emptyClean.dimensions
    partialMetrics = v2StripRaw(
      v2ComputeMetricsForSample(evaluated, { allowPartial: true }).metrics,
      v2ComputeDimensions(v2ComputeMetricsForSample(evaluated, { allowPartial: true }).metrics)
    ).metrics
  } else {
    status = commonCount < totalMerged ? 'partial_sample' : 'scored'
    displayLabel = commonCount < totalMerged
      ? `样本综合评分 ${commonCount}/${totalMerged}`
      : `综合评分 ${commonCount}/${totalMerged}`
    const main = v2EvaluateFixedCommonSample(commonEvaluated)
    allFirstPass = main.allFirstPass
    pendingReceiptCount = main.pendingReceiptCount
    isRange = main.isRange
    scoreLow = main.scoreLow
    scoreHigh = main.scoreHigh
    score = main.score
    metrics = main.metrics
    dimensions = main.dimensions

    // Sensitivity across 60/120/300s holding the common sample fixed; only M07 changes.
    sensitivityByGapMs = {}
    const commonRawMap = new Map(commonEvaluated.map(d => [d.key, byKey.get(d.key)]))
    for (const g of PROXY_SENSITIVITY_GAPS_MS) {
      if (g === effectiveGap) {
        sensitivityByGapMs[g] = {
          gapMs: g,
          m07: metrics.M07,
          score,
          scoreLow,
          scoreHigh,
          isRange
        }
        continue
      }
      const recomputed = commonEvaluated.map(d => {
        const raw = commonRawMap.get(d.key)
        const effort = raw?.effort || {}
        const init = v2ResolveEffortBucket(effort.initial, g)
        const hasSubstantive = v2DetectSubstantiveRevision(raw, d.m01.status)
        const rework = effort.rework
          ? v2ResolveEffortBucket(effort.rework, g)
          : (hasSubstantive ? null : { proxyMs: 0 })
        const initMs = init.proxyMs
        const reworkMs = rework ? rework.proxyMs : null
        const ok = initMs !== null && reworkMs !== null && (initMs + reworkMs) > 0
        return {
          ...d,
          m07: {
            status: ok ? 'scored' : 'pending',
            initialMs: initMs,
            reworkMs,
            totalMs: ok ? initMs + reworkMs : null
          }
        }
      })
      const unobservableDeliveryKeys = recomputed.filter(item => item.m07.status !== 'scored').map(item => item.key)
      const gEval = v2EvaluateFixedCommonSample(recomputed)
      if (unobservableDeliveryKeys.length > 0) {
        sensitivityByGapMs[g] = {
          gapMs: g,
          status: 'pending',
          m07: {
            ...gEval.metrics.M07,
            status: 'pending',
            score: null,
            scoreLow: null,
            scoreHigh: null,
            contribution: null,
            contributionLow: null,
            contributionHigh: null
          },
          score: null,
          scoreLow: null,
          scoreHigh: null,
          isRange: false,
          unobservableDeliveryKeys
        }
      } else {
        sensitivityByGapMs[g] = {
          gapMs: g,
          status: 'scored',
          m07: gEval.metrics.M07,
          score: gEval.score,
          scoreLow: gEval.scoreLow,
          scoreHigh: gEval.scoreHigh,
          isRange: gEval.isRange,
          unobservableDeliveryKeys: []
        }
      }
    }
  }

  // Alert policy: NEVER silently apply legacy v1 75 / 60 / -8 thresholds to v2 scores.
  const hasCustomThreshold = v2FiniteNum(alertPolicy?.scoreThreshold) !== null
  const resolvedAlertPolicy = {
    legacyThresholdsSuspended: true,
    scoreThreshold: hasCustomThreshold ? alertPolicy.scoreThreshold : null,
    note: hasCustomThreshold
      ? `已显式启用 v2 阈值 ${alertPolicy.scoreThreshold}（旧版 75/60/-8 阈值不适用）。`
      : '旧版 v1 的 75/60/-8 阈值已挂起，仅对明确 P0 高风险事件触发告警。'
  }
  const alertReasons = []
  if (riskEvents.length > 0) {
    alertReasons.push(`p0_risk_events:${riskEvents.map(r => r.kind).join(',')}`)
  }
  if (hasCustomThreshold && scoreLow !== null && scoreLow < alertPolicy.scoreThreshold) {
    alertReasons.push(`v2_score_below_threshold:${scoreLow}<${alertPolicy.scoreThreshold}`)
  }
  const alert = {
    triggered: alertReasons.length > 0,
    exitCode: alertReasons.length > 0 ? 2 : 0,
    reasons: alertReasons
  }

  const exceptions = {
    pendingReceipt: evaluated.filter(d => d.m09.status === 'pending_receipt').map(d => d.key),
    coordAuthorized: evaluated.filter(d => d.m09.exception === 'coord_authorized').map(d => d.key),
    mechanicalSync: evaluated.filter(d => d.m09.exception === 'mechanical_sync' || d.reviewKind === 'mechanical_sync').map(d => d.key),
    patchEquivalent: evaluated.filter(d => d.reviewKind === 'patch_equivalent').map(d => d.key),
    authorizedCarryover: evaluated.filter(d => d.reviewKind === 'authorized_carryover').map(d => d.key),
    newRegressions: evaluated.flatMap(d => d.newRegressions.map(r => ({ deliveryKey: d.key, ...r }))),
    sameTreeReruns: evaluated.flatMap(d => d.sameTreeReruns.map(r => ({ deliveryKey: d.key, ...(typeof r === 'object' ? r : { id: r }) })))
  }

  return {
    formulaVersion: FORMULA_VERSION,
    gapMs: effectiveGap,
    status,
    displayLabel,
    totalMerged,
    commonCount,
    excludedCount: excludedEvaluated.length,
    allFirstPass,
    pendingReceiptCount,
    isRange,
    score,
    scoreLow,
    scoreHigh,
    dimensions,
    metrics,
    partialMetrics,
    sensitivityByGapMs,
    deliveries: evaluated,
    excluded: excludedEvaluated.map(d => ({
      key: d.key,
      reasons: d.exclusionReasons,
      exclusionReasons: d.exclusionReasons,
      originalBlockers: d.originalBlockers,
      newRegressions: d.newRegressions,
      reviewRounds: d.reviewRounds,
      postReviewDelta: d.postReviewDelta,
      reworkChains: d.reworkChains
    })),
    duplicateDeliveryKeys,
    exceptions,
    guardSummary,
    positiveEndorsements: [],
    riskEvents,
    alertPolicy: resolvedAlertPolicy,
    alert,
    resourceSummary,
    referenceHistory: factSet?.priorSummary ?? null
  }
}

export function renderV2MarkdownReport(ev) {
  const fmtScore = (obj) => {
    if (!obj || obj.status === 'not_applicable') return 'N/A'
    if (obj.status === 'pending') return '待核'
    if (obj.isRange) return `${obj.scoreLow}–${obj.scoreHigh}`
    return obj.score !== null && obj.score !== undefined ? String(obj.score) : '待核'
  }
  const headline = ev.status === 'no_merges' || ev.status === 'needs_evidence'
    ? ev.displayLabel
    : `${ev.displayLabel} · ${ev.isRange ? `${ev.scoreLow}–${ev.scoreHigh}` : ev.score}`

  const lines = [
    `# /jsk-retro v2 交付过程复盘（${headline}）`,
    '',
    `- 公式版本：\`v${ev.formulaVersion}\` · 代理工时上限：\`${ev.gapMs}ms\` · 样本覆盖：\`${ev.commonCount}/${ev.totalMerged}\``,
    `- 告警状态：${ev.alert.triggered ? `**ALERT (exit 2)** — ${ev.alert.reasons.join('；')}` : 'HEALTHY (exit 0)'}`,
    `- 告警策略：${ev.alertPolicy.note}`,
    ''
  ]

  if (ev.riskEvents?.length) {
    lines.push('## 高风险事件（P0）', '')
    for (const r of ev.riskEvents) {
      lines.push(`- **[${r.severity}] \`${r.kind}\`**${r.deliveryKey ? ` (${r.deliveryKey})` : ''}：${r.detail}`)
    }
    lines.push('')
  }

  lines.push('## 五维评分', '', '| 维度 | 权重 | 得分 | 贡献 | 状态 |', '| --- | ---: | ---: | ---: | --- |')
  for (const dim of V2_DIMENSIONS) {
    const d = ev.dimensions[dim.id]
    const contrib = d?.status === 'pending' ? '—' : d?.isRange ? `${d.contributionLow}–${d.contributionHigh}` : String(d?.contribution ?? '—')
    lines.push(`| ${dim.label} | ${dim.weight} | ${fmtScore(d)} | ${contrib} | ${d?.status || 'pending'} |`)
  }
  lines.push('')

  lines.push('## 十项明细', '', '| 指标 | 维度 | 权重 | 实际权重 | 分子 / 分母 | 得分 | 贡献 | 状态 |', '| --- | --- | ---: | ---: | --- | ---: | ---: | --- |')
  for (const def of V2_METRICS) {
    const m = ev.metrics[def.id]
    const frac = m?.status === 'not_applicable' ? '—' : m?.isRange ? `${m.numerator}–${m.numeratorHigh}/${m.denominator}` : `${m?.numerator ?? 0}/${m?.denominator ?? 0}`
    const contrib = m?.status === 'not_applicable' || m?.status === 'pending' ? '—' : m?.isRange ? `${m.contributionLow}–${m.contributionHigh}` : String(m?.contribution ?? '—')
    lines.push(`| ${def.id} ${def.label} | ${def.dimension} | ${def.weight} | ${m?.effectiveWeight ?? def.weight} | ${frac} | ${fmtScore(m)} | ${contrib} | ${m?.status || 'pending'} |`)
  }
  lines.push('')

  if (ev.resourceSummary) {
    const tok = ev.resourceSummary.tokens
    const ph = ev.resourceSummary.proxyHours
    lines.push(
      '## 资源投入摘要（估算）',
      '',
      `- 新增 token：\`${tok.addedTokens}\`（缓存读取单列：\`${tok.cacheReadTokens}\`，含缓存处理量：\`${tok.totalWithCacheReadTokens}\`）`,
      `- 估价 USD：${tok.estimatedCostUsd === null ? '未知' : `$${tok.estimatedCostUsd.toFixed(2)}`}（状态：\`${tok.costStatus}\`，命中 \`${tok.pricingCoverage.priced}/${tok.pricingCoverage.total}\`${tok.missingPriceModels.length ? `，缺价模型：${tok.missingPriceModels.join(', ')}` : ''}）`,
      `- 代理工时（估算）：累计 \`${ph.totalMs}ms\` / 并集 \`${ph.unionMs}ms\` / 平均活跃并发 \`${ph.avgConcurrency.toFixed(2)}x\`（剔除 \`${ph.droppedCount}\` 段）`,
      ''
    )
  }

  if (ev.status === 'needs_evidence' && ev.partialMetrics) {
    lines.push('## 可核分项（partialMetrics，不合成总分）', '', '| 指标 | 分子 / 分母 | 得分 | 状态 |', '| --- | --- | ---: | --- |')
    for (const def of V2_METRICS) {
      const m = ev.partialMetrics[def.id]
      if (!m || m.status === 'pending') continue
      const frac = m.status === 'not_applicable' ? '—' : m.isRange ? `${m.numerator}–${m.numeratorHigh}/${m.denominator}` : `${m.numerator ?? 0}/${m.denominator ?? 0}`
      lines.push(`| ${def.id} ${def.label} | ${frac} | ${fmtScore(m)} | ${m.status} |`)
    }
    lines.push('')
  }

  const evidenceDeliveries = (ev.deliveries || []).filter(d =>
    (d.originalBlockers && d.originalBlockers.length) ||
    (d.newRegressions && d.newRegressions.length) ||
    (d.reviewRounds && d.reviewRounds.length) ||
    d.postReviewDelta ||
    (d.reworkChains && d.reworkChains.length)
  )
  if (evidenceDeliveries.length) {
    lines.push('## 交付证据摘要（原反例 / 新增回归 / 末审增量 / 返修链）', '')
    for (const d of evidenceDeliveries) {
      lines.push(`- \`${d.key}\`：原反例 ${d.originalBlockers?.length || 0} 条 / 新增回归 ${d.newRegressions?.length || 0} 条 / 轮次 ${d.reviewRounds?.length || 0} 轮 / 返修链 ${d.reworkChains?.length || 0} 条${d.postReviewDelta ? ` / 末审增量：${d.postReviewDelta.kind || 'unknown'}（${d.postReviewDelta.filesChanged ?? '?'} 文件 +${d.postReviewDelta.insertions ?? '?'}/-${d.postReviewDelta.deletions ?? '?'}${d.postReviewDelta.verifier ? ` · 核销者：${d.postReviewDelta.verifier}` : ''}${d.postReviewDelta.receipt ? ` · 回执：${d.postReviewDelta.receipt}` : ''}${d.postReviewDelta.exception ? ` · 例外：${d.postReviewDelta.exception}` : ''}）` : ''}`)
      if (d.postReviewDelta?.summary) {
        lines.push(`  - [末审增量说明] ${d.postReviewDelta.summary}`)
      }
      for (const b of d.originalBlockers || []) {
        lines.push(`  - [原反例 ${b.id ?? '—'}] ${b.status} · 入口：${b.entry || '—'} · 条件：${b.condition || '—'} · 回执：${b.verificationReceipt || '—'}`)
      }
      for (const r of d.newRegressions || []) {
        lines.push(`  - [新增回归 ${r.id ?? '—'}] ${r.status} · 入口：${r.entry || '—'} · 条件：${r.condition || '—'} · 回执：${r.verificationReceipt || '—'}`)
      }
      for (const rr of d.reviewRounds || []) {
        lines.push(`  - [审查轮次 R${rr.round ?? '?'}] ${rr.verdict || '—'} · 候选树：${rr.candidateTreeSha ? rr.candidateTreeSha.slice(0, 12) : '—'} · 回执：${rr.receipt || '—'}`)
      }
      for (const rc of d.reworkChains || []) {
        lines.push(`  - [返修链 ${rc.kind || 'unknown'}] ${rc.status || '—'} · 角色：${rc.role || '—'} · 会话：${rc.sessionId || '—'}${rc.dispatchId ? ` · 派工：${rc.dispatchId}` : ''}${rc.successor ? ` · 后继：${rc.successor}` : ''}${rc.receipt ? ` · 回执：${rc.receipt}` : ''}`)
      }
    }
    lines.push('')
  }

  if (ev.excluded?.length) {
    lines.push('## 移出共同样本的交付', '')
    for (const ex of ev.excluded) {
      lines.push(`- \`${ex.key}\`：${(ex.exclusionReasons || ex.reasons || []).join(', ')}`)
    }
    lines.push('')
  }

  if (ev.exceptions?.coordAuthorized?.length || ev.exceptions?.pendingReceipt?.length || ev.exceptions?.mechanicalSync?.length) {
    lines.push('## 审验与同步例外', '')
    if (ev.exceptions.pendingReceipt.length) lines.push(`- M09 待补回执（区间例外）：${ev.exceptions.pendingReceipt.join(', ')}`)
    if (ev.exceptions.coordAuthorized.length) lines.push(`- M09 获准协调复核（计未达标）：${ev.exceptions.coordAuthorized.join(', ')}`)
    if (ev.exceptions.mechanicalSync.length) lines.push(`- 机械同步：${ev.exceptions.mechanicalSync.join(', ')}`)
    lines.push('')
  }

  if (ev.guardSummary?.guardDeniedCount > 0) {
    lines.push('## 护栏记录', '', `- guard_denied：\`${ev.guardSummary.guardDeniedCount}\`（${ev.guardSummary.note}）`, '')
  }

  lines.push('> 历史分布仅供趋势阅读，不参与当期评分。', '')
  return lines.join('\n')
}

// === JSK-RETRO V2 PURE ENGINE END ===
