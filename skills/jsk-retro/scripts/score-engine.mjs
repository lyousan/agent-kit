/**
 * Deterministic Flow Health Scoring Engine for /jsk-retro (pure ESM, zero I/O).
 * Evaluates normalized engineering units (Orca Runs & standalone sessions),
 * produces itemized capped deductions, anomaly signatures, positive endorsements,
 * independent evidence confidence, cohort aggregation, trend/recurrence alerts,
 * and concise Markdown reports.
 */
export const FORMULA_VERSION = '1.0.0'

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
    if (!e || e.formulaVersion !== FORMULA_VERSION) continue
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
      addEndorsement('guard_saved', '护栏成功拦截越界操作', `Coordinator PreToolUse 硬护栏拦截 ${guardDeniedCount} 次`)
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
  if (cohort === 'run' && reworkTotal === 0 && errorSessionCount === 0 && totalTokens >= 50_000) {
    addEndorsement('zero_rework_run', '零返工一次收敛', `${dispatchCount || sessionCount} 节点无续派/重试/报错`)
  }

  const dimensions = {
    rework: reworkScore,
    context: contextScore,
    efficiency: efficiencyScore,
    flow: flowScore,
    roi: roiScore
  }

  let wSum = 0
  let vSum = 0
  for (const [k, w] of Object.entries(DIMENSION_WEIGHTS)) {
    if (dimensions[k] !== null) {
      wSum += w
      vSum += dimensions[k] * w
    }
  }
  const score = wSum > 0 ? clampScore(vSum / wSum) : 0

  return {
    id: unit?.id || 'unknown',
    label: unit?.label || unit?.id || 'unnamed',
    kind: unit?.kind || cohort,
    source: unit?.source || cohort,
    cohort,
    isTrivial,
    score,
    dimensions,
    deductions,
    anomalies,
    positiveEndorsements,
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

  const alert = { triggered: reasons.length > 0, exitCode: reasons.length > 0 ? 2 : 0, reasons }

  return {
    generatedAt: nowIso,
    formulaVersion: FORMULA_VERSION,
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
    `# /jsk-retro Flow 健康度复盘 · ${scopeDesc}`,
    '',
    `- 生成时间：${ev.generatedAt} · 公式版本：\`v${ev.formulaVersion}\` · \`skills-lock\`：\`${lockHash}\``,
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
