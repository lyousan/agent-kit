#!/usr/bin/env node
/**
 * Deterministic Flow Health & Delivery Retro Collector / CLI for /jsk-retro v2.
 * Reads orca-insighter telemetry (auto-discovered CLI or --bundle JSON),
 * local git first-parent history, jsk-sessions/events.jsonl, skills-lock.json,
 * optional --annotations semantic adjudications, and optional `gh pr list` enrichment.
 * Delegates ALL scoring semantics to score-engine.mjs (v2), persists isolated
 * versioned ledger.jsonl atomically, optionally invokes ./render-html.mjs (--html),
 * and exits 0 (ok / empty window) / 2 (v2 alert) / 1 (invalid args / all sources failed).
 */
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  classifyUnit,
  computeConfidence,
  computeProxyHours,
  computeProxySensitivity,
  computeWaitConcurrency,
  DEFAULT_PROXY_GAP_MS,
  FLAGSHIP_MODEL_RE,
  FORMULA_VERSION,
  PHASE_PRIORITY,
  renderV2MarkdownReport,
  resolveReworkLoopCounts,
  scoreDeliveries,
  splitTimelinePhases,
  v2DetectSubstantiveRevision,
  V2_DIMENSIONS,
  V2_METRICS
} from './score-engine.mjs'

export const SCHEMA_VERSION = '2.0.0'

const RANGE_MS = {
  today: 24 * 3600_000,
  '24h': 24 * 3600_000,
  yesterday: 48 * 3600_000,
  '7d': 7 * 86400_000,
  '30d': 30 * 86400_000,
  all: null
}

const VALID_SCOPE_KINDS = new Set(['flow', 'worktree', 'session', 'pr'])
const VALID_TIMELINE_MODES = new Set(['window', 'full'])
const DEFAULT_GH_LIMIT = 100
const MAJOR_RISK_KINDS = new Set([
  'wrong_env',
  'cross_run',
  'interrupt_reattach',
  'interrupted',
  'false_guard_block',
  'abandoned',
  'cut_scope',
  'skill_drift',
  'coordinator_guard_miss_or_compaction',
  'p0_violation'
])
const TRACKED_SKILLS = ['jsk-workflow-orca', 'jsk-pr', 'jsk-spec', 'jsk-retro', 'jsk-tidy-workspace']
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i
const HEX_SHA40_RE = /^[0-9a-f]{40}$/i
const GIT_REC_SEP = '\x1e'
const GIT_FLD_SEP = '\x1f'

function parseNonNegNumber(raw, flagName) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error(`${flagName} 必须为非负数值`)
  const n = Number(s)
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flagName} 必须为非负数值: ${raw}`)
  return n
}

function finiteNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function round1(v) {
  return Math.round(v * 10) / 10
}

function round2(v) {
  return Math.round(v * 100) / 100
}

function normSha40(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  return HEX_SHA40_RE.test(s) ? s : null
}

function sha256(str) {
  return createHash('sha256').update(String(str)).digest('hex')
}

function slugify(str) {
  return String(str || 'unknown').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'unknown'
}

function splitCsvValues(values) {
  const out = []
  for (const item of Array.isArray(values) ? values : (values ? [values] : [])) {
    for (const part of String(item).split(',')) {
      const trimmed = part.trim()
      if (trimmed) out.push(trimmed)
    }
  }
  return [...new Set(out)]
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const LEDGER_LOCK_SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncMs(ms) {
  if (ms > 0) Atomics.wait(LEDGER_LOCK_SLEEP_ARR, 0, 0, ms)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function parsePosIntEnv(name) {
  const raw = process.env[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

function readLockMetadata(lockPath) {
  const st = statSync(lockPath)
  const raw = readFileSync(lockPath, 'utf8')
  let parsed = null
  let validJson = false
  try {
    const obj = JSON.parse(raw)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      parsed = obj
      validJson = true
    }
  } catch {}
  const pid = validJson && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null
  const refTs = validJson && Number.isFinite(parsed.ts) ? parsed.ts : st.mtimeMs
  const ageMs = Date.now() - refTs
  const alive = pid !== null ? isPidAlive(pid) : null
  return { parsed, pid, alive, ageMs }
}

function isLockReclaimable(meta, corruptGraceMs) {
  if (!meta) return false
  // A live PID holding the lock must NEVER be reclaimed solely due to ageMs.
  if (meta.pid !== null) return !meta.alive
  return meta.ageMs > corruptGraceMs
}

function tryReclaimInvalidLock(resolvedLock, corruptGraceMs) {
  const guardPath = `${resolvedLock}.reclaim`
  const guardToken = randomBytes(12).toString('hex')
  let guardFd = null
  try {
    guardFd = openSync(guardPath, 'wx', 0o600)
    writeSync(guardFd, JSON.stringify({ pid: process.pid, token: guardToken, ts: Date.now() }), null, 'utf8')
    closeSync(guardFd)
    guardFd = null
  } catch (err) {
    if (guardFd !== null) {
      try { closeSync(guardFd) } catch {}
    }
    if (err?.code !== 'EEXIST') throw err
    try {
      const gMeta = readLockMetadata(guardPath)
      if (isLockReclaimable(gMeta, corruptGraceMs)) {
        const gTomb = `${guardPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`
        try {
          renameSync(guardPath, gTomb)
          try { unlinkSync(gTomb) } catch {}
        } catch (renErr) {
          if (renErr?.code !== 'ENOENT') throw renErr
        }
      }
    } catch (gErr) {
      if (gErr?.code !== 'ENOENT') throw gErr
    }
    return false
  }
  try {
    let curMeta
    try {
      curMeta = readLockMetadata(resolvedLock)
    } catch (err) {
      if (err?.code === 'ENOENT') return true
      throw err
    }
    if (!isLockReclaimable(curMeta, corruptGraceMs)) return false
    const tombstone = `${resolvedLock}.tombstone.${process.pid}.${randomBytes(6).toString('hex')}`
    try {
      renameSync(resolvedLock, tombstone)
    } catch (renErr) {
      if (renErr?.code === 'ENOENT') return true
      throw renErr
    }
    try { unlinkSync(tombstone) } catch {}
    return true
  } finally {
    try {
      const cur = JSON.parse(readFileSync(guardPath, 'utf8'))
      if (cur?.token === guardToken) unlinkSync(guardPath)
    } catch {}
  }
}

export function withFileLockSync(lockPath, fn, { timeoutMs = 15_000, corruptGraceMs = 5_000 } = {}) {
  const resolvedLock = resolve(lockPath)
  mkdirSync(dirname(resolvedLock), { recursive: true })
  const token = randomBytes(12).toString('hex')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let fd = null
    try {
      fd = openSync(resolvedLock, 'wx', 0o600)
      const payload = JSON.stringify({ pid: process.pid, token, ts: Date.now() })
      writeSync(fd, payload, null, 'utf8')
      closeSync(fd)
      fd = null
    } catch (err) {
      if (fd !== null) {
        try { closeSync(fd) } catch {}
      }
      if (err?.code !== 'EEXIST') throw err
      try {
        const meta = readLockMetadata(resolvedLock)
        if (isLockReclaimable(meta, corruptGraceMs)) {
          tryReclaimInvalidLock(resolvedLock, corruptGraceMs)
          continue
        }
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') continue
        throw statErr
      }
      sleepSyncMs(5 + Math.floor(Math.random() * 25))
      continue
    }
    try {
      return fn()
    } finally {
      try {
        const cur = JSON.parse(readFileSync(resolvedLock, 'utf8'))
        if (cur?.token === token) unlinkSync(resolvedLock)
      } catch {}
    }
  }
  throw new Error(`获取账本锁超时: ${resolvedLock}`)
}

function readRawJsonl(file, { strict = false } = {}) {
  let content
  try {
    content = readFileSync(file, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
  const out = []
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch (err) {
      if (strict) {
        throw new Error(`JSONL 文件损坏，第 ${i + 1} 行无法解析 (${file}): ${err?.message || 'invalid JSON'}`)
      }
      out.push({ raw: line, obj: null })
      continue
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      if (strict) {
        throw new Error(`JSONL 文件损坏，第 ${i + 1} 行不是有效 JSON 对象 (${file})`)
      }
      out.push({ raw: line, obj: null })
      continue
    }
    out.push({ raw: line, obj })
  }
  return out
}

function readJsonlLines(file, opts) {
  return readRawJsonl(file, opts).map(r => r.obj).filter(Boolean)
}

export function writeFileAtomic(filePath, content) {
  const target = resolve(filePath)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, target)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {}
    throw err
  }
  return target
}

export function parseTimestampMs(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'string') {
    const s = raw.trim()
    if (!s) return null
    if (/^-?\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s)
      return Number.isFinite(n) ? n : null
    }
    const parsed = Date.parse(s)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function isInTimeWindow(tsMs, startMs, endMs) {
  if (!Number.isFinite(tsMs)) return false
  if (startMs !== null && startMs !== undefined && tsMs < startMs) return false
  if (endMs !== null && endMs !== undefined && tsMs >= endMs) return false
  return true
}

export function resolveTimeWindow({ rangeArg, sinceHoursArg, untilHoursArg, isRunMode = false, nowMs = Date.now() } = {}) {
  const hasSince = sinceHoursArg !== undefined
  const hasUntil = untilHoursArg !== undefined
  if (hasUntil && !hasSince) {
    throw new Error('--until-hours 必须与 --since-hours 搭配使用')
  }
  if (hasSince && rangeArg !== undefined) {
    throw new Error('--range 与 --since-hours/--until-hours 不可同时指定')
  }

  if (hasSince) {
    const sinceHours = parseNonNegNumber(sinceHoursArg, '--since-hours')
    const untilHours = hasUntil ? parseNonNegNumber(untilHoursArg, '--until-hours') : 0
    if (sinceHours <= untilHours) {
      throw new Error(`--since-hours (${sinceHours}) 必须严格大于 --until-hours (${untilHours})`)
    }
    const startMs = nowMs - sinceHours * 3600_000
    const endMs = nowMs - untilHours * 3600_000
    const upstreamRange = sinceHours <= 23 ? '24h' : sinceHours <= 160 ? '7d' : sinceHours <= 700 ? '30d' : 'all'
    return {
      mode: 'sliding',
      label: `${sinceHours}h..${untilHours}h`,
      upstreamRange,
      sinceHours,
      untilHours,
      startMs,
      endMs,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      strictFilter: true
    }
  }

  if (isRunMode && rangeArg === undefined) {
    return {
      mode: 'run',
      label: null,
      upstreamRange: null,
      sinceHours: null,
      untilHours: null,
      startMs: null,
      endMs: null,
      startIso: null,
      endIso: null,
      strictFilter: false
    }
  }

  const range = rangeArg || '7d'
  if (!(range in RANGE_MS)) throw new Error(`无效 --range: ${range}`)
  let startMs = null
  let endMs = nowMs
  if (range === 'today') {
    const d = new Date(nowMs)
    d.setHours(0, 0, 0, 0)
    startMs = d.getTime()
  } else if (range === 'yesterday') {
    const d = new Date(nowMs)
    d.setHours(0, 0, 0, 0)
    endMs = d.getTime()
    startMs = endMs - 24 * 3600_000
  } else if (RANGE_MS[range] !== null) {
    startMs = nowMs - RANGE_MS[range]
  }
  return {
    mode: 'preset',
    label: range,
    upstreamRange: range,
    sinceHours: null,
    untilHours: null,
    startMs,
    endMs,
    startIso: startMs !== null ? new Date(startMs).toISOString() : null,
    endIso: new Date(endMs).toISOString(),
    strictFilter: startMs !== null || endMs !== null
  }
}

/**
 * Generates collision-free short labels starting at minLen (default 8),
 * extending any colliding prefixes until every distinct ID is unambiguous.
 */
export function buildShortLabels(fullIds, { minLen = 8 } = {}) {
  const unique = [...new Set((Array.isArray(fullIds) ? fullIds : []).filter(Boolean).map(String))]
  const lens = new Map(unique.map(id => [id, Math.min(id.length, Math.max(1, minLen))]))
  let changed = true
  while (changed) {
    changed = false
    const buckets = new Map()
    for (const id of unique) {
      const label = id.slice(0, lens.get(id))
      let list = buckets.get(label)
      if (!list) buckets.set(label, list = [])
      list.push(id)
    }
    for (const list of buckets.values()) {
      if (list.length <= 1) continue
      for (const id of list) {
        const cur = lens.get(id)
        if (cur < id.length) {
          lens.set(id, cur + 1)
          changed = true
        }
      }
    }
  }
  const out = {}
  for (const id of unique) out[id] = id.slice(0, lens.get(id))
  return out
}

function requestDedupeKey(req, tsMs) {
  if (req?.requestId !== undefined && req?.requestId !== null && String(req.requestId).trim() !== '') {
    return `id:${String(req.requestId).trim()}`
  }
  const sid = String(req?.sessionId || '')
  const model = String(req?.model || '')
  const inTok = finiteNum(req?.inputTokens) ?? 0
  const outTok = finiteNum(req?.outputTokens) ?? 0
  const cwTok = finiteNum(req?.cacheWriteTokens) ?? 0
  return `fb:${sid}|${tsMs}|${model}|${inTok}|${outTok}|${cwTok}`
}

function requestAddedTokens(req) {
  const hasBreakdown = finiteNum(req?.inputTokens) !== null ||
    finiteNum(req?.outputTokens) !== null ||
    finiteNum(req?.cacheWriteTokens) !== null
  if (hasBreakdown) {
    // inputTokens excludes cacheRead/cacheWrite; reasoningTokens is already inside outputTokens.
    return (finiteNum(req?.inputTokens) ?? 0) +
      (finiteNum(req?.outputTokens) ?? 0) +
      (finiteNum(req?.cacheWriteTokens) ?? 0)
  }
  return finiteNum(req?.addedTokens) ?? 0
}

export function dedupeRequests(requests) {
  const seen = new Set()
  const unique = []
  const entries = []
  let duplicateCount = 0
  let invalidTimestampCount = 0
  for (const req of Array.isArray(requests) ? requests : []) {
    if (!req || typeof req !== 'object') continue
    const tsMs = parseTimestampMs(req.timestampMs ?? req.timestamp ?? req.ts)
    if (tsMs === null) {
      invalidTimestampCount++
      continue
    }
    const key = requestDedupeKey(req, tsMs)
    if (seen.has(key)) {
      duplicateCount++
      continue
    }
    seen.add(key)
    const normalized = { ...req, timestampMs: tsMs }
    unique.push(normalized)
    entries.push({ req: normalized, tsMs, key })
  }
  return { unique, entries, duplicateCount, invalidTimestampCount }
}

function summarizeRequestList(requests, { taskRoleBySession = null, sessRoleById = null } = {}) {
  const { unique, duplicateCount, invalidTimestampCount } = dedupeRequests(requests)
  let inputTokens = 0
  let outputTokens = 0
  let cacheWriteTokens = 0
  let cacheReadTokens = 0
  let reasoningTokens = 0
  let addedTokens = 0
  let costSum = 0
  let pricedCount = 0
  let unknownCostRequests = 0
  const unknownPriceModels = new Set()
  const byRoleMap = new Map()
  const sessionIds = new Set()

  for (const req of unique) {
    if (req.sessionId) sessionIds.add(req.sessionId)
    const inTok = finiteNum(req.inputTokens) ?? 0
    const outTok = finiteNum(req.outputTokens) ?? 0
    const cwTok = finiteNum(req.cacheWriteTokens) ?? 0
    const crTok = finiteNum(req.cacheReadTokens) ?? 0
    const rTok = finiteNum(req.reasoningTokens) ?? 0
    const added = requestAddedTokens(req)
    inputTokens += inTok
    outputTokens += outTok
    cacheWriteTokens += cwTok
    cacheReadTokens += crTok
    reasoningTokens += rTok
    addedTokens += added
    const cost = finiteNum(req.estimatedCostUsd)
    if (cost !== null) {
      costSum += cost
      pricedCount++
    } else {
      unknownCostRequests++
      if (req.model) unknownPriceModels.add(String(req.model))
    }

    const role = String(
      req.role ||
      req.taskRole ||
      (req.sessionId && taskRoleBySession?.[req.sessionId]) ||
      (req.sessionId && sessRoleById?.get(req.sessionId)) ||
      'untagged'
    ).toLowerCase()
    let rb = byRoleMap.get(role)
    if (!rb) {
      rb = { role, requestCount: 0, sessionIds: new Set(), addedTokens: 0, cacheReadTokens: 0, costSum: 0, pricedCount: 0, unknownCostRequests: 0 }
      byRoleMap.set(role, rb)
    }
    rb.requestCount++
    if (req.sessionId) rb.sessionIds.add(req.sessionId)
    rb.addedTokens += added
    rb.cacheReadTokens += crTok
    if (cost !== null) {
      rb.costSum += cost
      rb.pricedCount++
    } else {
      rb.unknownCostRequests++
    }
  }

  const total = unique.length
  const costCoveragePct = total > 0 ? round1((pricedCount / total) * 100) : null
  const costStatus = total === 0 ? 'empty' : unknownCostRequests === 0 ? 'complete' : pricedCount > 0 ? 'partial' : 'unknown'
  const byRole = [...byRoleMap.values()].map(rb => ({
    role: rb.role,
    requestCount: rb.requestCount,
    sessionCount: rb.sessionIds.size,
    addedTokens: rb.addedTokens,
    cacheReadTokens: rb.cacheReadTokens,
    estimatedCostUsd: rb.pricedCount > 0 ? rb.costSum : null,
    unknownCostRequests: rb.unknownCostRequests,
    tokenSharePct: addedTokens > 0 ? round1((rb.addedTokens / addedTokens) * 100) : null
  })).sort((a, b) => b.addedTokens - a.addedTokens || b.requestCount - a.requestCount)

  return {
    requestCount: total,
    sessionCount: sessionIds.size,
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
    costStatus,
    costCoveragePct,
    unknownCostRequests,
    unknownPriceModels: [...unknownPriceModels].sort(),
    pricingCoverage: {
      priced: pricedCount,
      unpriced: unknownCostRequests,
      total,
      pct: costCoveragePct
    },
    byRole
  }
}

function runCmd(bin, args, { cwd, timeout = 25_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const res = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout, maxBuffer })
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: res.stdout || '',
    stderr: (res.stderr || res.error?.message || '').trim()
  }
}

function runJson(bin, args, opts) {
  const res = runCmd(bin, args, opts)
  if (!res.ok) return { ok: false, error: res.stderr || `exit ${res.status}`, data: null }
  try {
    return { ok: true, error: null, data: JSON.parse(res.stdout) }
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${err.message}`, data: null }
  }
}

function repoFromUrl(url) {
  const m = String(url || '').trim().match(/github\.com[:/]([a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+?)(?:\.git)?$/i)
  return m ? m[1] : null
}

export function findInsighterBin(explicit, env = process.env) {
  const candidates = []
  if (explicit) candidates.push({ bin: explicit, prefix: [] })
  if (env.ORCA_INSIGHTER_BIN) candidates.push({ bin: env.ORCA_INSIGHTER_BIN, prefix: [] })

  const whichRes = runCmd('which', ['orca-insighter'], { timeout: 2000 })
  if (whichRes.ok && whichRes.stdout.trim()) {
    candidates.push({ bin: whichRes.stdout.trim().split('\n')[0], prefix: [] })
  }

  const pluginRoots = [
    join(homedir(), 'Library', 'Application Support', 'orca'),
    join(homedir(), '.orca')
  ]
  for (const root of pluginRoots) {
    if (!existsSync(root)) continue
    try {
      for (const sub of ['plugins', 'orca-plugins']) {
        const dir = join(root, sub)
        if (!existsSync(dir)) continue
        for (const entry of readdirSync(dir)) {
          const p = join(dir, entry, 'bin', 'orca-insighter.mjs')
          if (existsSync(p)) candidates.push({ bin: process.execPath, prefix: [p] })
        }
      }
    } catch {}
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const siblingCandidates = [
    resolve(scriptDir, '../../../../orca-insighter/bin/orca-insighter.mjs'),
    join(homedir(), 'workspace', 'orca-insighter', 'bin', 'orca-insighter.mjs')
  ]
  for (const p of siblingCandidates) {
    if (existsSync(p)) candidates.push({ bin: process.execPath, prefix: [p] })
  }

  for (const c of candidates) {
    if (c.prefix.length ? existsSync(c.prefix[0]) : (c.bin.startsWith('/') ? existsSync(c.bin) : true)) {
      return c
    }
  }
  return null
}

const MAX_REQUEST_PAGE_LIMIT = 100
const MAX_REQUEST_PAGES = 200

function callInsighter(runner, args, { cwd, timeout = 30_000 } = {}) {
  return runJson(runner.bin, [...runner.prefix, ...args], { cwd, timeout })
}

/**
 * Bounded cursor-paginated fetch for `orca-insighter requests`.
 * Enforces MAX_REQUEST_PAGE_LIMIT (100), stops early once sorted timestamps precede
 * windowSpec.startMs, and surfaces explicit truncation metadata when capped or failing mid-stream.
 */
export function fetchInsighterRequests(
  runner,
  scopeFlags,
  {
    upstreamRange = '7d',
    windowSpec = null,
    maxPages = MAX_REQUEST_PAGES,
    pageLimit = MAX_REQUEST_PAGE_LIMIT,
    repoLabel = null
  } = {}
) {
  const limit = Math.max(1, Math.min(MAX_REQUEST_PAGE_LIMIT, Math.floor(Number(pageLimit) || MAX_REQUEST_PAGE_LIMIT)))
  const pageCap = Math.max(1, Math.floor(Number(maxPages) || MAX_REQUEST_PAGES))
  const seenKeys = new Set()
  const seenCursors = new Set()
  const items = []
  let cursor = null
  let totalMatched = null
  let truncated = false
  let error = null

  for (let page = 1; page <= pageCap; page++) {
    const args = ['requests', ...scopeFlags]
    if (upstreamRange) args.push('--range', upstreamRange)
    args.push('--sort', 'time_desc', '--limit', String(limit))
    if (cursor) args.push('--cursor', cursor)
    args.push('--json')

    const res = callInsighter(runner, args, { timeout: 30_000 })
    if (!res.ok) {
      error = res.error || 'requests_failed'
      if (page === 1) {
        return { ok: false, items: null, totalMatched: null, truncated: false, error }
      }
      truncated = true
      break
    }

    const data = res.data || {}
    if (totalMatched === null && typeof data.totalMatched === 'number' && Number.isFinite(data.totalMatched)) {
      totalMatched = data.totalMatched
    }
    const pageItems = Array.isArray(data.items) ? data.items : []
    if (!pageItems.length) break

    let pageOldestTs = Infinity
    for (const rawItem of pageItems) {
      if (!rawItem || typeof rawItem !== 'object') continue
      const tsMs = parseTimestampMs(rawItem.timestampMs ?? rawItem.timestamp ?? rawItem.ts)
      if (tsMs !== null && tsMs < pageOldestTs) pageOldestTs = tsMs
      const key = tsMs !== null ? requestDedupeKey(rawItem, tsMs) : null
      if (key !== null) {
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
      }
      items.push(repoLabel && !rawItem.repo ? { ...rawItem, repo: repoLabel } : rawItem)
    }

    const hasMore = Boolean(data.hasMore && data.nextCursor)
    if (!hasMore) break
    if (windowSpec?.strictFilter && windowSpec.startMs !== null && Number.isFinite(pageOldestTs) && pageOldestTs < windowSpec.startMs) {
      break
    }
    const nextCursor = String(data.nextCursor)
    if (seenCursors.has(nextCursor)) {
      truncated = true
      error = 'cursor_loop_detected'
      break
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
    if (page === pageCap) {
      truncated = true
    }
  }

  return {
    ok: true,
    items,
    totalMatched: totalMatched !== null ? totalMatched : items.length,
    truncated,
    error
  }
}

function gitCommonDir(repoPath) {
  if (!repoPath || !existsSync(repoPath)) return null
  const r = runCmd('git', ['rev-parse', '--git-common-dir'], { cwd: repoPath, timeout: 2000 })
  return r.ok && r.stdout.trim() ? resolve(repoPath, r.stdout.trim()) : null
}

function detectGithubRepo(repoRoot) {
  if (!repoRoot || !existsSync(repoRoot)) return null
  const origin = runCmd('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, timeout: 2000 })
  const fromOrigin = origin.ok ? repoFromUrl(origin.stdout) : null
  if (fromOrigin) return fromOrigin
  const remotes = runCmd('git', ['remote', '-v'], { cwd: repoRoot, timeout: 2000 })
  if (!remotes.ok) return null
  for (const line of remotes.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 2) continue
    const found = repoFromUrl(parts[1])
    if (found) return found
  }
  return null
}

function resolveGitTreeSha(repoRoot, commitSha) {
  if (!repoRoot || !existsSync(repoRoot) || typeof commitSha !== 'string') return null
  const clean = commitSha.trim()
  if (!HEX_SHA_RE.test(clean)) return null
  const r = runCmd('git', ['rev-parse', `${clean}^{tree}`], { cwd: repoRoot, timeout: 3000 })
  if (!r.ok) return null
  return normSha40(r.stdout)
}

function parseIssueRefs(text) {
  const issues = new Set()
  const re = /(?:closes?|fixes?|resolves?|refs?)\s+#(\d+)/gi
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const n = Number(m[1])
    if (Number.isInteger(n) && n > 0) issues.add(n)
  }
  return [...issues].sort((a, b) => a - b)
}

function parsePrNumberFromSubject(subject) {
  const s = String(subject || '').trim()
  const mMerge = s.match(/^Merge pull request #(\d+)\b/i)
  if (mMerge) return Number(mMerge[1])
  const mSquash = s.match(/\(#(\d+)\)\s*$/)
  if (mSquash) return Number(mSquash[1])
  return null
}

/**
 * Local Git first-parent delivery discovery (merge commits & squash commits).
 * Falls back cleanly across main repo + --extra-repo when worktrees are deleted.
 */
export function discoverGitDeliveries(repoRoots, { sinceMs = null, untilMs = null, repoLabels = null } = {}) {
  const roots = [...new Set((repoRoots || []).filter(p => p && existsSync(p)).map(p => resolve(p)))]
  const deliveries = []
  const seenKeys = new Set()
  const seenRepoShas = new Set()
  const sourceErrors = []
  const reposChecked = []

  const resolveRefsForRoot = root => {
    const mainlineCandidates = []
    const symOriginHead = runCmd('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd: root, timeout: 2000 })
    if (symOriginHead.ok && symOriginHead.stdout.trim()) {
      mainlineCandidates.push(symOriginHead.stdout.trim())
    }
    for (const fallbackRef of ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']) {
      const check = runCmd('git', ['rev-parse', '--verify', '--quiet', fallbackRef], { cwd: root, timeout: 2000 })
      if (check.ok && check.stdout.trim()) mainlineCandidates.push(fallbackRef)
    }
    const seenTipShas = new Set()
    const refs = []
    for (const ref of mainlineCandidates) {
      const tip = runCmd('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: root, timeout: 2000 })
      if (!tip.ok || !tip.stdout.trim()) continue
      const tipSha = normSha40(tip.stdout) || tip.stdout.trim()
      if (seenTipShas.has(tipSha)) continue
      seenTipShas.add(tipSha)
      refs.push(ref)
    }
    // Only fall back to HEAD when no known mainline ref exists (prevents unmerged feature-branch HEAD from hijacking mainline PR keys).
    if (!refs.length) {
      return ['HEAD']
    }
    return refs
  }

  for (const root of roots) {
    const refs = resolveRefsForRoot(root)
    const repo = repoLabels?.get(root) || detectGithubRepo(root) || basename(root)
    let rootOk = false
    const rootErrs = []

    for (const ref of refs) {
      const args = ['log', '--first-parent', ref, `--format=%x1e%H${GIT_FLD_SEP}%P${GIT_FLD_SEP}%ct${GIT_FLD_SEP}%s${GIT_FLD_SEP}%B`]
      if (sinceMs !== null && sinceMs !== undefined) args.push(`--since=${Math.floor(sinceMs / 1000) - 60}`)
      if (untilMs !== null && untilMs !== undefined) args.push(`--until=${Math.ceil(untilMs / 1000) + 60}`)
      const res = runCmd('git', args, { cwd: root, timeout: 10_000 })
      if (!res.ok) {
        rootErrs.push(`git_first_parent:${basename(root)}:${ref}:${res.stderr || `exit_${res.status}`}`)
        continue
      }
      rootOk = true
      for (const rec of res.stdout.split(GIT_REC_SEP)) {
        if (!rec.trim()) continue
        const parts = rec.split(GIT_FLD_SEP)
        if (parts.length < 4) continue
        const [shaRaw, parentsRaw, ctRaw, subject, body = ''] = parts
        const mergeCommitSha = normSha40(shaRaw)
        const commitMs = Number(ctRaw) * 1000
        if (!mergeCommitSha || !Number.isFinite(commitMs)) continue
        if ((sinceMs !== null || untilMs !== null) && !isInTimeWindow(commitMs, sinceMs, untilMs)) continue
        const prNumber = parsePrNumberFromSubject(subject)
        if (!prNumber) continue
        const key = `${repo}#${prNumber}`
        const repoShaKey = `${repo}::${mergeCommitSha}`
        if (seenRepoShas.has(repoShaKey) || seenKeys.has(key)) continue
        seenRepoShas.add(repoShaKey)
        seenKeys.add(key)
        const parents = String(parentsRaw || '').trim().split(/\s+/).filter(Boolean)
        const mergeTreeSha = resolveGitTreeSha(root, mergeCommitSha)
        deliveries.push({
          key,
          repo,
          repoRoot: root,
          prNumber,
          title: String(subject || '').trim() || null,
          mergedAt: new Date(commitMs).toISOString(),
          mergedAtMs: commitMs,
          mergeCommitSha,
          mergeTreeSha,
          mergeKind: parents.length >= 2 ? 'merge' : 'squash',
          issues: parseIssueRefs(`${subject}\n${body}`),
          source: 'git_first_parent'
        })
      }
    }

    if (rootOk) reposChecked.push(root)
    else sourceErrors.push(...rootErrs)
  }

  return { available: reposChecked.length > 0, reposChecked, deliveries, sourceErrors }
}

function loadSkillsLock(repoRoot) {
  if (!repoRoot || !existsSync(repoRoot)) return null
  const lock = readJsonSafe(join(repoRoot, 'skills-lock.json'))
  if (!lock || typeof lock !== 'object' || !lock.skills) return null
  const entries = {}
  for (const name of TRACKED_SKILLS) {
    if (lock.skills[name]) {
      entries[name] = {
        hash: lock.skills[name].computedHash || null,
        commit: lock.skills[name].commit || null
      }
    }
  }
  const primaryHash = entries['jsk-workflow-orca']?.hash || entries['jsk-pr']?.hash || entries['jsk-retro']?.hash || null
  return {
    version: lock.version || null,
    repoRoot: resolve(repoRoot),
    primaryHash,
    skills: entries,
    drift: false
  }
}

function classifyMergeGateRecord(ev, fallbackRepo = null) {
  const mode = ev.mode === 'watch' || ev.mode === 'single' ? ev.mode : 'unknown'
  const outcome = typeof ev.outcome === 'string' ? ev.outcome.trim().toLowerCase() : null
  const result = typeof ev.result === 'string' ? ev.result.trim().toLowerCase() : null
  const reasonText = `${ev.reason || ''} ${ev.errorKind || ''} ${ev.detail || ''} ${ev.summary || ''}`

  let classification = 'unknown'
  if (ev.wrongDir === true || ev.errorKind === 'wrong_dir' || outcome === 'wrong_dir' || result === 'wrong_dir' || /wrong[_ ]dir|错误目录/i.test(reasonText)) {
    classification = 'wrong_dir'
  } else if (ev.sameTreeRerun === true || ev.rerunKind === 'same_tree' || outcome === 'same_tree_rerun' || result === 'same_tree_rerun') {
    classification = 'same_tree_rerun'
  } else if (outcome === 'drift' || result === 'drift' || outcome === 'stale_base' || result === 'stale_base' || ev.drift === true || ev.reason === 'stale_base' || /stale[_ ]base|基线漂移/i.test(reasonText)) {
    classification = 'stale_base'
  } else if (outcome === 'timeout' || result === 'timeout') {
    classification = 'timeout'
  } else if (outcome === 'pass' || result === 'pass') {
    classification = 'pass'
  } else if (ev.hardFail === true || outcome === 'fail' || result === 'fail') {
    classification = 'blocked'
  } else if (['blocked', 'checks_failed', 'conflict'].includes(outcome) || ['blocked', 'checks_failed', 'conflict'].includes(result)) {
    classification = ev.hardFail === false ? 'waiting' : 'blocked'
  } else if (['waiting', 'pending', 'in_progress'].includes(outcome) || ['waiting', 'pending', 'in_progress'].includes(result) || ev.waiting === true || ev.pending === true || ev.hardFail === false) {
    classification = 'waiting'
  }

  const repo = (typeof ev.repo === 'string' && ev.repo.trim()) ? ev.repo.trim() : fallbackRepo
  const prRaw = ev.prNumber ?? ev.pr
  const prNumber = Number.isInteger(Number(prRaw)) && Number(prRaw) > 0 ? Number(prRaw) : null
  const deliveryKey = repo && prNumber ? `${repo}#${prNumber}` : (ev.deliveryKey || null)
  const treeSha = normSha40(ev.treeSha ?? ev.passTreeSha)
  const onlyCiGreen = Boolean(ev.onlyCiGreen)
  const onlyPassText = Boolean(ev.onlyPassText || (classification === 'pass' && !treeSha && !ev.mergeCommitSha))
  const tsMs = parseTimestampMs(ev.ts)
  const isTerminal = ['pass', 'blocked', 'stale_base', 'timeout', 'wrong_dir'].includes(classification)
  const dedupeKey = ev.eventId || sha256([
    'mg',
    repo || '',
    prNumber ?? '',
    mode,
    classification,
    outcome || '',
    result || '',
    normSha40(ev.headSha) || ev.headSha || '',
    normSha40(ev.baseSha) || ev.baseSha || '',
    treeSha || '',
    tsMs ?? ''
  ].join('|'))

  return {
    eventId: `mg_${dedupeKey.slice(0, 16)}`,
    dedupeKey,
    ts: tsMs !== null ? new Date(tsMs).toISOString() : (ev.ts || null),
    tsMs,
    mode,
    classification,
    isTerminal,
    outcome,
    result,
    repo,
    prNumber,
    deliveryKey,
    baseRef: ev.baseRef || null,
    baseSha: normSha40(ev.baseSha) || ev.baseSha || null,
    remoteBaseSha: normSha40(ev.remoteBaseSha) || ev.remoteBaseSha || null,
    headSha: normSha40(ev.headSha) || ev.headSha || null,
    mergeCommitSha: normSha40(ev.mergeCommitSha) || ev.mergeCommitSha || null,
    treeSha,
    onlyCiGreen,
    onlyPassText,
    blockCount: finiteNum(ev.blockCount) ?? 0,
    timeoutSec: finiteNum(ev.timeoutSec),
    hardFail: Boolean(ev.hardFail),
    pending: Boolean(ev.pending || ev.waiting || classification === 'waiting'),
    drift: Boolean(ev.drift || classification === 'stale_base'),
    sessionKey: ev.sessionKey || null,
    runId: ev.runId || null,
    skillHash: ev.skillHash || null,
    detail: ev.detail || ev.summary || ev.reason || null,
    refs: Array.isArray(ev.refs) ? ev.refs : []
  }
}

function classifyMergeGateLegacy(ev) {
  if (!ev || ev.kind !== 'merge_gate') return null
  const cls = classifyMergeGateRecord(ev).classification
  if (cls === 'stale_base') return 'drift'
  if (cls === 'timeout') return 'timeout'
  if (cls === 'pass') return 'pass'
  if (cls === 'waiting') return 'pending'
  if (cls === 'blocked' || cls === 'wrong_dir') return 'blocked'
  return null
}

function summarizeJskEvents(events) {
  const summary = {
    totalEvents: events.length,
    guardDeniedCount: 0,
    handoffOkCount: 0,
    handoffFailedCount: 0,
    compactionCount: 0,
    skillDriftCount: 0,
    checkpointConflicts: 0,
    mergeGateDriftCount: 0,
    mergeGateBlockedCount: 0,
    mergeGatePendingCount: 0,
    mergeGateTimeoutCount: 0,
    mergeGateWrongDirCount: 0,
    mergeGateSameTreeRerunCount: 0
  }
  for (const ev of events) {
    if (ev.kind === 'guard_denied') summary.guardDeniedCount++
    else if (ev.kind === 'handoff') ev.ok ? summary.handoffOkCount++ : summary.handoffFailedCount++
    else if (ev.kind === 'compaction' && ev.mode === 'post') summary.compactionCount++
    else if (ev.kind === 'skill_drift') summary.skillDriftCount++
    else if (ev.kind === 'checkpoint') {
      if (ev.action === 'conflict') summary.checkpointConflicts++
    } else if (ev.kind === 'merge_gate') {
      const rec = classifyMergeGateRecord(ev)
      if (rec.classification === 'stale_base') summary.mergeGateDriftCount++
      else if (rec.classification === 'blocked') summary.mergeGateBlockedCount++
      else if (rec.classification === 'waiting') summary.mergeGatePendingCount++
      else if (rec.classification === 'timeout') summary.mergeGateTimeoutCount++
      else if (rec.classification === 'wrong_dir') summary.mergeGateWrongDirCount++
      else if (rec.classification === 'same_tree_rerun') summary.mergeGateSameTreeRerunCount++
    }
  }
  return summary
}

function loadLocalJskEvidenceForRoot(repoRoot, { sinceMs = null, untilMs = null } = {}) {
  const empty = {
    hasEvents: false,
    sessionsDir: null,
    events: [],
    invalidTimestampEvents: 0,
    eventsBySessionKey: new Map(),
    eventsByRunId: new Map(),
    metaBySessionKey: new Map(),
    lockFlagsBySessionKey: new Map(),
    checkpointEvents: [],
    mergeGateEvents: [],
    lastFires: {},
    repoLabel: null,
    summary: summarizeJskEvents([])
  }
  if (!repoRoot || !existsSync(repoRoot)) return empty

  const common = gitCommonDir(repoRoot)
  const sessionsDir = common ? join(common, 'jsk-sessions') : join(repoRoot, '.jsk', 'sessions')
  const repoLabel = detectGithubRepo(repoRoot) || basename(repoRoot)
  if (!existsSync(sessionsDir)) return { ...empty, sessionsDir, repoLabel }

  const rawEvents = [
    ...readJsonlLines(join(sessionsDir, 'events.jsonl.1')),
    ...readJsonlLines(join(sessionsDir, 'events.jsonl'))
  ]
  const hasWindow = sinceMs !== null || untilMs !== null
  let invalidTimestampEvents = 0
  const events = rawEvents
    .filter(ev => {
      const t = parseTimestampMs(ev?.ts)
      if (t === null) {
        if (hasWindow) {
          invalidTimestampEvents++
          return false
        }
        return true
      }
      return isInTimeWindow(t, sinceMs, untilMs)
    })
    .map(ev => (ev.repo ? ev : { ...ev, _repoHint: repoLabel }))

  const eventsBySessionKey = new Map()
  const eventsByRunId = new Map()
  const checkpointEvents = []
  const mergeGateEvents = []

  for (const ev of events) {
    if (ev.sessionKey) {
      let arr = eventsBySessionKey.get(ev.sessionKey)
      if (!arr) eventsBySessionKey.set(ev.sessionKey, arr = [])
      arr.push(ev)
    }
    if (ev.runId) {
      let arr = eventsByRunId.get(ev.runId)
      if (!arr) eventsByRunId.set(ev.runId, arr = [])
      arr.push(ev)
    }
    if (ev.kind === 'checkpoint') checkpointEvents.push(ev)
    else if (ev.kind === 'merge_gate') mergeGateEvents.push(ev)
  }

  const metaBySessionKey = new Map()
  const lockFlagsBySessionKey = new Map()
  const lastFires = {}
  try {
    for (const name of readdirSync(sessionsDir)) {
      const mMeta = name.match(/^([a-f0-9]{64})\.meta\.json$/)
      if (mMeta) {
        const parsed = readJsonSafe(join(sessionsDir, name))
        if (parsed) metaBySessionKey.set(mMeta[1], parsed)
        continue
      }
      const mLock = name.match(/^([a-f0-9]{64})\.(softWarned|wrapWarned)\.lock$/)
      if (mLock) {
        let s = lockFlagsBySessionKey.get(mLock[1])
        if (!s) lockFlagsBySessionKey.set(mLock[1], s = new Set())
        s.add(mLock[2])
        continue
      }
      const mLf = name.match(/^last-fire-(.+)\.json$/)
      if (mLf) {
        const parsed = readJsonSafe(join(sessionsDir, name))
        if (parsed) lastFires[mLf[1]] = parsed
      }
    }
  } catch {}

  return {
    hasEvents: rawEvents.length > 0,
    sessionsDir,
    events,
    invalidTimestampEvents,
    eventsBySessionKey,
    eventsByRunId,
    metaBySessionKey,
    lockFlagsBySessionKey,
    checkpointEvents,
    mergeGateEvents,
    lastFires,
    repoLabel,
    summary: summarizeJskEvents(events)
  }
}

function loadLocalJskEvidence(repoRoots, opts = {}) {
  const roots = [...new Set((Array.isArray(repoRoots) ? repoRoots : [repoRoots]).filter(p => p && existsSync(p)).map(p => resolve(p)))]
  if (roots.length === 0) return loadLocalJskEvidenceForRoot(null, opts)
  if (roots.length === 1) return loadLocalJskEvidenceForRoot(roots[0], opts)

  const merged = {
    hasEvents: false,
    sessionsDir: null,
    events: [],
    invalidTimestampEvents: 0,
    eventsBySessionKey: new Map(),
    eventsByRunId: new Map(),
    metaBySessionKey: new Map(),
    lockFlagsBySessionKey: new Map(),
    checkpointEvents: [],
    mergeGateEvents: [],
    lastFires: {},
    summary: null
  }
  const seenEvents = new Set()
  for (const root of roots) {
    const part = loadLocalJskEvidenceForRoot(root, opts)
    if (part.hasEvents) merged.hasEvents = true
    if (!merged.sessionsDir && part.sessionsDir) merged.sessionsDir = part.sessionsDir
    merged.invalidTimestampEvents += part.invalidTimestampEvents
    for (const ev of part.events) {
      const k = ev.eventId || sha256(JSON.stringify(ev))
      if (seenEvents.has(k)) continue
      seenEvents.add(k)
      merged.events.push(ev)
      if (ev.sessionKey) {
        let arr = merged.eventsBySessionKey.get(ev.sessionKey)
        if (!arr) merged.eventsBySessionKey.set(ev.sessionKey, arr = [])
        arr.push(ev)
      }
      if (ev.runId) {
        let arr = merged.eventsByRunId.get(ev.runId)
        if (!arr) merged.eventsByRunId.set(ev.runId, arr = [])
        arr.push(ev)
      }
      if (ev.kind === 'checkpoint') merged.checkpointEvents.push(ev)
      else if (ev.kind === 'merge_gate') merged.mergeGateEvents.push(ev)
    }
    for (const [k, v] of part.metaBySessionKey) merged.metaBySessionKey.set(k, v)
    for (const [k, v] of part.lockFlagsBySessionKey) merged.lockFlagsBySessionKey.set(k, v)
    Object.assign(merged.lastFires, part.lastFires)
  }
  merged.summary = summarizeJskEvents(merged.events)
  return merged
}

function fetchGitWindowSummary(repoRoots, { sinceMs = null, untilMs = null } = {}) {
  const roots = [...new Set((repoRoots || []).filter(p => p && existsSync(p)).map(p => resolve(p)))]
  if (!roots.length) {
    return { available: false, reposChecked: [], commitsCount: 0, filesChanged: 0, insertions: 0, deletions: 0, windowFiltered: sinceMs !== null || untilMs !== null }
  }
  const seenCommits = new Set()
  const changedFiles = new Set()
  const reposChecked = []
  let insertions = 0
  let deletions = 0

  for (const root of roots) {
    const args = ['log', '--all', '--no-merges', '--format=__COMMIT__%H%x09%ct', '--numstat']
    if (sinceMs !== null) args.push(`--since=${Math.floor(sinceMs / 1000)}`)
    if (untilMs !== null) args.push(`--until=${Math.ceil(untilMs / 1000)}`)
    const res = runCmd('git', args, { cwd: root, timeout: 10_000 })
    if (!res.ok) continue
    reposChecked.push(root)
    let activeSha = null
    let includeCurrent = false
    for (const line of res.stdout.split('\n')) {
      if (line.startsWith('__COMMIT__')) {
        const [sha, ctStr] = line.slice('__COMMIT__'.length).split('\t')
        const commitMs = Number(ctStr) * 1000
        activeSha = sha
        includeCurrent = Boolean(sha && !seenCommits.has(sha) && (sinceMs === null && untilMs === null ? true : isInTimeWindow(commitMs, sinceMs, untilMs)))
        if (includeCurrent) seenCommits.add(sha)
        continue
      }
      if (!includeCurrent || !activeSha || !line.trim()) continue
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const ins = Number(parts[0])
      const del = Number(parts[1])
      if (Number.isFinite(ins)) insertions += ins
      if (Number.isFinite(del)) deletions += del
      const filePath = parts.slice(2).join('\t').trim()
      if (filePath) changedFiles.add(`${root}::${filePath}`)
    }
  }

  return {
    available: reposChecked.length > 0,
    reposChecked,
    commitsCount: seenCommits.size,
    filesChanged: changedFiles.size,
    insertions,
    deletions,
    windowFiltered: sinceMs !== null || untilMs !== null
  }
}

function fetchGhPrSummaryForRepo(repoRoot, { noGh = false, sinceMs = null, untilMs = null, limit = DEFAULT_GH_LIMIT } = {}) {
  if (noGh || !repoRoot || !existsSync(repoRoot)) {
    return { available: false, prs: [], repo: null, ghTruncated: false, reason: noGh ? 'disabled' : 'no_repo' }
  }
  const repo = detectGithubRepo(repoRoot)
  if (!repo) return { available: false, prs: [], repo: null, ghTruncated: false, reason: 'no_github_remote' }
  const res = runJson('gh', [
    'pr', 'list', '--repo', repo, '--state', 'all', '--limit', String(limit),
    '--json', 'number,title,headRefName,state,createdAt,updatedAt,mergedAt,closedAt,mergeCommit,reviewDecision,statusCheckRollup'
  ], { cwd: repoRoot, timeout: 10_000 })
  if (!res.ok || !Array.isArray(res.data)) {
    return { available: false, prs: [], repo, ghTruncated: false, reason: res.error || 'gh_failed' }
  }
  const ghTruncated = res.data.length >= limit
  const hasWindow = sinceMs !== null || untilMs !== null
  const allPrs = res.data.map(pr => {
    const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : []
    const failedChecks = checks.filter(c => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED'].includes(String(c.conclusion || c.state || '').toUpperCase())).length
    const activityIso = pr.mergedAt || pr.closedAt || pr.updatedAt || pr.createdAt || null
    const mergeCommitSha = normSha40(pr.mergeCommit?.oid || pr.mergeCommitSha)
    return {
      key: `${repo}#${pr.number}`,
      repo,
      number: pr.number,
      prNumber: pr.number,
      title: pr.title || null,
      headRefName: pr.headRefName || null,
      state: pr.state || null,
      createdAt: pr.createdAt || null,
      updatedAt: pr.updatedAt || null,
      mergedAt: pr.mergedAt || null,
      closedAt: pr.closedAt || null,
      mergeCommitSha,
      activityAt: activityIso,
      reviewDecision: pr.reviewDecision || null,
      totalChecks: checks.length,
      failedChecks
    }
  })
  let invalidTimestampPrs = 0
  const prs = hasWindow
    ? allPrs.filter(pr => {
      const t = parseTimestampMs(pr.activityAt)
      if (t === null) {
        invalidTimestampPrs++
        return false
      }
      return isInTimeWindow(t, sinceMs, untilMs)
    })
    : allPrs
  const mergedCount = prs.filter(p => p.state === 'MERGED' || Boolean(p.mergedAt)).length
  const failedCheckPrCount = prs.filter(p => p.failedChecks > 0).length
  return {
    available: true,
    prs,
    repo,
    totalFetched: allPrs.length,
    limit,
    ghTruncated,
    mergedCount,
    failedCheckPrCount,
    invalidTimestampPrs,
    windowFiltered: hasWindow,
    reason: null
  }
}

function fetchGhPrSummaryMulti(repoRoots, opts = {}) {
  const roots = [...new Set((Array.isArray(repoRoots) ? repoRoots : [repoRoots]).filter(p => p && existsSync(p)).map(p => resolve(p)))]
  if (!roots.length) {
    return { available: false, prs: [], repos: [], repo: null, ghTruncated: false, invalidTimestampPrs: 0, sourceErrors: [], reason: opts.noGh ? 'disabled' : 'no_repo' }
  }
  const seenRepos = new Set()
  const allPrs = []
  const repos = []
  const sourceErrors = []
  let available = false
  let ghTruncated = false
  let invalidTimestampPrs = 0
  let lastReason = null
  for (const root of roots) {
    const res = fetchGhPrSummaryForRepo(root, opts)
    if (res.repo && seenRepos.has(res.repo)) continue
    if (res.repo) seenRepos.add(res.repo)
    if (!res.available) {
      lastReason = res.reason
      if (res.reason && !['disabled', 'no_repo', 'no_github_remote'].includes(res.reason)) {
        sourceErrors.push(`gh:${res.repo || basename(root)}:${res.reason}`)
      }
      continue
    }
    available = true
    repos.push(res.repo)
    if (res.ghTruncated) ghTruncated = true
    invalidTimestampPrs += res.invalidTimestampPrs || 0
    allPrs.push(...res.prs)
  }
  return {
    available,
    repo: repos[0] || null,
    repos,
    prs: allPrs,
    totalFetched: allPrs.length,
    mergedCount: allPrs.filter(p => p.state === 'MERGED' || Boolean(p.mergedAt)).length,
    failedCheckPrCount: allPrs.filter(p => p.failedChecks > 0).length,
    ghTruncated,
    invalidTimestampPrs,
    windowFiltered: opts.sinceMs !== null || opts.untilMs !== null,
    sourceErrors,
    reason: available ? null : lastReason
  }
}

const BUNDLE_META_OBJECT_KEYS = new Set(['catalog', 'scopeRetro', 'annotations', 'versionEvidence', 'skillsLock'])

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v))
}

function validateAndNormalizeBundleEntry(key, val) {
  if (val === null || val === undefined) return { kind: 'absent', value: null, error: null }
  if (key === 'requests' || key === 'deliveries' || key === 'events' || key === 'majorEvents') {
    return Array.isArray(val)
      ? { kind: 'work', value: val, error: null }
      : { kind: 'invalid', value: null, error: `bundle_invalid_shape:${key}` }
  }
  if (key === 'runs') {
    if (Array.isArray(val)) return { kind: 'work', value: { runs: val }, error: null }
    if (isPlainObject(val) && Array.isArray(val.runs)) return { kind: 'work', value: val, error: null }
    return { kind: 'invalid', value: null, error: 'bundle_invalid_shape:runs.runs' }
  }
  if (key === 'sessions') {
    if (Array.isArray(val)) return { kind: 'work', value: { items: val }, error: null }
    if (isPlainObject(val) && Array.isArray(val.items)) return { kind: 'work', value: val, error: null }
    return { kind: 'invalid', value: null, error: 'bundle_invalid_shape:sessions.items' }
  }
  if (key === 'runRetros') {
    if (isPlainObject(val) && Object.values(val).every(isPlainObject)) {
      return { kind: 'work', value: val, error: null }
    }
    return { kind: 'invalid', value: null, error: 'bundle_invalid_shape:runRetros' }
  }
  if (BUNDLE_META_OBJECT_KEYS.has(key)) {
    return isPlainObject(val)
      ? { kind: 'meta', value: val, error: null }
      : { kind: 'invalid', value: null, error: `bundle_invalid_shape:${key}` }
  }
  return { kind: 'ignored', value: val, error: null }
}

function readJsonStrict(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`JSON 内容不是对象或数组: ${file}`)
  }
  return parsed
}

function loadBundle(bundlePath) {
  const full = resolve(bundlePath)
  if (!existsSync(full)) throw new Error(`bundle 路径不存在: ${full}`)
  const isDir = statSync(full).isDirectory()
  if (!isDir) {
    let data
    try {
      data = readJsonStrict(full)
    } catch (err) {
      throw new Error(`all_required_sources_failed: bundle JSON 解析失败 (${full}): ${err?.message || err}`)
    }
    if (Array.isArray(data)) {
      throw new Error(`all_required_sources_failed: bundle JSON 须为对象 (${full})`)
    }
    const normalized = { ...data }
    const bundleErrors = []
    let validWorkDataSources = 0
    for (const [key, rawVal] of Object.entries(data)) {
      const check = validateAndNormalizeBundleEntry(key, rawVal)
      if (check.kind === 'work') {
        validWorkDataSources++
        normalized[key] = check.value
      } else if (check.kind === 'invalid') {
        bundleErrors.push(check.error)
        normalized[key] = key === 'runRetros' ? {} : null
      }
    }
    if (validWorkDataSources === 0) {
      throw new Error(`all_required_sources_failed: bundle JSON 不包含任何有效工作数据源 (${full})${bundleErrors.length ? ` [${bundleErrors.join('; ')}]` : ''}`)
    }
    if (bundleErrors.length) {
      Object.defineProperty(normalized, '_sourceErrors', { value: bundleErrors, enumerable: false })
    }
    return normalized
  }

  let validWorkDataSources = 0
  const bundleErrors = []
  const runRetros = {}
  const runsDir = join(full, 'run-retros')
  if (existsSync(runsDir) && statSync(runsDir).isDirectory()) {
    for (const f of readdirSync(runsDir)) {
      if (!f.endsWith('.json')) continue
      const fPath = join(runsDir, f)
      try {
        const parsed = readJsonStrict(fPath)
        if (isPlainObject(parsed)) {
          runRetros[parsed.subject?.id || f.replace(/\.json$/, '')] = parsed
          validWorkDataSources++
        } else {
          bundleErrors.push(`bundle_invalid_shape:run-retros/${f}`)
        }
      } catch {
        bundleErrors.push(`bundle_corrupt:run-retros/${f}`)
      }
    }
  }
  const readDirEntry = (key, filename) => {
    const fPath = join(full, filename)
    if (!existsSync(fPath)) return null
    try {
      const parsed = readJsonStrict(fPath)
      const check = validateAndNormalizeBundleEntry(key, parsed)
      if (check.kind === 'work') {
        validWorkDataSources++
        return check.value
      }
      if (check.kind === 'meta') {
        return check.value
      }
      if (check.kind === 'invalid') {
        bundleErrors.push(check.error)
        return null
      }
      return parsed
    } catch {
      bundleErrors.push(`bundle_corrupt:${filename}`)
      return null
    }
  }
  const loaded = {
    catalog: readDirEntry('catalog', 'catalog.json'),
    runs: readDirEntry('runs', 'runs.json'),
    sessions: readDirEntry('sessions', 'sessions.json'),
    scopeRetro: readDirEntry('scopeRetro', 'scope-retro.json'),
    requests: readDirEntry('requests', 'requests.json'),
    deliveries: readDirEntry('deliveries', 'deliveries.json'),
    events: readDirEntry('events', 'events.json'),
    annotations: readDirEntry('annotations', 'annotations.json'),
    runRetros
  }
  if (validWorkDataSources === 0) {
    throw new Error(`all_required_sources_failed: bundle 目录无任何有效工作数据源 (${full})${bundleErrors.length ? ` [${bundleErrors.join('; ')}]` : ''}`)
  }
  if (bundleErrors.length) {
    Object.defineProperty(loaded, '_sourceErrors', { value: bundleErrors, enumerable: false })
  }
  return loaded
}

function resolveProjectMeta(catalog, { projectArg, worktreeArg }) {
  const projects = Array.isArray(catalog?.projects) ? catalog.projects : []
  const workspaces = Array.isArray(catalog?.workspaces) ? catalog.workspaces : []

  if (projectArg) {
    const hit = projects.find(p => p.id === projectArg || p.name === projectArg || p.repo === projectArg || (p.path && basename(p.path) === projectArg))
    if (hit) return hit
  }
  if (worktreeArg) {
    const normWt = resolve(worktreeArg)
    const ws = workspaces.find(w => w.path && resolve(w.path) === normWt)
    if (ws) {
      const p = projects.find(pr => pr.id === ws.projectId)
      if (p) return p
    }
    const slug = basename(normWt)
    const byName = projects.find(p => p.name && normWt.includes(`/workspaces/${p.name}/`))
    if (byName) return byName
    const byPath = projects.find(p => p.path && (normWt === resolve(p.path) || normWt.startsWith(resolve(p.path) + '/')))
    if (byPath) return byPath
    return { id: null, name: slug, path: existsSync(normWt) ? normWt : null }
  }
  return null
}

function resolveProjectsFromCatalog(catalog, projectFilters) {
  const projects = Array.isArray(catalog?.projects) ? catalog.projects : []
  if (!projectFilters.length) return []
  if (projectFilters.includes('all')) return projects
  const matched = []
  const seen = new Set()
  for (const key of projectFilters) {
    const hit = projects.find(p => p.id === key || p.name === key || p.repo === key || (p.path && basename(p.path) === key))
    if (hit) {
      const dedupe = hit.id || hit.repo || hit.name || hit.path
      if (!seen.has(dedupe)) {
        seen.add(dedupe)
        matched.push(hit)
      }
    } else if (!seen.has(key)) {
      seen.add(key)
      matched.push({ id: null, name: key, path: null })
    }
  }
  return matched
}

export function inferProjectFromWorkspacePaths(catalog, workspacePaths) {
  const paths = Array.isArray(workspacePaths) ? workspacePaths.filter(Boolean) : []
  if (!paths.length) return { projectMeta: null, repoRoot: null }
  let fallbackMeta = null
  for (const ws of paths) {
    const meta = resolveProjectMeta(catalog, { worktreeArg: ws })
    if (meta?.id) {
      return { projectMeta: meta, repoRoot: meta.path || (existsSync(ws) ? resolve(ws) : null) }
    }
    if (!fallbackMeta && meta) fallbackMeta = meta
  }
  const firstExisting = paths.find(p => existsSync(p))
  let repoRoot = fallbackMeta?.path || (firstExisting ? resolve(firstExisting) : null)
  if (repoRoot) {
    const common = gitCommonDir(repoRoot)
    if (common && basename(common) === '.git') repoRoot = dirname(common)
  }
  return { projectMeta: fallbackMeta, repoRoot }
}

function isValidRunReport(report, expectedRunId) {
  return Boolean(
    report &&
    typeof report === 'object' &&
    typeof report.subject?.id === 'string' &&
    report.subject.id.length > 0 &&
    report.subject.id === expectedRunId
  )
}

function selectRunsForDeepFetch(runs, maxRuns) {
  const arr = Array.isArray(runs) ? [...runs] : []
  arr.sort((a, b) => {
    const riskA = (a.unlinkedCount || 0) * 3 + (a.workerCount || 0)
    const riskB = (b.unlinkedCount || 0) * 3 + (b.workerCount || 0)
    const timeA = parseTimestampMs(a.endedAt) ?? parseTimestampMs(a.startedAt) ?? -Infinity
    const timeB = parseTimestampMs(b.endedAt) ?? parseTimestampMs(b.startedAt) ?? -Infinity
    const timeCmp = timeA === timeB ? 0 : (timeB > timeA ? 1 : -1)
    return (a.source === 'orca' ? 0 : 1) - (b.source === 'orca' ? 0 : 1) || riskB - riskA || timeCmp
  })
  return arr.slice(0, maxRuns)
}

function collectCoordinatorSessionIds(report, runMeta = null) {
  const ids = new Set()
  if (report?.subject?.coordinatorLink?.sessionId) ids.add(report.subject.coordinatorLink.sessionId)
  if (report?.subject?.coordinatorSessionId) ids.add(report.subject.coordinatorSessionId)
  for (const cl of report?.subject?.coordinatorLinks || []) if (cl?.sessionId) ids.add(cl.sessionId)
  if (runMeta?.coordinatorSessionId) ids.add(runMeta.coordinatorSessionId)
  return ids
}

function collectRunSessionIds(report, extraSessionIds = null, runMeta = null) {
  const ids = collectCoordinatorSessionIds(report, runMeta)
  for (const sid of report?.subject?.sessionIds || []) if (sid) ids.add(sid)
  for (const sid of report?.sessionIds || []) if (sid) ids.add(sid)
  for (const sid of report?._dispatchSessionIds || []) if (sid) ids.add(sid)
  for (const d of report?.dispatches || []) if (d?.sessionId) ids.add(d.sessionId)
  for (const sid of runMeta?.sessionIds || []) if (sid) ids.add(sid)
  for (const row of report?.breakdowns?.topSessions || []) if (row?.sessionId) ids.add(row.sessionId)
  for (const row of report?.breakdowns?.bottlenecks || []) if (row?.sessionId) ids.add(row.sessionId)
  for (const cs of report?.contextSamples || []) if (cs?.sessionId) ids.add(cs.sessionId)
  if (extraSessionIds) {
    for (const sid of extraSessionIds) if (sid) ids.add(sid)
  }
  return ids
}

function isStrongerCommittedCodeOutput(parentCode, twinCode) {
  if (!twinCode || !twinCode.attribution || twinCode.attribution === 'unavailable' || twinCode.attribution === 'uncommitted_only') {
    return false
  }
  const twinCommits = Number(twinCode.committed?.commitsCount ?? twinCode.commitsCount ?? 0)
  const twinLines = Number(twinCode.insertions || 0) + Number(twinCode.deletions || 0)
  if (twinCommits <= 0 || twinLines <= 0) return false
  return !parentCode ||
    !parentCode.attribution ||
    parentCode.attribution === 'unavailable' ||
    parentCode.attribution === 'uncommitted_only'
}

function mergeTwinCodeOutput(parentReport, twinReports) {
  let best = parentReport.codeOutput || null
  let bestLines = Number(best?.insertions || 0) + Number(best?.deletions || 0)
  let mergedFrom = null
  for (const twin of twinReports || []) {
    const twinCode = twin?.codeOutput || null
    if (!isStrongerCommittedCodeOutput(parentReport.codeOutput || null, twinCode)) continue
    const twinLines = Number(twinCode.insertions || 0) + Number(twinCode.deletions || 0)
    if (!mergedFrom || twinLines > bestLines) {
      best = twinCode
      bestLines = twinLines
      mergedFrom = String(twin.subject?.id || '').replace(/^session:/, '') || null
    }
  }
  if (!mergedFrom || !best) return parentReport.codeOutput || null
  const parentCost = finiteNum(parentReport.facts?.estimatedCostUsd)
  const costPer100LinesUsd = parentCost !== null && bestLines > 0
    ? round2(parentCost / (bestLines / 100))
    : null
  return {
    ...best,
    costPer100LinesUsd,
    mergedFromSessionId: mergedFrom
  }
}

function getReportTimeSpan(report, runMeta = null, sessItem = null) {
  const start = parseTimestampMs(report?.subject?.startedAt) ??
    parseTimestampMs(runMeta?.startedAt) ??
    parseTimestampMs(sessItem?.startedAt)
  const end = parseTimestampMs(report?.subject?.endedAt) ??
    parseTimestampMs(runMeta?.endedAt) ??
    parseTimestampMs(sessItem?.endedAt)
  if (start === null && end === null) return null
  const lo = start ?? end
  const hi = end ?? start
  return lo <= hi ? { start: lo, end: hi } : { start: hi, end: lo }
}

function timeSpansOverlap(a, b) {
  if (!a || !b) return false
  return Math.min(a.end, b.end) >= Math.max(a.start, b.start)
}

function isEventGraphTruncated(report) {
  return Boolean(
    report?.eventGraphSummary?.truncated ||
    report?.eventGraphSummary?.coverage?.truncated ||
    report?.eventGraph?.truncated ||
    report?.eventGraph?.coverage?.truncated
  )
}

function normalizeEventGraphSummary(report) {
  const egSum = report?.eventGraphSummary || null
  const egFull = report?.eventGraph || null
  const truncated = isEventGraphTruncated(report)
  const hasLoops = Array.isArray(egFull?.loops) && !Array.isArray(egSum?.loops)
  if (!egSum && !hasLoops && !truncated) return null
  if (!hasLoops && !truncated) return egSum
  return {
    ...(egSum || {}),
    ...(hasLoops ? { loops: egFull.loops } : {}),
    ...(truncated ? { truncated: true } : {}),
    coverage: {
      ...(egSum?.coverage || {}),
      ...(egFull?.coverage || {}),
      ...(truncated ? { truncated: true } : {})
    }
  }
}

function enrichRunReportFromDetail(runner, runId, report, { needLoops = false, needDispatches = false } = {}) {
  if (!needLoops && !needDispatches) return
  const args = ['run', runId, ...(needLoops ? ['--detail', 'full', '--include-event-graph'] : []), '--json']
  const res = callInsighter(runner, args, { timeout: 25_000 })
  if (!res.ok || !res.data || typeof res.data !== 'object') return
  const detail = res.data
  if (Array.isArray(detail.eventGraph?.loops) || isEventGraphTruncated(detail)) {
    const egTruncated = isEventGraphTruncated(detail) || isEventGraphTruncated(report)
    report.eventGraphSummary = {
      ...(report.eventGraphSummary || {}),
      ...(Array.isArray(detail.eventGraph?.loops) ? { loops: detail.eventGraph.loops } : {}),
      ...(egTruncated ? { truncated: true } : {}),
      coverage: {
        ...(report.eventGraphSummary?.coverage || {}),
        ...(detail.eventGraph?.coverage || {}),
        ...(egTruncated ? { truncated: true } : {})
      }
    }
  }
  if (Array.isArray(detail.dispatches) && detail.dispatches.length > 0) {
    const sids = new Set(Array.isArray(report._dispatchSessionIds) ? report._dispatchSessionIds : [])
    for (const d of detail.dispatches) if (d?.sessionId) sids.add(d.sessionId)
    if (sids.size > 0) report._dispatchSessionIds = [...sids]
  }
  if (detail.run?.coordinatorLink?.sessionId && !report.subject?.coordinatorLink?.sessionId) {
    report.subject = { ...(report.subject || {}), coordinatorLink: detail.run.coordinatorLink }
  }
  if (Array.isArray(detail.run?.coordinatorLinks) && detail.run.coordinatorLinks.length > 0) {
    const existing = Array.isArray(report.subject?.coordinatorLinks) ? report.subject.coordinatorLinks : []
    const seen = new Set(existing.map(c => c?.sessionId).filter(Boolean))
    const merged = [...existing]
    for (const cl of detail.run.coordinatorLinks) {
      if (cl?.sessionId && !seen.has(cl.sessionId)) {
        seen.add(cl.sessionId)
        merged.push(cl)
      }
    }
    report.subject = { ...(report.subject || {}), coordinatorLinks: merged }
  }
}

function needsLoopDetail(report) {
  const eg = report?.eventGraphSummary
  if (!eg || !(Number(eg.loopCount || 0) > 0)) return false
  if (Array.isArray(eg.loops) || Array.isArray(report?.eventGraph?.loops)) return false
  const topIssues = Array.isArray(eg.topIssues) ? eg.topIssues : []
  return topIssues.length >= 3 || Number(eg.loopCount) > topIssues.length
}

function eventMatchesUnitRun(ev, runId) {
  const evRunId = typeof ev?.runId === 'string' && ev.runId.trim() ? ev.runId.trim() : null
  if (!evRunId) return true
  return Boolean(runId && evRunId === runId)
}

function collectUnitJskEvents(sessionIds, localEvidence, runId = null) {
  const seen = new Set()
  const out = []
  const add = ev => {
    if (!eventMatchesUnitRun(ev, runId)) return
    if (!seen.has(ev)) {
      seen.add(ev)
      out.push(ev)
    }
  }
  for (const sid of sessionIds) {
    const key = sha256(sid)
    for (const ev of localEvidence.eventsBySessionKey.get(key) || []) add(ev)
  }
  if (runId && localEvidence.eventsByRunId) {
    for (const ev of localEvidence.eventsByRunId.get(runId) || []) add(ev)
  }
  return out
}

function aggregateJskForSessions(sessionIds, localEvidence, { runId = null, skillsLock } = {}) {
  let guardDeniedCount = 0
  let handoffOkCount = 0
  let handoffFailedCount = 0
  let skillDriftCount = 0
  let coordinatorCompactionCount = 0
  let checkpointConflicts = 0
  let mergeGateDriftCount = 0
  let mergeGateBlockedCount = 0
  let mergeGatePendingCount = 0
  let mergeGateTimeoutCount = 0
  let hasBinding = false

  const unitEvents = collectUnitJskEvents(sessionIds, localEvidence, runId)
  for (const ev of unitEvents) {
    if (ev.kind === 'guard_denied') guardDeniedCount++
    else if (ev.kind === 'handoff') ev.ok ? handoffOkCount++ : handoffFailedCount++
    else if (ev.kind === 'skill_drift') skillDriftCount++
    else if (ev.kind === 'compaction' && ev.mode === 'post' && ev.role === 'coordinator') coordinatorCompactionCount++
    else if (ev.kind === 'checkpoint') {
      if (ev.action === 'conflict') checkpointConflicts++
    } else if (ev.kind === 'merge_gate') {
      const cls = classifyMergeGateLegacy(ev)
      if (cls === 'drift') mergeGateDriftCount++
      else if (cls === 'blocked') mergeGateBlockedCount++
      else if (cls === 'pending') mergeGatePendingCount++
      else if (cls === 'timeout') mergeGateTimeoutCount++
    }
  }

  for (const sid of sessionIds) {
    const key = sha256(sid)
    const evs = localEvidence.eventsBySessionKey.get(key) || []
    const meta = localEvidence.metaBySessionKey.get(key)
    const locks = localEvidence.lockFlagsBySessionKey.get(key)
    if (meta || (locks && locks.size)) {
      hasBinding = true
      if (meta?.handedOffTo && handoffOkCount === 0 && !evs.some(e => e.kind === 'handoff')) handoffOkCount++
      if (meta?.role === 'coordinator' && (meta?.compactionCount || 0) >= 1 && coordinatorCompactionCount === 0 && !evs.some(e => e.kind === 'compaction')) {
        coordinatorCompactionCount += Number(meta.compactionCount) || 0
      }
    }
  }

  return {
    hasBinding,
    eventCount: unitEvents.length,
    guardDeniedCount,
    handoffOkCount,
    handoffFailedCount,
    skillDriftCount,
    coordinatorCompactionCount,
    checkpointConflicts,
    mergeGateDriftCount,
    mergeGateBlockedCount,
    mergeGatePendingCount,
    mergeGateTimeoutCount,
    skillsLockDrift: Boolean(skillsLock?.drift),
    metaTaggedRatio: null
  }
}

/**
 * Builds diagnostic Run telemetry unit (NO legacy fake-100 scoring, NO guard_saved endorsement).
 */
function buildDiagnosticRunUnit(report, runMeta, localEvidence, skillsLock, { worktreeDeleted = false, extraSessionIds = null, codeOutputOverride = null } = {}) {
  const f = report.facts || {}
  const sub = report.subject || {}
  const sids = collectRunSessionIds(report, extraSessionIds, runMeta)
  const coordSids = collectCoordinatorSessionIds(report, runMeta)
  const jsk = aggregateJskForSessions(sids, localEvidence, { runId: sub.id || null, skillsLock })
  if (jsk.coordinatorCompactionCount === 0) {
    for (const cl of (sub.coordinatorLinks?.length ? sub.coordinatorLinks : [sub.coordinatorLink].filter(Boolean))) {
      if ((cl?.compactionCount || 0) >= 1) jsk.coordinatorCompactionCount += cl.compactionCount
    }
  }

  const byRole = report.breakdowns?.byRole || []
  const dispatchTotal = Number(f.dispatchCount || 0)
  const taggedDispatches = byRole
    .filter(r => r.key && !['unknown', 'untagged', 'none', 'other'].includes(String(r.key).toLowerCase()))
    .reduce((s, r) => s + Number(r.dispatches || 0), 0)
  jsk.metaTaggedRatio = dispatchTotal >= 2 ? Math.min(1, taggedDispatches / dispatchTotal) : null

  const roleModelRows = report.breakdowns?.roleModelMatrix || []
  const scoutFlagshipSpendUsd = roleModelRows
    .filter(r => /scout/i.test(String(r.key || r.label || '')) && FLAGSHIP_MODEL_RE.test(String(r.sublabel || r.label || r.key || '')))
    .reduce((s, r) => s + (finiteNum(r.estimatedCostUsd) ?? 0), 0)

  const linkCounts = sub.linkCounts || {
    exact: Number(runMeta?.exactCount || 0),
    inferred: Number(runMeta?.inferredCount || 0),
    unlinked: Number(runMeta?.unlinkedCount || 0)
  }
  const subWsPaths = Array.isArray(sub.workspacePaths) ? sub.workspacePaths.filter(Boolean) : []
  const metaWsPaths = Array.isArray(runMeta?.workspacePaths) ? runMeta.workspacePaths.filter(Boolean) : []
  const wsPaths = [...new Set([...subWsPaths, ...metaWsPaths])]
  const hasMissingWorkspace = Boolean(
    worktreeDeleted ||
    (wsPaths.length > 0 && wsPaths.some(p => !existsSync(p))) ||
    (runMeta?._recoveredFromSessions && wsPaths.length === 0)
  )
  let normalizedCodeOutput = codeOutputOverride || report.codeOutput || null
  if (hasMissingWorkspace && normalizedCodeOutput && normalizedCodeOutput.attribution !== 'unavailable') {
    const isDirtyFallbackOnly = normalizedCodeOutput.attribution === 'uncommitted_only'
    const isEmptyFallbackWindow = Number(normalizedCodeOutput.filesChanged || 0) === 0 && Number(normalizedCodeOutput.commitsCount || 0) === 0
    if (isDirtyFallbackOnly || isEmptyFallbackWindow) {
      normalizedCodeOutput = {
        ...normalizedCodeOutput,
        attribution: 'unavailable',
        fallbackReason: isDirtyFallbackOnly ? 'deleted_worktree_uncommitted_only' : 'deleted_worktree_zero_window'
      }
    }
  }

  const codeAvailable = Boolean(normalizedCodeOutput && normalizedCodeOutput.attribution && normalizedCodeOutput.attribution !== 'unavailable')
  const totalChangedLines = codeAvailable ? Number(normalizedCodeOutput.insertions || 0) + Number(normalizedCodeOutput.deletions || 0) : null
  const filesChanged = codeAvailable ? Number(normalizedCodeOutput.filesChanged || 0) : null
  const eg = normalizeEventGraphSummary(report)
  const findings = Array.isArray(report.findings) ? report.findings : []
  const { reworkLoopCount, excludedErrorLoopCount } = resolveReworkLoopCounts(eg, findings)
  const isReadOnly = byRole.length > 0 && byRole.every(r => ['reviewer', 'scout'].includes(String(r.key).toLowerCase()))
  const blindSpots = []
  if (!codeAvailable) blindSpots.push(`code_output_unavailable:${sub.id || 'unknown'}`)

  const anomalies = []
  const ev = [sub.id, ...[...sids].slice(0, 2)].filter(Boolean)
  if (jsk.coordinatorCompactionCount >= 1 && jsk.handoffOkCount === 0) {
    anomalies.push({
      code: 'coordinator_guard_miss_or_compaction',
      severity: 'P0',
      dimension: 'orchestrationQuality',
      suggestedBucket: 'agent-kit 规则/脚本缺陷',
      title: 'Coordinator 发生压缩且未主动交接',
      detail: `coordinatorCompactionCount=${jsk.coordinatorCompactionCount}, handoffOkCount=${jsk.handoffOkCount}`,
      evidence: ev
    })
  }
  if (jsk.skillDriftCount > 0 || jsk.skillsLockDrift) {
    anomalies.push({
      code: 'skill_drift_detected',
      severity: 'P0',
      dimension: 'orchestrationQuality',
      suggestedBucket: 'agent-kit 规则/脚本缺陷',
      title: '检测到技能版本/锁文件漂移',
      detail: `skillDriftCount=${jsk.skillDriftCount}, skillsLockDrift=${Boolean(jsk.skillsLockDrift)}`,
      evidence: ev
    })
  }
  if (reworkLoopCount > 0) {
    anomalies.push({
      code: 'review_or_ping_pong_loop',
      severity: reworkLoopCount >= 2 ? 'P1' : 'P2',
      dimension: 'firstPassQuality',
      suggestedBucket: '人工派工/需求边界不清',
      title: '审修/派工往返循环线索',
      detail: `Event Graph 检测到 ${reworkLoopCount} 个非纯工具报错往返（已剔除 ${excludedErrorLoopCount} 个工具报错连击）`,
      evidence: ev
    })
  }
  if (codeAvailable && Number(f.totalTokens || 0) >= 150_000 && filesChanged === 0 && !isReadOnly) {
    anomalies.push({
      code: 'high_spend_low_yield',
      severity: 'P1',
      dimension: 'executionEfficiency',
      suggestedBucket: '人工派工/需求边界不清',
      title: '高消耗但未检测到代码改动',
      detail: `消耗 ${Number(f.totalTokens || 0)} tokens 但改动文件数为 0`,
      evidence: ev
    })
  }
  if (scoutFlagshipSpendUsd > 2) {
    anomalies.push({
      code: 'process_overkill_or_tier_mismatch',
      severity: 'P2',
      dimension: 'executionEfficiency',
      suggestedBucket: 'agent-kit 流程过重/错配',
      title: '只读 Scout 使用旗舰高价模型',
      detail: `Scout 阶段花费 $${round2(scoutFlagshipSpendUsd)}`,
      evidence: ev
    })
  }

  return {
    id: sub.id,
    label: sub.label || runMeta?.objective || sub.id,
    kind: 'run',
    cohort: 'run',
    source: runMeta?.source || (String(sub.id || '').startsWith('session:') ? 'session' : 'orca'),
    startedAt: sub.startedAt ?? runMeta?.startedAt ?? null,
    endedAt: sub.endedAt ?? runMeta?.endedAt ?? null,
    isTrivial: false,
    isReadOnly,
    workspacePaths: wsPaths,
    sessionIds: [...sids],
    evidence: ev,
    score: null,
    scoringNote: 'v2 评分仅针对已合入交付（repo#prNumber），单 Run 仅作诊断与资源视图。',
    anomalies,
    positiveEndorsements: [],
    blindSpots,
    linkCounts,
    coordinatorLink: sub.coordinatorLink || null,
    eventGraphSummary: eg,
    codeOutput: normalizedCodeOutput,
    jsk: { ...jsk, coordinatorSessionCount: coordSids.size },
    rawMetrics: {
      totalTokens: Number(f.totalTokens || 0),
      estimatedCostUsd: finiteNum(f.estimatedCostUsd),
      wallMs: Number(f.wallMs || 0),
      humanWaitMs: Number(f.waitBreakdown?.humanGateMs || 0),
      internalWaitMs: f.waitBreakdown?.workerWaitMs !== undefined && f.waitBreakdown?.workerWaitMs !== null
        ? Number(f.waitBreakdown.workerWaitMs)
        : Math.max(0, Number(f.waitMs || 0) - Number(f.waitBreakdown?.humanGateMs || 0)),
      dispatchCount: dispatchTotal || Number(runMeta?.workerCount || 0),
      sessionCount: Number(f.sessionCount || sids.size || 1),
      requestCount: Number(f.requestCount || 0),
      // A02: keep followUp/retry separate from verified review rework rounds.
      followUpCount: Number(f.followUpCount || 0),
      retryCount: Number(f.retryCount || 0),
      reworkTotal: null,
      maxChainDepth: Number(f.maxChainDepth || 0),
      loopCount: reworkLoopCount,
      excludedErrorLoopCount,
      toolErrorCount: Number(f.toolErrorCount || 0),
      consecutiveToolErrorMax: Number(f.consecutiveToolErrorMax || 0),
      errorSessionCount: Number(f.errorSessionCount || 0),
      abortedCount: Number(f.abortedCount || 0),
      compactionCount: Number(f.compactionCount || 0),
      peakContextPct: finiteNum(f.peakContextPct),
      cacheHitRate: finiteNum(f.cacheHitRate),
      parallelismRatio: finiteNum(f.parallelismRatio),
      filesChanged,
      totalChangedLines,
      costPer100LinesUsd: codeAvailable ? finiteNum(normalizedCodeOutput?.costPer100LinesUsd) : null,
      codeAttribution: normalizedCodeOutput?.attribution || 'unavailable'
    }
  }
}

function buildDiagnosticSessionUnit(item, localEvidence, skillsLock) {
  const jsk = aggregateJskForSessions(new Set([item.sessionId]), localEvidence, { runId: null, skillsLock })
  const role = String(item.agentRole || '').toLowerCase()
  const baseUnit = {
    id: `session:${item.sessionId}`,
    label: item.title || item.sessionId,
    kind: 'session',
    source: 'session',
    metrics: {
      turnCount: Number(item.turnCount || 0),
      requestCount: Number(item.requestCount || 0),
      totalTokens: Number(item.totalTokens || 0),
      toolMs: Number(item.toolMs || 0),
      toolErrorCount: Number(item.toolErrorCount || 0),
      dispatchCount: 0,
      subagentCount: 0
    },
    codeOutput: null
  }
  const { isTrivial } = classifyUnit(baseUnit)
  const anomalies = []
  if (jsk.skillDriftCount > 0) {
    anomalies.push({
      code: 'skill_drift_detected',
      severity: 'P0',
      dimension: 'orchestrationQuality',
      suggestedBucket: 'agent-kit 规则/脚本缺陷',
      title: '检测到技能版本/锁文件漂移',
      detail: `skillDriftCount=${jsk.skillDriftCount}`,
      evidence: [item.sessionId]
    })
  }
  return {
    id: `session:${item.sessionId}`,
    sessionId: item.sessionId,
    label: item.title || item.sessionId,
    kind: 'session',
    cohort: 'session',
    source: 'session',
    startedAt: item.startedAt ?? null,
    endedAt: item.endedAt ?? null,
    isTrivial,
    isReadOnly: role === 'reviewer' || role === 'scout',
    workspacePaths: item.cwd ? [item.cwd] : [],
    sessionIds: [item.sessionId],
    evidence: [item.sessionId],
    score: null,
    anomalies,
    positiveEndorsements: [],
    blindSpots: [],
    linkCounts: { exact: 0, inferred: 0, unlinked: 0 },
    codeOutput: null,
    jsk,
    rawMetrics: {
      totalTokens: Number(item.totalTokens || 0),
      estimatedCostUsd: finiteNum(item.estimatedCostUsd),
      wallMs: Number(item.wallMs || 0),
      dispatchCount: 0,
      sessionCount: 1,
      requestCount: Number(item.requestCount || 0),
      followUpCount: Number(item.followUpCount || 0),
      retryCount: Number(item.retryCount || 0),
      reworkTotal: null,
      compactionCount: Number(item.compactionCount || 0),
      toolErrorCount: Number(item.toolErrorCount || 0),
      errorSessionCount: item.status === 'error' ? 1 : 0,
      abortedCount: Number(item.abortedCount || 0),
      codeAttribution: 'unavailable'
    }
  }
}

function normalizeDeliveryAnnotation(raw) {
  if (!raw || typeof raw !== 'object') return { data: null, ignoredOverride: false }
  const ignoredOverride = raw.score !== undefined || raw.scoreOverride !== undefined
  const m01 = raw.m01
  const m02 = raw.m02
  const m03 = raw.m03
  const review = { ...(raw.review || {}) }
  if (typeof m01 === 'string') review.firstVerdict = m01
  else if (m01 && typeof m01 === 'object') {
    if (Array.isArray(m01.taskVerdicts)) review.firstTaskVerdicts = m01.taskVerdicts
    if (m01.verdict && !review.firstVerdict) review.firstVerdict = m01.verdict
  }
  if (raw.firstVerdict && !review.firstVerdict) review.firstVerdict = raw.firstVerdict
  if (Array.isArray(raw.firstTaskVerdicts) && !review.firstTaskVerdicts) review.firstTaskVerdicts = raw.firstTaskVerdicts
  if (m02 && typeof m02 === 'object') {
    if (Array.isArray(m02.originalBlockers)) review.originalBlockers = m02.originalBlockers
    if (finiteNum(m02.closedCount) !== null) review.m02ClosedCount = m02.closedCount
    if (finiteNum(m02.totalCount) !== null) review.m02TotalCount = m02.totalCount
    if (Array.isArray(m02.newRegressions)) review.newRegressions = m02.newRegressions
    if (Array.isArray(m02.preExisting)) review.preExisting = m02.preExisting
    if (Array.isArray(m02.sameTreeReruns)) review.sameTreeReruns = m02.sameTreeReruns
  }
  if (Array.isArray(raw.originalBlockers) && !review.originalBlockers) review.originalBlockers = raw.originalBlockers
  if (typeof m03 === 'string') review.secondVerdict = m03
  else if (m03 && typeof m03 === 'object' && m03.verdict) review.secondVerdict = m03.verdict
  if (raw.secondVerdict && !review.secondVerdict) review.secondVerdict = raw.secondVerdict
  if (raw.reviewTreeSha !== undefined) review.reviewTreeSha = raw.reviewTreeSha
  if (raw.reviewKind !== undefined) review.reviewKind = raw.reviewKind
  if (Array.isArray(raw.reviewRounds) && !review.reviewRounds) review.reviewRounds = raw.reviewRounds
  if (raw.postReviewDelta !== undefined) review.postReviewDelta = raw.postReviewDelta
  if (raw.lastRoundKind !== undefined) review.lastRoundKind = raw.lastRoundKind
  if (raw.lastReviewReceipt !== undefined) review.lastReviewReceipt = raw.lastReviewReceipt
  if (Array.isArray(raw.sameTreeReruns) && !review.sameTreeReruns) review.sameTreeReruns = raw.sameTreeReruns
  if (Array.isArray(raw.newRegressions) && !review.newRegressions) review.newRegressions = raw.newRegressions
  if (Array.isArray(raw.preExisting) && !review.preExisting) review.preExisting = raw.preExisting

  return {
    ignoredOverride,
    data: {
      title: raw.title,
      mergedAt: raw.mergedAt,
      mergeCommitSha: raw.mergeCommitSha,
      mergeTreeSha: raw.mergeTreeSha,
      issues: raw.issues,
      runIds: raw.runIds,
      sessionIds: raw.sessionIds,
      worktree: raw.worktree,
      review,
      mergeGate: raw.mergeGate,
      chain: raw.chain,
      owner: raw.owner,
      effort: raw.effort,
      reworkChains: Array.isArray(raw.reworkChains) ? raw.reworkChains : undefined,
      taskRoleBySession: raw.taskRoleBySession,
      phases: raw.phases,
      startMs: raw.startMs ?? raw.startedAt,
      endMs: raw.endMs ?? raw.mergedAt,
      evidenceRefs: Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs : (Array.isArray(raw.refs) ? raw.refs : [])
    }
  }
}

function mergeAnnotations(bundleAnnotations, cliAnnotations) {
  const merged = {
    deliveries: {},
    events: [],
    majorEvents: [],
    versionEvidence: {},
    ignoredManualOverrides: 0,
    applied: false
  }
  for (const src of [bundleAnnotations, cliAnnotations]) {
    if (!src || typeof src !== 'object') continue
    merged.applied = true
    if (src.score !== undefined || src.scoreOverride !== undefined) merged.ignoredManualOverrides++
    if (src.deliveries && typeof src.deliveries === 'object') {
      for (const [k, v] of Object.entries(src.deliveries)) {
        const norm = normalizeDeliveryAnnotation(v)
        if (norm.ignoredOverride) merged.ignoredManualOverrides++
        if (!norm.data) continue
        const prev = merged.deliveries[k]
        merged.deliveries[k] = prev
          ? {
            ...prev,
            ...Object.fromEntries(Object.entries(norm.data).filter(([, val]) => val !== undefined)),
            review: { ...(prev.review || {}), ...(norm.data.review || {}) },
            mergeGate: norm.data.mergeGate ? { ...(prev.mergeGate || {}), ...norm.data.mergeGate } : prev.mergeGate,
            chain: norm.data.chain || prev.chain,
            owner: norm.data.owner || prev.owner,
            effort: norm.data.effort ? { ...(prev.effort || {}), ...norm.data.effort } : prev.effort,
            reworkChains: Array.isArray(norm.data.reworkChains) ? norm.data.reworkChains : prev.reworkChains,
            taskRoleBySession: { ...(prev.taskRoleBySession || {}), ...(norm.data.taskRoleBySession || {}) },
            phases: Array.isArray(norm.data.phases) ? norm.data.phases : prev.phases,
            evidenceRefs: [...new Set([...(prev.evidenceRefs || []), ...(norm.data.evidenceRefs || [])])]
          }
          : norm.data
      }
    }
    if (Array.isArray(src.events)) merged.events.push(...src.events)
    if (Array.isArray(src.majorEvents)) merged.majorEvents.push(...src.majorEvents)
    if (src.versionEvidence && typeof src.versionEvidence === 'object') {
      merged.versionEvidence = { ...merged.versionEvidence, ...src.versionEvidence }
    }
  }
  return merged
}

function deliveryKeyOf(d) {
  const repo = typeof d?.repo === 'string' && d.repo.trim() ? d.repo.trim() : null
  const pr = d?.prNumber ?? d?.pr
  if (repo && pr !== undefined && pr !== null) return `${repo}#${pr}`
  if (typeof d?.key === 'string' && d.key.trim()) return d.key.trim()
  return `unknown#${pr ?? 'unknown'}`
}

const SKILL_SOURCE_RANK = { runtime_loaded: 4, annotation_loaded: 3, repo_lock: 2, unknown: 1 }

function pickStrongerSkillSource(a, b) {
  const sa = typeof a === 'string' ? a.trim().toLowerCase() : ''
  const sb = typeof b === 'string' ? b.trim().toLowerCase() : ''
  const ra = SKILL_SOURCE_RANK[sa] || 0
  const rb = SKILL_SOURCE_RANK[sb] || 0
  if (rb > ra) return sb
  if (ra > 0) return sa
  return sb || sa || null
}

function extractSkillEvidencePair(rec) {
  if (!rec || typeof rec !== 'object') {
    return { sessionLoadedHash: null, sessionLoadedSource: null, repoLockHash: null, skillsLockPath: null }
  }
  const src = typeof rec.skillVersionSource === 'string' ? rec.skillVersionSource.trim().toLowerCase() : ''
  const rawLoaded = typeof rec.sessionLoadedHash === 'string' && rec.sessionLoadedHash.trim() ? rec.sessionLoadedHash.trim() : null
  const rawSkill = typeof rec.skillHash === 'string' && rec.skillHash.trim() ? rec.skillHash.trim() : null
  let repoLockHash = typeof rec.repoLockHash === 'string' && rec.repoLockHash.trim() ? rec.repoLockHash.trim() : null
  const skillsLockPath = typeof rec.skillsLockPath === 'string' && rec.skillsLockPath.trim() ? rec.skillsLockPath.trim() : null
  let sessionLoadedHash = null
  let sessionLoadedSource = typeof rec.sessionLoadedSource === 'string' && rec.sessionLoadedSource.trim()
    ? rec.sessionLoadedSource.trim().toLowerCase()
    : null

  if (src === 'repo_lock') {
    if (!repoLockHash && rawSkill) repoLockHash = rawSkill
    if (rawLoaded) {
      sessionLoadedHash = rawLoaded
      sessionLoadedSource = sessionLoadedSource || 'runtime_loaded'
    }
  } else if (src === 'runtime_loaded' || src === 'annotation_loaded') {
    const h = rawLoaded || rawSkill
    if (h) {
      sessionLoadedHash = h
      sessionLoadedSource = src
    }
  } else if (rawLoaded) {
    sessionLoadedHash = rawLoaded
    sessionLoadedSource = sessionLoadedSource || src || 'runtime_loaded'
  }
  return { sessionLoadedHash, sessionLoadedSource, repoLockHash, skillsLockPath }
}

function skillSourceRankOf(src) {
  const s = typeof src === 'string' ? src.trim().toLowerCase() : ''
  return SKILL_SOURCE_RANK[s] || 0
}

function mergeSkillEvidencePairs(a, b) {
  const rankA = a.sessionLoadedHash ? skillSourceRankOf(a.sessionLoadedSource) : 0
  const rankB = b.sessionLoadedHash ? skillSourceRankOf(b.sessionLoadedSource) : 0
  let sessionLoadedHash = a.sessionLoadedHash
  let sessionLoadedSource = a.sessionLoadedSource
  if (b.sessionLoadedHash && (!a.sessionLoadedHash || rankB > rankA)) {
    sessionLoadedHash = b.sessionLoadedHash
    sessionLoadedSource = b.sessionLoadedSource
  }
  return {
    sessionLoadedHash: sessionLoadedHash || null,
    sessionLoadedSource: sessionLoadedHash ? (sessionLoadedSource || null) : null,
    repoLockHash: a.repoLockHash || b.repoLockHash || null,
    skillsLockPath: a.skillsLockPath || b.skillsLockPath || null
  }
}

function classifyEventWindowRelation(tsRaw, { strictWin, winStartMs, winEndMs, isLinkedToWindowDelivery = false } = {}) {
  if (!strictWin) {
    return { include: true, windowRelation: 'in_window', triggersAlert: true, timestampMissing: false }
  }
  const tsMs = parseTimestampMs(tsRaw)
  if (tsMs === null) {
    if (isLinkedToWindowDelivery) {
      return { include: true, windowRelation: 'linked_missing_timestamp', triggersAlert: false, timestampMissing: true }
    }
    return { include: false, windowRelation: 'missing_timestamp', triggersAlert: false, timestampMissing: true }
  }
  if (isInTimeWindow(tsMs, winStartMs, winEndMs)) {
    return { include: true, windowRelation: 'in_window', triggersAlert: true, timestampMissing: false }
  }
  if (winStartMs !== null && winStartMs !== undefined && tsMs < winStartMs && isLinkedToWindowDelivery) {
    return { include: true, windowRelation: 'pre_window_traced', triggersAlert: false, timestampMissing: false }
  }
  return { include: false, windowRelation: 'out_of_window', triggersAlert: false, timestampMissing: false }
}

function buildSharedAgentKitEvents(rawEvents, { sessionKeyToId, defaultRepo = null } = {}) {
  const map = new Map()
  for (const ev of rawEvents) {
    if (!ev || typeof ev !== 'object') continue
    const tsMs = parseTimestampMs(ev.ts ?? ev.timestampMs ?? ev.timestamp)
    const repo = (typeof ev.repo === 'string' && ev.repo.trim()) ? ev.repo.trim() : (ev._repoHint || defaultRepo || null)
    const prRaw = ev.prNumber ?? ev.pr
    const prNumber = Number.isInteger(Number(prRaw)) && Number(prRaw) > 0 ? Number(prRaw) : null
    const deliveryKey = ev.deliveryKey || (repo && prNumber ? `${repo}#${prNumber}` : null)
    const sid = ev.sessionId || (ev.sessionKey ? sessionKeyToId.get(ev.sessionKey) : null) || null
    const mg = ev.kind === 'merge_gate' ? classifyMergeGateRecord(ev, repo) : null
    const eventId = (typeof ev.eventId === 'string' && ev.eventId.trim())
      ? ev.eventId.trim()
      : (mg ? mg.eventId : `ev_${sha256([
        ev.kind || 'event',
        ev.rule || '',
        ev.action || '',
        ev.outcome || '',
        ev.sessionKey || sid || '',
        ev.runId || '',
        deliveryKey || '',
        tsMs ?? '',
        ev.detail || ev.summary || ''
      ].join('|')).slice(0, 16)}`)

    const rawVerdict = typeof ev.verdict === 'string' ? ev.verdict.trim().toLowerCase() : null
    const verdict = ['benefit', 'false_positive', 'missed', 'neutral', 'pending'].includes(rawVerdict)
      ? rawVerdict
      : (ev.kind === 'guard_denied' ? 'pending' : (ev.kind === 'merge_gate' && mg?.classification === 'stale_base' ? 'pending' : 'pending'))
    const isMajorRisk = Boolean(
      ev.severity === 'P0' ||
      ev.major === true ||
      MAJOR_RISK_KINDS.has(String(ev.kind || '').toLowerCase()) ||
      (mg && ['wrong_dir'].includes(mg.classification))
    )
    const rawSkillSource = typeof ev.skillVersionSource === 'string' && ev.skillVersionSource.trim()
      ? ev.skillVersionSource.trim().toLowerCase()
      : null
    const se = extractSkillEvidencePair(ev)
    const skillVersionSource = se.sessionLoadedSource || (se.repoLockHash ? 'repo_lock' : rawSkillSource)

    const record = {
      eventId,
      ts: tsMs !== null ? new Date(tsMs).toISOString() : (ev.ts || null),
      tsMs,
      kind: ev.kind || 'event',
      severity: ev.severity || (isMajorRisk ? 'P0' : 'info'),
      rule: ev.rule || null,
      client: ev.client || ev.agent || null,
      sessionId: sid,
      sessionKey: ev.sessionKey || (sid ? sha256(sid) : null),
      runId: ev.runId || null,
      repo,
      prNumber,
      deliveryKey,
      worktree: ev.worktree || null,
      skillHash: se.sessionLoadedHash || se.repoLockHash || ev.skillHash || null,
      sessionLoadedHash: se.sessionLoadedHash,
      sessionLoadedSource: se.sessionLoadedSource,
      repoLockHash: se.repoLockHash,
      skillVersionSource,
      skillsLockPath: se.skillsLockPath,
      action: ev.action || null,
      outcome: ev.outcome || mg?.classification || null,
      verdict,
      bucket: ev.bucket || null,
      cause: ev.cause || null,
      detail: ev.detail || ev.summary || ev.reason || null,
      refs: Array.isArray(ev.refs) ? [...ev.refs] : [],
      isMajorRisk,
      ...(mg ? { mergeGate: mg } : {})
    }

    const prev = map.get(eventId)
    if (!prev) {
      map.set(eventId, record)
    } else {
      // Annotation enrichment merges onto existing event without duplicating eventId,
      // keeping (source, hash) strictly paired and repoLockHash isolated from loaded hash.
      const mergedPair = mergeSkillEvidencePairs(prev, record)
      const mergedSkillSource = mergedPair.sessionLoadedSource || (mergedPair.repoLockHash ? 'repo_lock' : pickStrongerSkillSource(prev.skillVersionSource, record.skillVersionSource))
      map.set(eventId, {
        ...prev,
        verdict: record.verdict !== 'pending' ? record.verdict : prev.verdict,
        bucket: record.bucket || prev.bucket,
        cause: record.cause || prev.cause,
        detail: record.detail || prev.detail,
        severity: record.severity === 'P0' ? 'P0' : prev.severity,
        isMajorRisk: prev.isMajorRisk || record.isMajorRisk,
        skillHash: mergedPair.sessionLoadedHash || mergedPair.repoLockHash || prev.skillHash || record.skillHash,
        sessionLoadedHash: mergedPair.sessionLoadedHash,
        sessionLoadedSource: mergedPair.sessionLoadedSource,
        repoLockHash: mergedPair.repoLockHash,
        skillVersionSource: mergedSkillSource,
        skillsLockPath: mergedPair.skillsLockPath,
        deliveryKey: record.deliveryKey || prev.deliveryKey,
        runId: record.runId || prev.runId,
        sessionId: record.sessionId || prev.sessionId,
        refs: [...new Set([...prev.refs, ...record.refs])]
      })
    }
  }
  return [...map.values()].sort((a, b) => (a.tsMs ?? 0) - (b.tsMs ?? 0) || a.eventId.localeCompare(b.eventId))
}

function buildVersionEvidence({ reportTimeLock, reportTimeLocks = [], bundle, annotations, targetSessionIds, allSessionIds, agentKitEvents, localEvidence, sessionKeyToId }) {
  const hasExplicitFilter = targetSessionIds !== null && targetSessionIds !== undefined
  const activeSids = hasExplicitFilter ? targetSessionIds : (allSessionIds || new Set())
  const hashMap = new Map()
  const repoLockMap = new Map()
  const addLoadedHash = (hash, sid, source) => {
    if (!hash || typeof hash !== 'string' || !sid) return
    if (hasExplicitFilter && !activeSids.has(sid)) return
    let entry = hashMap.get(hash)
    if (!entry) {
      entry = { hash, sessionIds: new Set(), sources: new Set() }
      hashMap.set(hash, entry)
    }
    entry.sessionIds.add(sid)
    if (source) entry.sources.add(source)
  }
  const addRepoLockHash = (hash, skillsLockPath = null, source = 'repo_lock') => {
    if (!hash || typeof hash !== 'string') return
    if (!repoLockMap.has(hash)) {
      repoLockMap.set(hash, { primaryHash: hash, source, ...(skillsLockPath ? { skillsLockPath } : {}) })
    }
  }

  for (const ev of agentKitEvents) {
    const se = extractSkillEvidencePair(ev)
    if (se.sessionLoadedHash) {
      addLoadedHash(se.sessionLoadedHash, ev.sessionId, se.sessionLoadedSource || `event:${ev.kind}`)
    }
    if (se.repoLockHash) {
      addRepoLockHash(se.repoLockHash, se.skillsLockPath || null, 'repo_lock')
    }
  }
  for (const [sKey, meta] of localEvidence.metaBySessionKey || []) {
    const sid = sessionKeyToId.get(sKey) || null
    const se = extractSkillEvidencePair(meta)
    if (se.sessionLoadedHash) {
      addLoadedHash(se.sessionLoadedHash, sid, se.sessionLoadedSource || 'session_meta')
    }
    if (se.repoLockHash) {
      addRepoLockHash(se.repoLockHash, se.skillsLockPath || null, 'repo_lock')
    }
  }
  const absorbMapEntries = (rawMap, defaultSrc) => {
    if (!rawMap || typeof rawMap !== 'object') return
    for (const [sid, val] of Object.entries(rawMap)) {
      if (typeof val === 'string' && val.trim()) {
        addLoadedHash(val.trim(), sid, defaultSrc)
      } else if (val && typeof val === 'object') {
        const vSrc = typeof val.skillVersionSource === 'string' ? val.skillVersionSource.trim().toLowerCase() : ''
        if (vSrc === 'repo_lock') {
          if (typeof val.hash === 'string' && val.hash.trim()) addRepoLockHash(val.hash.trim(), val.skillsLockPath || null, 'repo_lock')
          else if (typeof val.skillHash === 'string' && val.skillHash.trim()) addRepoLockHash(val.skillHash.trim(), val.skillsLockPath || null, 'repo_lock')
        } else {
          const proven = typeof val.sessionLoadedHash === 'string' && val.sessionLoadedHash.trim()
            ? val.sessionLoadedHash.trim()
            : (typeof val.hash === 'string' && val.hash.trim() ? val.hash.trim() : null)
          if (proven) addLoadedHash(proven, sid, vSrc || defaultSrc)
        }
      }
    }
  }
  absorbMapEntries(annotations?.versionEvidence?.sessionLoadedHashes, 'annotation_loaded')
  absorbMapEntries(bundle?.versionEvidence?.sessionLoadedHashes, 'bundle_loaded')

  const knownSessions = new Set()
  const sessionLoadedHashes = {}
  for (const [hash, entry] of hashMap) {
    for (const sid of entry.sessionIds) knownSessions.add(sid)
    sessionLoadedHashes[hash] = {
      hash,
      sessionIds: [...entry.sessionIds].sort(),
      count: entry.sessionIds.size,
      sources: [...entry.sources].sort()
    }
  }
  const unknownSessionIds = [...activeSids].filter(sid => !knownSessions.has(sid)).sort()
  const explicitRepoTimeLock = annotations?.versionEvidence?.repoTimeLock ?? bundle?.repoTimeLock ?? bundle?.versionEvidence?.repoTimeLock ?? null
  const repoLockEntries = [...repoLockMap.values()]
  const repoTimeLock = explicitRepoTimeLock ?? (repoLockEntries.length > 0 ? repoLockEntries[0] : null)

  return {
    reportTimeLock: reportTimeLock || null,
    reportTimeLocks: reportTimeLocks.length ? reportTimeLocks : (reportTimeLock ? [reportTimeLock] : []),
    repoTimeLock,
    ...(repoLockEntries.length ? { repoLockHashes: repoLockEntries } : {}),
    sessionLoadedHashes,
    knownSessionCount: knownSessions.size,
    unknownSessionCount: unknownSessionIds.length,
    driftEventsCount: agentKitEvents.filter(e => e.kind === 'skill_drift').length
  }
}

function resolveStageTotals(timelines) {
  const byPhase = new Map()
  const rawIvsByPhase = new Map()
  let totalDurationMs = 0
  for (const tl of timelines) {
    totalDurationMs += tl.rowDurationMs || 0
    for (const seg of tl.segments || []) {
      let row = byPhase.get(seg.phase)
      if (!row) {
        row = { phase: seg.phase, totalMs: 0, unionMs: 0, sharePct: 0, deliveryKeys: new Set() }
        byPhase.set(seg.phase, row)
      }
      row.totalMs += seg.durationMs || 0
      row.deliveryKeys.add(tl.deliveryKey)
      let ivs = rawIvsByPhase.get(seg.phase)
      if (!ivs) rawIvsByPhase.set(seg.phase, ivs = [])
      ivs.push([seg.startMs, seg.endMs])
    }
  }
  const rows = []
  for (const row of byPhase.values()) {
    const ivs = (rawIvsByPhase.get(row.phase) || []).sort((a, b) => a[0] - b[0] || a[1] - b[1])
    let unionMs = 0
    let curS = null
    let curE = null
    for (const [s, e] of ivs) {
      if (e <= s) continue
      if (curS === null || s > curE) {
        if (curS !== null) unionMs += curE - curS
        curS = s
        curE = e
      } else if (e > curE) {
        curE = e
      }
    }
    if (curS !== null) unionMs += curE - curS
    rows.push({
      phase: row.phase,
      priority: PHASE_PRIORITY.indexOf(row.phase),
      totalMs: row.totalMs,
      unionMs,
      sharePct: totalDurationMs > 0 ? round1((row.totalMs / totalDurationMs) * 100) : 0,
      deliveryCount: row.deliveryKeys.size,
      deliveryKeys: [...row.deliveryKeys].sort()
    })
  }
  rows.sort((a, b) => b.totalMs - a.totalMs || a.priority - b.priority)
  return { totalDurationMs, phases: rows }
}

function defaultOutDir(projectSlug) {
  return join(homedir(), '.agent-kit', 'eval', slugify(projectSlug))
}

function computeScopeKey({ target, scopeKind, selectedIds, projectKeys }) {
  const normProjects = [...new Set((projectKeys || [target?.project || 'unknown']).filter(Boolean).map(String))].sort()
  const normSelected = [...new Set((selectedIds || []).filter(Boolean).map(String))].sort()
  const normExtraRepos = [...new Set((target?.extraRepos || []).filter(Boolean).map(p => resolve(String(p))))].sort()
  const parts = [
    `kind=${scopeKind || target?.scope || 'flow'}`,
    `projects=${normProjects.join(',')}`,
    ...(target?.worktree ? [`wt=${resolve(String(target.worktree))}`] : []),
    ...(target?.runId ? [`run=${target.runId}`] : []),
    ...(normExtraRepos.length ? [`extra=${normExtraRepos.join(',')}`] : []),
    `sel=${normSelected.length ? normSelected.join(',') : '*'}`
  ]
  return parts.join('|')
}

export function computeLedgerDedupeKey({ formulaVersion = FORMULA_VERSION, scopeKey, windowStart, windowEnd, metricMode }) {
  return sha256([formulaVersion, scopeKey || '', windowStart || '', windowEnd || '', metricMode || ''].join('|'))
}

function buildLedgerEntry(ev) {
  return {
    ts: ev.generatedAt,
    snapshotAt: ev.snapshotAt,
    formulaVersion: ev.formulaVersion,
    schemaVersion: ev.schemaVersion,
    dedupeKey: ev.dedupeKey,
    scopeKey: ev.scopeKey,
    metricMode: ev.metricMode,
    target: ev.target,
    windowLabel: ev.target?.windowLabel || ev.target?.range || null,
    windowStart: ev.target?.windowStart || null,
    windowEnd: ev.target?.windowEnd || null,
    skillsLockHash: ev.versionEvidence?.reportTimeLock?.primaryHash || null,
    status: ev.status,
    primaryScore: ev.score,
    scoreLow: ev.scoreLow,
    scoreHigh: ev.scoreHigh,
    isRange: ev.isRange,
    totalMerged: ev.totalMerged,
    commonCount: ev.commonCount,
    flowCount: ev.flowCohort.count,
    standaloneCount: ev.standaloneCohort.count,
    excludedTrivialCount: ev.excludedTrivialCount,
    requestCount: ev.windowResources?.tokens?.requestCount ?? 0,
    addedTokens: ev.windowResources?.tokens?.addedTokens ?? null,
    estimatedCostUsd: ev.windowResources?.tokens?.estimatedCostUsd ?? null,
    confidenceLevel: ev.confidence.level,
    confidenceScore: ev.confidence.score,
    alertTriggered: ev.alert.triggered,
    alertReasons: ev.alert.reasons,
    anomalyCodes: ev.anomalies.map(a => a.code),
    majorEventIds: ev.majorEvents.map(e => e.eventId)
  }
}

/**
 * Serializes read -> merge/dedupe -> atomic replace under an exclusive PID/timestamp lock file,
 * preserving ALL non-matching lines (including legacy v1 lines byte-for-byte untouched).
 * Aborts without overwriting on any non-ENOENT read error or corrupt JSONL line.
 */
export function upsertLedgerV2(ledgerPath, entry, lockOpts = {}) {
  const target = resolve(ledgerPath)
  const lockPath = `${target}.lock`
  const envTimeout = parsePosIntEnv('JSK_LEDGER_LOCK_TIMEOUT_MS')
  const envCorruptGrace = parsePosIntEnv('JSK_LEDGER_LOCK_STALE_MS')
  const effectiveOpts = {
    ...(envTimeout !== null ? { timeoutMs: envTimeout } : {}),
    ...(envCorruptGrace !== null ? { corruptGraceMs: envCorruptGrace } : {}),
    ...lockOpts
  }
  return withFileLockSync(lockPath, () => {
    const existing = readRawJsonl(target, { strict: true })
    const serialized = JSON.stringify(entry)
    let replaced = false
    const nextLines = existing.map(item => {
      if (item.obj && item.obj.formulaVersion === FORMULA_VERSION && item.obj.dedupeKey === entry.dedupeKey) {
        replaced = true
        return serialized
      }
      return item.raw
    })
    if (!replaced) nextLines.push(serialized)
    writeFileAtomic(target, nextLines.join('\n') + '\n')
    return { path: target, replaced, totalLines: nextLines.length }
  }, effectiveOpts)
}

function buildTrendFromLedger(priorLedgerEntries, { scopeKey, metricMode, dedupeKey, currentScoreLow, windowStartMs = null, windowEndMs = null }) {
  const v1Preserved = priorLedgerEntries.filter(e => e && e.formulaVersion && e.formulaVersion !== FORMULA_VERSION)
  const currStartMs = parseTimestampMs(windowStartMs)
  const currEndMs = parseTimestampMs(windowEndMs)
  const hasCurrBounds = currStartMs !== null || currEndMs !== null

  const comparable = priorLedgerEntries.filter(e => {
    if (!e || e.formulaVersion !== FORMULA_VERSION) return false
    if (e.scopeKey !== scopeKey || e.metricMode !== metricMode) return false
    if (e.dedupeKey === dedupeKey) return false
    if (hasCurrBounds) {
      // Unbounded current window (e.g. --range all with start=null) has no strictly prior non-overlapping window.
      if (currStartMs === null || currEndMs === null) return false
      const prevStartMs = parseTimestampMs(e.windowStart ?? e.target?.windowStartMs ?? e.target?.windowStart)
      const prevEndMs = parseTimestampMs(e.windowEnd ?? e.target?.windowEndMs ?? e.target?.windowEnd)
      if (prevStartMs === null || prevEndMs === null) return false
      if (prevStartMs > prevEndMs) return false
      // Exclude overlapping windows (prevEnd > currStart && prevStart < currEnd) and future windows (prevStart >= currEnd).
      // Adjacent prior windows (prevEnd <= currStart, e.g. 48..24h vs 24..0h) remain eligible.
      if (prevEndMs > currStartMs || prevStartMs >= currEndMs) return false
    }
    return true
  })
  const recent = comparable.slice(-5)
  const priorScores = recent.map(e => finiteNum(e.scoreLow ?? e.primaryScore)).filter(v => v !== null)
  const rollingBaseline = priorScores.length
    ? round1(priorScores.reduce((s, v) => s + v, 0) / priorScores.length)
    : null
  const deltaVsBaseline = currentScoreLow !== null && rollingBaseline !== null
    ? round1(currentScoreLow - rollingBaseline)
    : null
  const byVersion = {}
  for (const e of comparable) {
    const hash = e.skillsLockHash || 'unknown'
    if (!byVersion[hash]) byVersion[hash] = { hash, entries: 0, scoreSum: 0, scoredCount: 0 }
    byVersion[hash].entries++
    const s = finiteNum(e.scoreLow ?? e.primaryScore)
    if (s !== null) {
      byVersion[hash].scoreSum += s
      byVersion[hash].scoredCount++
    }
  }
  return {
    priorEntryCount: comparable.length,
    priorV2EntryCount: comparable.length,
    priorV1PreservedCount: v1Preserved.length,
    rollingBaseline,
    deltaVsBaseline,
    byVersion: Object.values(byVersion).map(v => ({
      skillsLockHash: v.hash,
      entries: v.entries,
      avgScore: v.scoredCount ? round1(v.scoreSum / v.scoredCount) : null
    }))
  }
}

function compactRequestRow(r, tsMs, { canonRepo = v => v, canonDeliveryKey = v => v, canonicalizeWorktreePath = p => p, resolveCanonicalWorktreeKey = () => null } = {}) {
  const rawRepo = r.repo || null
  const repo = rawRepo ? canonRepo(rawRepo) : null
  const rawKey = r.deliveryKey || (rawRepo && r.prNumber ? `${rawRepo}#${r.prNumber}` : null)
  const rawWt = r.worktree || r.cwd || null
  const wt = rawWt ? canonicalizeWorktreePath(rawWt) : null
  const wtKey = wt ? resolveCanonicalWorktreeKey(wt, repo) : null
  return {
    requestId: r.requestId ?? null,
    sessionId: r.sessionId || null,
    ...(r.runId ? { runId: r.runId } : {}),
    timestampMs: tsMs ?? parseTimestampMs(r.timestampMs ?? r.timestamp ?? r.ts),
    model: r.model || null,
    role: r.role || r.taskRole || null,
    inputTokens: finiteNum(r.inputTokens),
    outputTokens: finiteNum(r.outputTokens),
    cacheWriteTokens: finiteNum(r.cacheWriteTokens),
    cacheReadTokens: finiteNum(r.cacheReadTokens),
    reasoningTokens: finiteNum(r.reasoningTokens),
    addedTokens: finiteNum(r.addedTokens),
    estimatedCostUsd: finiteNum(r.estimatedCostUsd),
    deliveryKey: rawKey ? canonDeliveryKey(rawKey) : null,
    effortPhase: typeof r.effortPhase === 'string' ? r.effortPhase.trim().toLowerCase() : null,
    repo,
    worktree: wt,
    ...(wtKey ? { worktreeKey: wtKey } : {})
  }
}

function compactEffortBucket(bucket, reqIdxByKey, repoNorm) {
  if (!bucket || typeof bucket !== 'object') return null
  const out = { ...bucket }
  if (Array.isArray(bucket.requests)) {
    const requestIndices = []
    const inlineRequests = []
    for (const r of bucket.requests) {
      if (!r || typeof r !== 'object') continue
      const tsMs = parseTimestampMs(r.timestampMs ?? r.timestamp ?? r.ts)
      const k = tsMs !== null ? requestDedupeKey(r, tsMs) : null
      if (k !== null && reqIdxByKey.has(k)) requestIndices.push(reqIdxByKey.get(k))
      else inlineRequests.push(compactRequestRow(r, tsMs, repoNorm))
    }
    delete out.requests
    if (requestIndices.length) out.requestIndices = requestIndices
    if (inlineRequests.length) out.requests = inlineRequests
  }
  return out
}

function buildFactSetForHtml({
  dedupedReqInfo,
  hasRequestLevel,
  sessRoleById,
  sessById,
  scopeSessions,
  scopeFlows,
  scopeWorktrees,
  scopePrs,
  allDeliveries,
  agentKitEvents,
  allMajorEvents,
  mergeGateRecords,
  versionEvidence,
  attributionBySessionId,
  projectKeys,
  winStartMs,
  winEndMs,
  effectiveGap,
  effectiveTimelineMode,
  alertPolicy,
  shortLabels,
  effectiveTimezone,
  effectiveSnapshotAt,
  effectiveScopeKind,
  effectiveSelectedIds,
  canonicalSelectedIds = effectiveSelectedIds,
  target,
  canonRepo = v => v,
  canonDeliveryKey = v => v,
  canonicalizeWorktreePath = p => p,
  resolveCanonicalWorktreeKey = () => null
}) {
  const repoNorm = { canonRepo, canonDeliveryKey, canonicalizeWorktreePath, resolveCanonicalWorktreeKey }
  const reqIdxByKey = new Map()
  const requests = []
  if (hasRequestLevel) {
    // Prune embedded requests to the window (padded by max sensitivity gap for boundary-clipping proxy math)
    // plus any cross-window requests referenced by in-window deliveries' direct effort buckets.
    const padMs = Math.max(effectiveGap || 0, 300_000)
    const neededReqKeys = new Set()
    const hasWinBound = winStartMs !== null || winEndMs !== null
    for (const entry of dedupedReqInfo.entries) {
      if (!hasWinBound) {
        neededReqKeys.add(entry.key)
        continue
      }
      const afterStart = winStartMs === null || entry.tsMs >= winStartMs - padMs
      const beforeEnd = winEndMs === null || entry.tsMs < winEndMs + padMs
      if (afterStart && beforeEnd) neededReqKeys.add(entry.key)
    }
    for (const d of allDeliveries) {
      for (const bucket of [d.effort?.initial, d.effort?.rework]) {
        if (!Array.isArray(bucket?.requests)) continue
        for (const r of bucket.requests) {
          if (!r || typeof r !== 'object') continue
          const tsMs = parseTimestampMs(r.timestampMs ?? r.timestamp ?? r.ts)
          if (tsMs !== null) neededReqKeys.add(requestDedupeKey(r, tsMs))
        }
      }
    }
    for (const entry of dedupedReqInfo.entries) {
      if (!neededReqKeys.has(entry.key)) continue
      reqIdxByKey.set(entry.key, requests.length)
      const row = compactRequestRow(entry.req, entry.tsMs, repoNorm)
      if (!row.role && row.sessionId && sessRoleById.has(row.sessionId)) {
        row.role = sessRoleById.get(row.sessionId)
      }
      requests.push(row)
    }
  }
  const deliveries = allDeliveries.map(d => {
    const effort = d.effort
      ? {
        ...d.effort,
        ...(d.effort.initial ? { initial: compactEffortBucket(d.effort.initial, reqIdxByKey, repoNorm) } : {}),
        ...(d.effort.rework ? { rework: compactEffortBucket(d.effort.rework, reqIdxByKey, repoNorm) } : {})
      }
      : null
    return {
      key: d.key,
      repo: d.repo,
      prNumber: d.prNumber,
      title: d.title,
      mergedAt: d.mergedAt,
      mergeCommitSha: d.mergeCommitSha,
      mergeTreeSha: d.mergeTreeSha,
      mergeKind: d.mergeKind,
      issues: d.issues || [],
      runIds: d.runIds || [],
      sessionIds: d.sessionIds || [],
      worktree: d.worktree || null,
      worktrees: d.worktrees || [],
      review: d.review || {},
      mergeGate: d.mergeGate || null,
      mergeGateHistory: d.mergeGateHistory || [],
      chain: d.chain || null,
      owner: d.owner || null,
      effort,
      reworkChains: Array.isArray(d.reworkChains) ? d.reworkChains : undefined,
      taskRoleBySession: d.taskRoleBySession || {},
      phases: d.phases || null,
      startMs: d.startMs ?? null,
      endMs: d.endMs ?? null,
      evidenceRefs: d.evidenceRefs || [],
      sources: d.sources || []
    }
  })
  const sessions = scopeSessions.map(s => ({
    ...s,
    role: sessRoleById.get(s.id) || 'untagged',
    worktree: sessById.get(s.id)?.cwd || null
  }))
  return {
    requests,
    sessions,
    flows: scopeFlows,
    worktrees: scopeWorktrees,
    prs: scopePrs,
    deliveries,
    events: agentKitEvents,
    majorEvents: allMajorEvents,
    mergeGateRecords,
    versionEvidence,
    attributionBySession: [...attributionBySessionId.values()],
    projects: projectKeys,
    shortLabels,
    hasRequestLevel,
    windowLabel: target?.windowLabel || target?.range || null,
    windowStart: target?.windowStart || null,
    windowEnd: target?.windowEnd || null,
    windowStartMs: winStartMs,
    windowEndMs: winEndMs,
    gapMs: effectiveGap,
    timelineMode: effectiveTimelineMode,
    alertPolicy,
    timezone: effectiveTimezone,
    snapshotAt: effectiveSnapshotAt,
    initialScope: {
      scopeKind: effectiveScopeKind,
      selectedIds: canonicalSelectedIds,
      project: projectKeys.length === 1 ? projectKeys[0] : 'all'
    },
    initialSelection: {
      scopeKind: effectiveScopeKind,
      selectedIds: canonicalSelectedIds,
      project: projectKeys.length === 1 ? projectKeys[0] : 'all'
    }
  }
}

export function evaluateFromBundle({
  bundle,
  target = {},
  repoRoot = null,
  repoRoots = null,
  localEvidence = null,
  skillsLock = null,
  reportTimeLocks = null,
  gitSummary = null,
  gitDeliveries = null,
  ghSummary = null,
  priorLedgerEntries = [],
  worktreeDeleted = false,
  runsTotal = null,
  runsSelected = null,
  runsTruncated = false,
  failedRunFetchIds = [],
  droppedInvalidTimestampRunList = 0,
  orcaSourcePartial = false,
  sessionsTruncated = false,
  sessionsSampled = null,
  sessionsTotal = null,
  requestsTruncated = false,
  requestsSampled = null,
  requestsTotal = null,
  sourceErrors = [],
  windowBounds = null,
  annotations = null,
  snapshotAt = null,
  timezone = null,
  scopeKind = null,
  selectedIds = null,
  gapMs = DEFAULT_PROXY_GAP_MS,
  timelineMode = 'window',
  alertPolicy = null,
  nowIso = null,
  includeFactSet = false
}) {
  const effectiveNowIso = nowIso || snapshotAt || new Date().toISOString()
  const effectiveSnapshotAt = snapshotAt || effectiveNowIso
  const effectiveTimezone = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const effectiveGap = Number.isFinite(gapMs) && gapMs > 0 ? gapMs : DEFAULT_PROXY_GAP_MS
  const effectiveTimelineMode = VALID_TIMELINE_MODES.has(timelineMode) ? timelineMode : 'window'
  const effectiveScopeKind = VALID_SCOPE_KINDS.has(scopeKind)
    ? scopeKind
    : (target?.runId ? 'flow' : target?.worktree ? 'worktree' : 'flow')
  const explicitSelection = Array.isArray(selectedIds)
  const effectiveSelectedIds = explicitSelection ? [...new Set(selectedIds.filter(Boolean).map(String))] : null
  const strictWin = Boolean(windowBounds?.strictFilter !== false && (windowBounds?.startMs !== null && windowBounds?.startMs !== undefined || windowBounds?.endMs !== null && windowBounds?.endMs !== undefined))
  const winStartMs = windowBounds?.startMs ?? parseTimestampMs(target?.windowStart)
  const winEndMs = windowBounds?.endMs ?? parseTimestampMs(target?.windowEnd)

  const effLocalEv = localEvidence || loadLocalJskEvidence(null)
  const mergedAnnotations = mergeAnnotations(bundle?.annotations, annotations)
  const allRepoRoots = [...new Set([...(repoRoots || []), ...(repoRoot ? [repoRoot] : []), ...(target?.extraRepos || [])].filter(Boolean).map(p => resolve(p)))]
  const targetRunId = target?.runId || null

  // --- 0. Build unambiguous canonical repo alias map (owner/repo <-> short basename/slug) ---
  // Forks sharing the same basename keep distinct canonical identities (only unique aliases collapse).
  const aliasCandidates = new Map()
  const registerCanonRepo = (canon, aliases = []) => {
    if (typeof canon !== 'string') return
    const c = canon.trim()
    if (!c || !c.includes('/')) return
    const shortTail = c.split('/').pop()
    for (const a of [c, shortTail, ...aliases]) {
      if (typeof a !== 'string' || !a.trim()) continue
      const k = a.trim().toLowerCase()
      let set = aliasCandidates.get(k)
      if (!set) aliasCandidates.set(k, set = new Set())
      set.add(c)
    }
  }
  for (const root of allRepoRoots) {
    const gh = detectGithubRepo(root)
    if (gh) registerCanonRepo(gh, [basename(root)])
  }
  for (const gd of gitDeliveries?.deliveries || []) {
    if (gd?.repo && gd.repo.includes('/')) {
      registerCanonRepo(gd.repo, gd.repoRoot ? [basename(gd.repoRoot)] : [])
    }
  }
  for (const pr of ghSummary?.prs || []) {
    if (pr?.repo && pr.repo.includes('/')) registerCanonRepo(pr.repo)
  }
  for (const bd of Array.isArray(bundle?.deliveries) ? bundle.deliveries : []) {
    if (bd?.repo && bd.repo.includes('/')) registerCanonRepo(bd.repo)
  }
  for (const proj of Array.isArray(bundle?.catalog?.projects) ? bundle.catalog.projects : []) {
    const pCanon = (proj?.repo && String(proj.repo).includes('/'))
      ? String(proj.repo).trim()
      : (proj?.path && existsSync(proj.path) ? detectGithubRepo(proj.path) : null)
    if (pCanon) registerCanonRepo(pCanon, [proj?.name, proj?.id, proj?.path ? basename(proj.path) : null])
  }
  const uniqueCanonByAlias = new Map()
  for (const [k, set] of aliasCandidates.entries()) {
    if (set.size === 1) uniqueCanonByAlias.set(k, [...set][0])
  }
  const canonRepo = raw => {
    if (typeof raw !== 'string') return raw ?? null
    const t = raw.trim()
    if (!t) return null
    return uniqueCanonByAlias.get(t.toLowerCase()) || t
  }
  const canonDeliveryKey = (rawKey, rawRepo = null, rawPr = null) => {
    if (rawRepo && rawPr !== undefined && rawPr !== null && Number.isFinite(Number(rawPr))) {
      return `${canonRepo(rawRepo)}#${Number(rawPr)}`
    }
    if (typeof rawKey === 'string' && rawKey.trim()) {
      const m = rawKey.trim().match(/^(.+)#(\d+)$/)
      if (m) return `${canonRepo(m[1])}#${m[2]}`
      return rawKey.trim()
    }
    return rawKey ?? null
  }

  // --- 0b. Build single/subset project & --worktree scope isolation matchers (R9) ---
  const catalogProjects = Array.isArray(bundle?.catalog?.projects) ? bundle.catalog.projects : []
  const catalogWorkspaces = Array.isArray(bundle?.catalog?.workspaces) ? bundle.catalog.workspaces : []
  const targetWorktree = target?.worktree ? resolve(String(target.worktree)) : null
  const worktreeScopeActive = Boolean(targetWorktree && !targetRunId)
  const knownWorktreeRoots = [...new Set([
    ...catalogWorkspaces.map(w => w?.path).filter(Boolean).map(p => resolve(String(p))),
    ...(worktreeScopeActive ? [targetWorktree] : [])
  ])].sort((a, b) => b.length - a.length)
  const canonicalizeWorktreePath = p => {
    if (!p) return null
    const rp = resolve(String(p))
    for (const root of knownWorktreeRoots) {
      if (root === '/' ? rp.startsWith('/') : (rp === root || rp.startsWith(root + '/'))) return root
    }
    return rp
  }
  const findCatalogWorkspaceForPath = p => {
    if (!p) return null
    const rp = resolve(String(p))
    let best = null
    let bestLen = -1
    for (const ws of catalogWorkspaces) {
      if (!ws?.path) continue
      const wp = resolve(String(ws.path))
      const matches = wp === '/' ? rp.startsWith('/') : (rp === wp || rp.startsWith(wp + '/'))
      if (matches && wp.length > bestLen) {
        best = ws
        bestLen = wp.length
      }
    }
    return best
  }
  const resolveWorktreeRepo = (wtPath, explicitRepo = null) => {
    if (explicitRepo && String(explicitRepo).trim() && String(explicitRepo).trim().toLowerCase() !== 'unknown') {
      return canonRepo(explicitRepo)
    }
    const ws = findCatalogWorkspaceForPath(wtPath)
    if (ws) {
      const proj = catalogProjects.find(p => p.id === ws.projectId)
      if (proj?.repo || proj?.name || proj?.id) return canonRepo(proj.repo || proj.name || proj.id)
    }
    return null
  }
  const resolveCanonicalWorktreeKey = (wtPath, explicitRepo = null) => {
    if (!wtPath) return null
    const canonWt = canonicalizeWorktreePath(wtPath)
    const repo = resolveWorktreeRepo(canonWt, explicitRepo)
    return repo ? `${repo}::${canonWt}` : null
  }
  const parseWorktreeKey = id => {
    if (typeof id !== 'string') return null
    const cut = id.indexOf('::')
    if (cut < 0) return null
    const rawRepo = id.slice(0, cut)
    return {
      repo: canonRepo(rawRepo) || rawRepo,
      path: canonicalizeWorktreePath(id.slice(cut + 2))
    }
  }
  const worktreeCatalogWs = worktreeScopeActive ? findCatalogWorkspaceForPath(targetWorktree) : null
  const rawTargetProjects = Array.isArray(target?.projects) ? target.projects.filter(Boolean).map(String) : []
  const hasAllProjectFlag = target?.projectScopeAll === true || target?.project === 'all' || rawTargetProjects.includes('all')
  const requestedProjectSpecs = rawTargetProjects.length > 0
    ? rawTargetProjects
    : (target?.project && !/^multi-\d+$/.test(target.project) ? [String(target.project)] : [])
  const projectScopeActive = Boolean(
    !hasAllProjectFlag &&
    !targetRunId &&
    requestedProjectSpecs.length > 0 &&
    (!worktreeScopeActive || target?.projectId || worktreeCatalogWs)
  )

  const allowedProjectIds = new Set()
  const otherProjectIds = new Set()
  const allowedCanonRepos = new Set()
  const otherCanonRepos = new Set()
  const allowedFallbackNames = new Set()
  const otherFallbackNames = new Set()
  const allowedProjectPaths = new Set()
  const otherProjectPaths = new Set()
  let otherCatalogProjectCount = 0

  if (projectScopeActive) {
    const reqSpecSet = new Set(requestedProjectSpecs.map(s => s.toLowerCase()))
    const reqCanonSet = new Set(requestedProjectSpecs.map(s => canonRepo(s)).filter(Boolean).map(s => s.toLowerCase()))
    if (target?.projectId) reqSpecSet.add(String(target.projectId).toLowerCase())

    const matchesSpecProject = proj => {
      const candidates = [
        proj?.id,
        proj?.name,
        proj?.repo,
        proj?.path ? basename(proj.path) : null
      ].filter(Boolean).map(s => String(s).toLowerCase())
      if (candidates.some(c => reqSpecSet.has(c) || reqCanonSet.has(c))) return true
      const pCanon = proj?.repo && String(proj.repo).includes('/') ? String(proj.repo).trim().toLowerCase() : null
      if (pCanon && reqCanonSet.has(pCanon)) return true
      return false
    }

    const matchedAnyCatalog = catalogProjects.some(matchesSpecProject)
    for (const proj of catalogProjects) {
      const isAllowed = matchesSpecProject(proj)
      const targetIds = isAllowed ? allowedProjectIds : otherProjectIds
      const targetRepos = isAllowed ? allowedCanonRepos : otherCanonRepos
      const targetNames = isAllowed ? allowedFallbackNames : otherFallbackNames
      const targetPaths = isAllowed ? allowedProjectPaths : otherProjectPaths
      if (!isAllowed) otherCatalogProjectCount++
      if (proj?.id) targetIds.add(String(proj.id))
      const pCanon = (proj?.repo && String(proj.repo).includes('/'))
        ? String(proj.repo).trim().toLowerCase()
        : (proj?.path && existsSync(proj.path) ? (detectGithubRepo(proj.path)?.toLowerCase() || null) : null)
      if (pCanon) {
        targetRepos.add(pCanon)
      } else {
        for (const nm of [proj?.name, proj?.id, proj?.path ? basename(proj.path) : null]) {
          if (nm) targetNames.add(String(nm).trim().toLowerCase())
        }
      }
      if (proj?.path) targetPaths.add(resolve(proj.path))
    }
    for (const ws of catalogWorkspaces) {
      if (!ws?.path || !ws?.projectId) continue
      if (allowedProjectIds.has(String(ws.projectId))) allowedProjectPaths.add(resolve(ws.path))
      else if (otherProjectIds.has(String(ws.projectId))) otherProjectPaths.add(resolve(ws.path))
    }
    if (!matchedAnyCatalog) {
      for (const spec of requestedProjectSpecs) {
        const c = canonRepo(spec)
        if (c && c.includes('/')) allowedCanonRepos.add(c.toLowerCase())
        else allowedFallbackNames.add(String(spec).trim().toLowerCase())
      }
    }
  }

  const pathMatchesAnyRoot = (p, roots) => {
    if (!p || !roots.size) return false
    const rp = resolve(String(p))
    for (const root of roots) {
      if (rp === root || rp.startsWith(root + '/')) return true
    }
    return false
  }

  const classifyProjectSignal = ({ projectId = null, repo = null, deliveryKey = null, worktree = null, workspacePaths = null } = {}) => {
    if (!projectScopeActive) return 'allow'
    if (projectId !== null && projectId !== undefined && String(projectId).trim()) {
      const pid = String(projectId).trim()
      if (allowedProjectIds.has(pid)) return 'allow'
      if (otherProjectIds.has(pid)) return 'deny'
    }
    const rawRepo = repo || (typeof deliveryKey === 'string' && deliveryKey.includes('#') ? deliveryKey.slice(0, deliveryKey.lastIndexOf('#')) : null)
    if (rawRepo && String(rawRepo).trim()) {
      const cRepo = canonRepo(rawRepo)
      const cLow = String(cRepo || rawRepo).trim().toLowerCase()
      if (allowedCanonRepos.has(cLow)) return 'allow'
      if (otherCanonRepos.has(cLow)) return 'deny'
      const tail = cLow.includes('/') ? cLow.split('/').pop() : cLow
      if (otherFallbackNames.has(cLow) || otherFallbackNames.has(tail)) return 'deny'
      if (allowedFallbackNames.has(cLow) || allowedFallbackNames.has(tail)) {
        // Avoid collapsing a foreign fork repo when the allowed project pins an explicit owner/repo.
        if (!cLow.includes('/') || allowedCanonRepos.size === 0) return 'allow'
      }
      if (cLow.includes('/') && (allowedCanonRepos.size > 0 || otherCanonRepos.size > 0)) return 'deny'
      if (otherCatalogProjectCount > 0) return 'deny'
      if (allowedFallbackNames.size > 0) return 'deny'
    }
    const allPaths = [
      ...(worktree ? [worktree] : []),
      ...(Array.isArray(workspacePaths) ? workspacePaths : [])
    ].filter(Boolean)
    for (const p of allPaths) {
      if (pathMatchesAnyRoot(p, allowedProjectPaths)) return 'allow'
      if (pathMatchesAnyRoot(p, otherProjectPaths)) return 'deny'
    }
    return 'unknown'
  }

  const acceptProjectVerdict = verdict => {
    if (!projectScopeActive) return true
    if (verdict === 'allow') return true
    if (verdict === 'deny') return false
    return otherCatalogProjectCount === 0
  }

  const pathMatchesTargetWorktree = p => {
    if (!worktreeScopeActive || !p) return false
    const rp = resolve(String(p))
    return rp === targetWorktree || rp.startsWith(targetWorktree + '/')
  }
  const classifyWorktreePaths = ({ worktree = null, workspacePaths = null } = {}) => {
    if (!worktreeScopeActive) return 'allow'
    const allPaths = [
      ...(worktree ? [worktree] : []),
      ...(Array.isArray(workspacePaths) ? workspacePaths : [])
    ].filter(Boolean)
    if (!allPaths.length) return 'unknown'
    return allPaths.some(pathMatchesTargetWorktree) ? 'allow' : 'deny'
  }
  let hasOtherWorktrees = false
  if (worktreeScopeActive) {
    const checkOtherPath = p => {
      if (p && !pathMatchesTargetWorktree(p)) hasOtherWorktrees = true
    }
    for (const ws of catalogWorkspaces) checkOtherPath(ws?.path)
    for (const r of Array.isArray(bundle?.runs?.runs) ? bundle.runs.runs : []) {
      checkOtherPath(r?.worktree)
      for (const wp of Array.isArray(r?.workspacePaths) ? r.workspacePaths : []) checkOtherPath(wp)
    }
    for (const rep of Object.values(bundle?.runRetros || {})) {
      for (const wp of Array.isArray(rep?.subject?.workspacePaths) ? rep.subject.workspacePaths : []) checkOtherPath(wp)
    }
    for (const d of Array.isArray(bundle?.deliveries) ? bundle.deliveries : []) {
      checkOtherPath(d?.worktree)
      for (const wp of Array.isArray(d?.worktrees) ? d.worktrees : []) checkOtherPath(wp)
    }
    for (const s of Array.isArray(bundle?.sessions?.items) ? bundle.sessions.items : []) {
      checkOtherPath(s?.cwd || s?.worktree)
    }
    for (const req of Array.isArray(bundle?.requests) ? bundle.requests : []) {
      checkOtherPath(req?.worktree || req?.cwd)
    }
  }
  const hasCompetingWorktreeScope = worktreeScopeActive && (catalogProjects.length > 1 || hasOtherWorktrees)
  const acceptWorktreeVerdict = verdict => {
    if (!worktreeScopeActive) return true
    if (verdict === 'allow') return true
    if (verdict === 'deny') return false
    return !hasCompetingWorktreeScope
  }

  // Pre-collect ownership hints across raw deliveries/runs/sessions BEFORE filtering (so unlabeled requests inherit project/worktree ownership).
  const rawRunVerdictById = new Map()
  const rawDeliveryVerdictByKey = new Map()
  const rawSessionVerdictsById = new Map()
  const rawWtRunVerdictById = new Map()
  const rawWtDeliveryVerdictByKey = new Map()
  const rawWtSessionVerdictsById = new Map()
  const addVerdictEntry = (map, id, verdict) => {
    if (!id || !verdict || verdict === 'unknown') return
    let s = map.get(id)
    if (!s) map.set(id, s = new Set())
    s.add(verdict)
  }
  const addRawSessionVerdict = (sid, verdict) => addVerdictEntry(rawSessionVerdictsById, sid, verdict)
  const mergeVerdictSet = set => {
    if (!set || !set.size) return 'unknown'
    if (set.has('allow')) return 'allow'
    if (set.has('deny')) return 'deny'
    return 'unknown'
  }

  if (projectScopeActive || worktreeScopeActive) {
    const rawRunsAll = Array.isArray(bundle?.runs?.runs) ? bundle.runs.runs : []
    for (const r of rawRunsAll) {
      if (!r?.runId) continue
      if (projectScopeActive) {
        const v = classifyProjectSignal({ projectId: r.projectId, repo: r.repo, workspacePaths: r.workspacePaths })
        rawRunVerdictById.set(r.runId, v)
        for (const sid of Array.isArray(r.sessionIds) ? r.sessionIds : []) addRawSessionVerdict(sid, v)
      }
      if (worktreeScopeActive) {
        const wv = classifyWorktreePaths({ worktree: r.worktree, workspacePaths: r.workspacePaths })
        rawWtRunVerdictById.set(r.runId, wv)
        for (const sid of Array.isArray(r.sessionIds) ? r.sessionIds : []) addVerdictEntry(rawWtSessionVerdictsById, sid, wv)
      }
    }
    for (const rep of Object.values(bundle?.runRetros || {})) {
      const rid = rep?.subject?.id
      if (!rid) continue
      if (projectScopeActive) {
        const v = classifyProjectSignal({ projectId: rep.subject?.projectId, repo: rep.subject?.repo, workspacePaths: rep.subject?.workspacePaths })
        const prev = rawRunVerdictById.get(rid)
        const eff = v !== 'unknown' ? v : (prev || 'unknown')
        rawRunVerdictById.set(rid, eff)
        for (const sid of collectRunSessionIds(rep)) addRawSessionVerdict(sid, eff)
      }
      if (worktreeScopeActive) {
        const wv = classifyWorktreePaths({ workspacePaths: rep.subject?.workspacePaths })
        const prev = rawWtRunVerdictById.get(rid)
        const eff = wv !== 'unknown' ? wv : (prev || 'unknown')
        rawWtRunVerdictById.set(rid, eff)
        for (const sid of collectRunSessionIds(rep)) addVerdictEntry(rawWtSessionVerdictsById, sid, eff)
      }
    }
    const rawDeliverySources = [
      ...(gitDeliveries?.deliveries || []),
      ...(ghSummary?.prs || []).filter(p => p.state === 'MERGED' || p.mergedAt),
      ...(Array.isArray(bundle?.deliveries) ? bundle.deliveries : []),
      ...Object.entries(mergedAnnotations.deliveries).map(([k, v]) => ({ key: k, ...v }))
    ]
    for (const d of rawDeliverySources) {
      if (!d || typeof d !== 'object') continue
      const rawKey = deliveryKeyOf(d)
      const cKey = canonDeliveryKey(rawKey, d.repo, d.prNumber ?? d.pr)
      if (projectScopeActive) {
        const v = classifyProjectSignal({ projectId: d.projectId, repo: d.repo, deliveryKey: cKey, worktree: d.worktree, workspacePaths: d.worktrees })
        rawDeliveryVerdictByKey.set(cKey, v)
        for (const sid of Array.isArray(d.sessionIds) ? d.sessionIds : []) addRawSessionVerdict(sid, v)
        for (const rid of Array.isArray(d.runIds) ? d.runIds : []) {
          if (v !== 'unknown' && (!rawRunVerdictById.has(rid) || rawRunVerdictById.get(rid) === 'unknown')) {
            rawRunVerdictById.set(rid, v)
          }
        }
      }
      if (worktreeScopeActive) {
        const wv = classifyWorktreePaths({ worktree: d.worktree, workspacePaths: d.worktrees })
        const prev = rawWtDeliveryVerdictByKey.get(cKey)
        const eff = wv !== 'unknown' ? wv : (prev || 'unknown')
        rawWtDeliveryVerdictByKey.set(cKey, eff)
        for (const sid of Array.isArray(d.sessionIds) ? d.sessionIds : []) addVerdictEntry(rawWtSessionVerdictsById, sid, eff)
        for (const rid of Array.isArray(d.runIds) ? d.runIds : []) {
          if (eff !== 'unknown' && (!rawWtRunVerdictById.has(rid) || rawWtRunVerdictById.get(rid) === 'unknown')) {
            rawWtRunVerdictById.set(rid, eff)
          }
        }
      }
    }
    for (const s of Array.isArray(bundle?.sessions?.items) ? bundle.sessions.items : []) {
      if (!s?.sessionId) continue
      const rids = [s.runId, s.worker?.runId, ...(Array.isArray(s.linkRunIds) ? s.linkRunIds : [])].filter(Boolean)
      if (projectScopeActive) {
        let v = classifyProjectSignal({ projectId: s.projectId, repo: s.repo, worktree: s.cwd })
        if (v === 'unknown') {
          const rSet = new Set(rids.map(rid => rawRunVerdictById.get(rid)).filter(x => x && x !== 'unknown'))
          v = mergeVerdictSet(rSet)
        }
        addRawSessionVerdict(s.sessionId, v)
      }
      if (worktreeScopeActive) {
        let wv = classifyWorktreePaths({ worktree: s.cwd || s.worktree })
        if (wv === 'unknown') {
          const rSet = new Set(rids.map(rid => rawWtRunVerdictById.get(rid)).filter(x => x && x !== 'unknown'))
          wv = mergeVerdictSet(rSet)
        }
        addVerdictEntry(rawWtSessionVerdictsById, s.sessionId, wv)
      }
    }
    for (const req of Array.isArray(bundle?.requests) ? bundle.requests : []) {
      if (!req?.sessionId) continue
      if (projectScopeActive) {
        const v = classifyProjectSignal({ projectId: req.projectId, repo: req.repo, deliveryKey: req.deliveryKey ? canonDeliveryKey(req.deliveryKey) : null, worktree: req.worktree || req.cwd })
        addRawSessionVerdict(req.sessionId, v)
      }
      if (worktreeScopeActive) {
        const wv = classifyWorktreePaths({ worktree: req.worktree || req.cwd })
        addVerdictEntry(rawWtSessionVerdictsById, req.sessionId, wv)
      }
    }
  }

  const classifyRequestWtVerdict = req => {
    if (!worktreeScopeActive) return 'allow'
    const direct = classifyWorktreePaths({ worktree: req?.worktree || req?.cwd })
    if (direct !== 'unknown') return direct
    const dKey = req?.deliveryKey ? canonDeliveryKey(req.deliveryKey) : (req?.repo && req?.prNumber ? canonDeliveryKey(null, req.repo, req.prNumber) : null)
    if (dKey && rawWtDeliveryVerdictByKey.has(dKey) && rawWtDeliveryVerdictByKey.get(dKey) !== 'unknown') {
      return rawWtDeliveryVerdictByKey.get(dKey)
    }
    if (req?.runId && rawWtRunVerdictById.has(req.runId) && rawWtRunVerdictById.get(req.runId) !== 'unknown') {
      return rawWtRunVerdictById.get(req.runId)
    }
    if (req?.sessionId && rawWtSessionVerdictsById.has(req.sessionId)) {
      return mergeVerdictSet(rawWtSessionVerdictsById.get(req.sessionId))
    }
    return 'unknown'
  }

  const classifyRequestVerdict = req => {
    if (!projectScopeActive) return 'allow'
    const direct = classifyProjectSignal({
      projectId: req?.projectId,
      repo: req?.repo,
      deliveryKey: req?.deliveryKey ? canonDeliveryKey(req.deliveryKey) : (req?.repo && req?.prNumber ? canonDeliveryKey(null, req.repo, req.prNumber) : null),
      worktree: req?.worktree || req?.cwd
    })
    if (direct !== 'unknown') return direct
    if (req?.runId && rawRunVerdictById.has(req.runId)) {
      const rv = rawRunVerdictById.get(req.runId)
      if (rv !== 'unknown') return rv
    }
    if (req?.sessionId && rawSessionVerdictsById.has(req.sessionId)) {
      return mergeVerdictSet(rawSessionVerdictsById.get(req.sessionId))
    }
    return 'unknown'
  }

  // --- 1. Load & deduplicate requests (A03, P02, P10) ---
  const hasRequestLevel = Array.isArray(bundle?.requests)
  const projectFilteredRequests = hasRequestLevel
    ? bundle.requests.filter(r =>
      (!projectScopeActive || acceptProjectVerdict(classifyRequestVerdict(r))) &&
      (!worktreeScopeActive || acceptWorktreeVerdict(classifyRequestWtVerdict(r)))
    )
    : []
  const dedupedReqInfo = hasRequestLevel
    ? dedupeRequests(projectFilteredRequests)
    : { unique: [], entries: [], duplicateCount: 0, invalidTimestampCount: 0 }
  const allUniqueRequests = dedupedReqInfo.unique
  const windowAllRequests = hasRequestLevel
    ? allUniqueRequests.filter(r => (winStartMs === null && winEndMs === null) ? true : isInTimeWindow(r.timestampMs, winStartMs, winEndMs))
    : []

  // --- 2. Load Runs & Sessions (keeping W2 R1/R2 twin & closure safety) ---
  const runRetrosObj = bundle?.runRetros || {}
  const rawRunsList = Array.isArray(bundle?.runs?.runs) ? bundle.runs.runs : []
  const projectFilteredRunsList = (projectScopeActive || worktreeScopeActive)
    ? rawRunsList.filter(r => {
      if (projectScopeActive && !acceptProjectVerdict(rawRunVerdictById.get(r?.runId) || classifyProjectSignal({ projectId: r?.projectId, repo: r?.repo, workspacePaths: r?.workspacePaths }))) {
        return false
      }
      if (worktreeScopeActive && !acceptWorktreeVerdict(rawWtRunVerdictById.get(r?.runId) || classifyWorktreePaths({ worktree: r?.worktree, workspacePaths: r?.workspacePaths }))) {
        return false
      }
      return true
    })
    : rawRunsList
  const runsIndex = new Map(projectFilteredRunsList.map(r => [r.runId, r]))
  let droppedInvalidTimestampRuns = 0
  const runRetroList = Object.values(runRetrosObj).filter(report => {
    if (!report?.subject?.id) return false
    if (targetRunId && report.subject.id !== targetRunId) return false
    if (projectScopeActive && !acceptProjectVerdict(rawRunVerdictById.get(report.subject.id) || classifyProjectSignal({ projectId: report.subject?.projectId, repo: report.subject?.repo, workspacePaths: report.subject?.workspacePaths }))) {
      return false
    }
    if (worktreeScopeActive && !acceptWorktreeVerdict(rawWtRunVerdictById.get(report.subject.id) || classifyWorktreePaths({ workspacePaths: report.subject?.workspacePaths }))) {
      return false
    }
    if (!strictWin) return true
    const runMeta = runsIndex.get(report.subject.id)
    const ts = parseTimestampMs(report.subject.endedAt) ??
      parseTimestampMs(report.subject.startedAt) ??
      parseTimestampMs(runMeta?.endedAt) ??
      parseTimestampMs(runMeta?.startedAt)
    if (ts === null) {
      droppedInvalidTimestampRuns++
      return false
    }
    return isInTimeWindow(ts, winStartMs, winEndMs)
  })

  const rawSessItemsAll = Array.isArray(bundle?.sessions?.items) ? bundle.sessions.items : []
  const rawSessItems = (projectScopeActive || worktreeScopeActive)
    ? rawSessItemsAll.filter(item => {
      if (!item?.sessionId) return false
      if (projectScopeActive) {
        const direct = classifyProjectSignal({ projectId: item.projectId, repo: item.repo, worktree: item.cwd })
        const pv = direct !== 'unknown' ? direct : mergeVerdictSet(rawSessionVerdictsById.get(item.sessionId))
        if (!acceptProjectVerdict(pv)) return false
      }
      if (worktreeScopeActive) {
        const wtDirect = classifyWorktreePaths({ worktree: item.cwd || item.worktree })
        const wv = wtDirect !== 'unknown' ? wtDirect : mergeVerdictSet(rawWtSessionVerdictsById.get(item.sessionId))
        if (!acceptWorktreeVerdict(wv)) return false
      }
      return true
    })
    : rawSessItemsAll
  let droppedInvalidTimestampSessions = 0
  const sessItems = strictWin
    ? rawSessItems.filter(item => {
      const ts = parseTimestampMs(item?.endedAt) ?? parseTimestampMs(item?.startedAt)
      if (ts === null) {
        droppedInvalidTimestampSessions++
        return false
      }
      return isInTimeWindow(ts, winStartMs, winEndMs)
    })
    : rawSessItems

  const linkedSessionIdsByRunId = new Map()
  const addLinked = (rid, sid) => {
    if (!rid || !sid) return
    let s = linkedSessionIdsByRunId.get(rid)
    if (!s) linkedSessionIdsByRunId.set(rid, s = new Set())
    s.add(sid)
  }
  const sessById = new Map()
  const sessRoleById = new Map()
  const explicitRunIdsBySessionId = new Map()
  const addExplicitRun = (sid, rid) => {
    if (!sid || !rid) return
    let s = explicitRunIdsBySessionId.get(sid)
    if (!s) explicitRunIdsBySessionId.set(sid, s = new Set())
    s.add(rid)
  }

  for (const item of rawSessItems) {
    if (!item?.sessionId) continue
    sessById.set(item.sessionId, item)
    if (item.agentRole) sessRoleById.set(item.sessionId, String(item.agentRole).toLowerCase())
    for (const rid of [item.runId, item.worker?.runId, ...(Array.isArray(item.linkRunIds) ? item.linkRunIds : [])]) {
      if (rid) addExplicitRun(item.sessionId, rid)
    }
  }
  // Synthesize minimal session metadata for sessions appearing only in requests[]
  for (const req of allUniqueRequests) {
    if (!req.sessionId) continue
    if (!sessById.has(req.sessionId)) {
      sessById.set(req.sessionId, {
        sessionId: req.sessionId,
        runId: req.runId || null,
        parentSessionId: req.parentSessionId || null,
        childSessionIds: Array.isArray(req.childSessionIds) ? req.childSessionIds : [],
        cwd: req.worktree || req.cwd || null,
        repo: req.repo || null
      })
    }
    if (req.runId) addExplicitRun(req.sessionId, req.runId)
    if (req.role && !sessRoleById.has(req.sessionId)) sessRoleById.set(req.sessionId, String(req.role).toLowerCase())
  }

  const canAssignToOrcaRun = (runId, sid) => {
    const exp = explicitRunIdsBySessionId.get(sid)
    const item = sessById.get(sid)
    if (item?.attributionConflict) return false
    return !exp || exp.size === 0 || exp.has(runId)
  }
  for (const item of sessById.values()) {
    const rids = explicitRunIdsBySessionId.get(item.sessionId)
    if (!rids || rids.size !== 1 || item.attributionConflict) continue
    const [rid] = rids
    addLinked(rid, item.sessionId)
    for (const cid of item.childSessionIds || []) {
      if (canAssignToOrcaRun(rid, cid)) addLinked(rid, cid)
    }
  }
  // Also link explicit multi-run items strictly to their listed runs when not conflicting
  for (const item of rawSessItems) {
    if (!item?.sessionId || item.attributionConflict) continue
    const rids = [item.runId, item.worker?.runId, ...(Array.isArray(item.linkRunIds) ? item.linkRunIds : [])].filter(Boolean)
    for (const rid of rids) {
      addLinked(rid, item.sessionId)
      for (const cid of item.childSessionIds || []) {
        if (canAssignToOrcaRun(rid, cid)) addLinked(rid, cid)
      }
    }
  }

  // Deduplicate child/coordinator `session:*` runs against parent Orca Runs
  const orcaRunRetros = runRetroList.filter(r => !String(r.subject?.id || '').startsWith('session:'))
  const sessionRunRetros = runRetroList.filter(r => String(r.subject?.id || '').startsWith('session:'))
  const orcaRunIds = new Set(orcaRunRetros.map(r => r.subject.id))
  const orcaReportById = new Map(orcaRunRetros.map(r => [r.subject.id, r]))
  const orcaOwnedByRunId = new Map()
  const orcaCoordByRunId = new Map()
  const orcaOwnersBySessionId = new Map()
  const registerOrcaSession = (runId, sid) => {
    if (!runId || !sid) return false
    let owned = orcaOwnedByRunId.get(runId)
    if (!owned) orcaOwnedByRunId.set(runId, owned = new Set())
    const addedOwned = !owned.has(sid)
    owned.add(sid)
    let owners = orcaOwnersBySessionId.get(sid)
    if (!owners) orcaOwnersBySessionId.set(sid, owners = new Set())
    const addedOwner = !owners.has(runId)
    owners.add(runId)
    return addedOwned || addedOwner
  }
  for (const report of orcaRunRetros) {
    const rid = report.subject.id
    const runMeta = runsIndex.get(rid) || null
    orcaCoordByRunId.set(rid, collectCoordinatorSessionIds(report, runMeta))
    for (const sid of collectRunSessionIds(report, linkedSessionIdsByRunId.get(rid) || null, runMeta)) {
      registerOrcaSession(rid, sid)
    }
  }
  let closureChanged = true
  while (closureChanged) {
    closureChanged = false
    for (const item of sessById.values()) {
      if (!item?.sessionId) continue
      const parentOwners = item.parentSessionId ? orcaOwnersBySessionId.get(item.parentSessionId) : null
      if (parentOwners) {
        for (const ownerRid of parentOwners) {
          if (canAssignToOrcaRun(ownerRid, item.sessionId) && registerOrcaSession(ownerRid, item.sessionId)) {
            closureChanged = true
          }
        }
      }
      const selfOwners = orcaOwnersBySessionId.get(item.sessionId)
      if (selfOwners && Array.isArray(item.childSessionIds)) {
        for (const ownerRid of selfOwners) {
          for (const cid of item.childSessionIds) {
            if (canAssignToOrcaRun(ownerRid, cid) && registerOrcaSession(ownerRid, cid)) {
              closureChanged = true
            }
          }
        }
      }
    }
  }

  const coordTwinsByRunId = new Map()
  const subsumedSessionIds = new Set()
  const keptSessionRunRetros = []
  for (const sReport of sessionRunRetros) {
    const rootSid = String(sReport.subject.id).slice('session:'.length)
    const sItem = sessById.get(rootSid) || null
    const allExplicitRids = new Set([
      sReport.subject?.runId,
      sItem?.runId,
      sItem?.worker?.runId,
      ...(Array.isArray(sItem?.linkRunIds) ? sItem.linkRunIds : [])
    ].filter(Boolean))
    const directRids = [...allExplicitRids].filter(rid => orcaRunIds.has(rid))
    const graphRids = [...new Set([
      ...(orcaOwnersBySessionId.get(rootSid) || []),
      ...(sReport.subject?.parentSessionId ? (orcaOwnersBySessionId.get(sReport.subject.parentSessionId) || []) : [])
    ].filter(rid => orcaRunIds.has(rid)))]
    const allCandidates = [...new Set([...directRids, ...graphRids])]

    if (allCandidates.length > 0 && !targetRunId) {
      let pool = directRids.length > 0 ? directRids : graphRids
      if (allExplicitRids.size > 0) pool = pool.filter(rid => allExplicitRids.has(rid))
      if (pool.length > 0) {
        const sSpan = getReportTimeSpan(sReport, runsIndex.get(sReport.subject.id) || null, sItem)
        if (sSpan) {
          pool = pool.filter(rid => {
            const pSpan = getReportTimeSpan(orcaReportById.get(rid), runsIndex.get(rid) || null, null)
            return !pSpan || timeSpansOverlap(sSpan, pSpan)
          })
        }
      }
      const uniqueOwnerRunId = pool.length === 1 ? pool[0] : null
      const childSids = collectRunSessionIds(sReport, linkedSessionIdsByRunId.get(sReport.subject.id) || null, runsIndex.get(sReport.subject.id) || null)
      subsumedSessionIds.add(rootSid)
      for (const sid of childSids) subsumedSessionIds.add(sid)

      if (uniqueOwnerRunId) {
        if (canAssignToOrcaRun(uniqueOwnerRunId, rootSid)) registerOrcaSession(uniqueOwnerRunId, rootSid)
        for (const sid of childSids) {
          if (canAssignToOrcaRun(uniqueOwnerRunId, sid)) registerOrcaSession(uniqueOwnerRunId, sid)
        }
        if (orcaCoordByRunId.get(uniqueOwnerRunId)?.has(rootSid)) {
          let arr = coordTwinsByRunId.get(uniqueOwnerRunId)
          if (!arr) coordTwinsByRunId.set(uniqueOwnerRunId, arr = [])
          arr.push(sReport)
        }
      }
    } else {
      keptSessionRunRetros.push(sReport)
    }
  }

  const activeRunRetros = [...orcaRunRetros, ...keptSessionRunRetros]
  const runSessionIds = new Set(subsumedSessionIds)
  const allUnits = []
  for (const report of orcaRunRetros) {
    const rid = report.subject.id
    const runMeta = runsIndex.get(rid) || null
    const extraSids = orcaOwnedByRunId.get(rid) || null
    for (const sid of collectRunSessionIds(report, extraSids, runMeta)) runSessionIds.add(sid)
    const twins = coordTwinsByRunId.get(rid) || null
    const promotedCode = twins ? mergeTwinCodeOutput(report, twins) : null
    allUnits.push(buildDiagnosticRunUnit(report, runMeta, effLocalEv, skillsLock, {
      worktreeDeleted,
      extraSessionIds: extraSids,
      codeOutputOverride: promotedCode
    }))
  }
  for (const sReport of keptSessionRunRetros) {
    const rid = sReport.subject.id
    const rootSid = String(rid).slice('session:'.length)
    const runMeta = runsIndex.get(rid) || null
    const extraSids = linkedSessionIdsByRunId.get(rid) || null
    if (rootSid) runSessionIds.add(rootSid)
    for (const sid of collectRunSessionIds(sReport, extraSids, runMeta)) runSessionIds.add(sid)
    allUnits.push(buildDiagnosticRunUnit(sReport, runMeta, effLocalEv, skillsLock, {
      worktreeDeleted,
      extraSessionIds: extraSids
    }))
  }
  let standaloneClosure = true
  while (standaloneClosure) {
    standaloneClosure = false
    for (const item of rawSessItems) {
      if (!item?.sessionId) continue
      if (item.parentSessionId && runSessionIds.has(item.parentSessionId) && !runSessionIds.has(item.sessionId)) {
        runSessionIds.add(item.sessionId)
        standaloneClosure = true
      }
      if (runSessionIds.has(item.sessionId) && Array.isArray(item.childSessionIds)) {
        for (const cid of item.childSessionIds) {
          if (cid && !runSessionIds.has(cid)) {
            runSessionIds.add(cid)
            standaloneClosure = true
          }
        }
      }
    }
  }
  if (!targetRunId) {
    for (const item of sessItems) {
      if (!item?.sessionId) continue
      if (runSessionIds.has(item.sessionId)) continue
      if (item.parentSessionId && runSessionIds.has(item.parentSessionId)) continue
      if (item.runId || item.worker?.runId || (Array.isArray(item.linkRunIds) && item.linkRunIds.length > 0)) continue
      allUnits.push(buildDiagnosticSessionUnit(item, effLocalEv, skillsLock))
    }
  }

  // --- 3. Session attribution status: bound / unbound / conflict (P03, P15) ---
  const sessionKeyToId = new Map()
  const allSessionIds = new Set()
  for (const item of sessById.values()) {
    allSessionIds.add(item.sessionId)
    sessionKeyToId.set(sha256(item.sessionId), item.sessionId)
  }
  for (const u of allUnits) {
    for (const sid of u.sessionIds || []) {
      allSessionIds.add(sid)
      sessionKeyToId.set(sha256(sid), sid)
    }
  }
  const attributionBySessionId = new Map()
  const boundRunBySessionId = new Map()
  for (const sid of allSessionIds) {
    const item = sessById.get(sid) || null
    const explicit = new Set(explicitRunIdsBySessionId.get(sid) || [])
    const owners = new Set(orcaOwnersBySessionId.get(sid) || [])
    const hasConflict = Boolean(item?.attributionConflict) || explicit.size > 1
    let status = 'unbound'
    let assignedRunIds = []
    if (hasConflict) {
      status = 'conflict'
      assignedRunIds = [...new Set([...explicit, ...owners])].sort()
    } else if (explicit.size === 1) {
      status = 'bound'
      assignedRunIds = [...explicit]
      boundRunBySessionId.set(sid, assignedRunIds[0])
    } else if (owners.size === 1) {
      status = 'bound'
      assignedRunIds = [...owners]
      boundRunBySessionId.set(sid, assignedRunIds[0])
    } else if (owners.size > 1) {
      status = 'conflict'
      assignedRunIds = [...owners].sort()
    }
    attributionBySessionId.set(sid, {
      sessionId: sid,
      attributionStatus: status,
      assignedRunIds,
      explicitRunIds: [...explicit].sort()
    })
  }
  // Also infer worktree composite keys for sessions
  const resolveSessionRepo = sid => {
    const item = sessById.get(sid)
    if (item?.repo) return canonRepo(item.repo)
    const reqRepo = windowAllRequests.find(r => r.sessionId === sid && r.repo)?.repo
    if (reqRepo) return canonRepo(reqRepo)
    const cwd = item?.cwd
    if (cwd) {
      const ws = findCatalogWorkspaceForPath(cwd)
      if (ws) {
        const proj = catalogProjects.find(p => p.id === ws.projectId)
        if (proj?.repo || proj?.name || proj?.id) return canonRepo(proj.repo || proj.name || proj.id)
      }
    }
    return canonRepo(target?.project || 'unknown')
  }

  // --- 4. Assemble raw shared agentKitEvents (project-filtered BEFORE defaultRepo stamping) ---
  const rawCombinedEventsAll = [
    ...(effLocalEv.events || []),
    ...(Array.isArray(bundle?.events) ? bundle.events : []),
    ...(mergedAnnotations.events || [])
  ]
  const rawCombinedEvents = (projectScopeActive || worktreeScopeActive)
    ? rawCombinedEventsAll.filter(ev => {
      if (!ev || typeof ev !== 'object') return false
      const dKey = ev.deliveryKey ? canonDeliveryKey(ev.deliveryKey) : (ev.repo && (ev.prNumber ?? ev.pr) ? canonDeliveryKey(null, ev.repo, ev.prNumber ?? ev.pr) : null)
      const evSid = ev.sessionId || (ev.sessionKey ? sessionKeyToId.get(ev.sessionKey) : null) || null
      if (projectScopeActive) {
        const direct = classifyProjectSignal({ projectId: ev.projectId, repo: ev.repo, deliveryKey: dKey, worktree: ev.worktree })
        let pv = direct
        if (pv === 'unknown' && ev.runId && rawRunVerdictById.has(ev.runId)) pv = rawRunVerdictById.get(ev.runId)
        if (pv === 'unknown' && evSid && rawSessionVerdictsById.has(evSid)) pv = mergeVerdictSet(rawSessionVerdictsById.get(evSid))
        if (!acceptProjectVerdict(pv)) return false
      }
      if (worktreeScopeActive) {
        let wv = classifyWorktreePaths({ worktree: ev.worktree })
        if (wv === 'unknown' && dKey && rawWtDeliveryVerdictByKey.has(dKey)) wv = rawWtDeliveryVerdictByKey.get(dKey)
        if (wv === 'unknown' && ev.runId && rawWtRunVerdictById.has(ev.runId)) wv = rawWtRunVerdictById.get(ev.runId)
        if (wv === 'unknown' && evSid && rawWtSessionVerdictsById.has(evSid)) wv = mergeVerdictSet(rawWtSessionVerdictsById.get(evSid))
        if (!acceptWorktreeVerdict(wv)) return false
      }
      return true
    })
    : rawCombinedEventsAll
  const defaultEventRepo = (!Array.isArray(target?.projects) || target.projects.length <= 1) && target?.project && target.project !== 'all'
    ? canonRepo(target.project)
    : null
  const rawAgentKitEvents = buildSharedAgentKitEvents(rawCombinedEvents, {
    sessionKeyToId,
    defaultRepo: defaultEventRepo
  }).map(ev => {
    const repo = ev.repo ? canonRepo(ev.repo) : null
    const wt = ev.worktree ? canonicalizeWorktreePath(ev.worktree) : null
    const wtKey = wt ? resolveCanonicalWorktreeKey(wt, repo) : null
    return {
      ...ev,
      repo,
      deliveryKey: ev.deliveryKey ? canonDeliveryKey(ev.deliveryKey) : null,
      ...(wt ? { worktree: wt } : {}),
      ...(wtKey ? { worktreeKey: wtKey } : {})
    }
  })

  // --- 5. Assemble deliveries (canonicalRepo#prNumber ONLY; never merge across repos by SHA!) ---
  const deliveryMap = new Map()
  const repoShaToDeliveryKey = new Map()
  const upsertRawDelivery = (raw, sourceTag) => {
    if (!raw || typeof raw !== 'object') return
    const rawKey = deliveryKeyOf(raw)
    const rawRepo = raw.repo || (rawKey.includes('#') ? rawKey.slice(0, rawKey.lastIndexOf('#')) : null)
    const prFromKey = rawKey.includes('#') ? Number(rawKey.slice(rawKey.lastIndexOf('#') + 1)) : null
    const prNum = raw.prNumber ?? raw.pr ?? (Number.isInteger(prFromKey) && prFromKey > 0 ? prFromKey : null)
    const repo = rawRepo ? canonRepo(rawRepo) : null
    const key = repo && prNum !== null && prNum !== undefined ? `${repo}#${prNum}` : canonDeliveryKey(rawKey)
    if (projectScopeActive) {
      const dv = classifyProjectSignal({ projectId: raw.projectId, repo, deliveryKey: key, worktree: raw.worktree, workspacePaths: raw.worktrees })
      if (!acceptProjectVerdict(dv)) return
    }
    if (worktreeScopeActive) {
      let wv = classifyWorktreePaths({ worktree: raw.worktree, workspacePaths: raw.worktrees })
      if (wv === 'unknown' && rawWtDeliveryVerdictByKey.has(key)) wv = rawWtDeliveryVerdictByKey.get(key)
      if (wv === 'unknown' && Array.isArray(raw.sessionIds)) {
        const sSet = new Set(raw.sessionIds.map(sid => mergeVerdictSet(rawWtSessionVerdictsById.get(sid))).filter(v => v !== 'unknown'))
        wv = mergeVerdictSet(sSet)
      }
      if (!acceptWorktreeVerdict(wv)) return
    }
    const incomingSha = normSha40(raw.mergeCommitSha) || raw.mergeCommitSha || null
    const incomingSha40 = normSha40(raw.mergeCommitSha)
    const repoShaKey = repo && incomingSha40 ? `${repo}::${incomingSha40}` : null

    let existingKey = deliveryMap.has(key) ? key : null
    // SHA enrichment is strictly restricted to the SAME canonical repository identity and compatible PR number.
    if (!existingKey && repoShaKey && repoShaToDeliveryKey.has(repoShaKey)) {
      const mappedKey = repoShaToDeliveryKey.get(repoShaKey)
      const mapped = deliveryMap.get(mappedKey)
      if (mapped && mapped.repo === repo && (mapped.prNumber === prNum || mapped.prNumber === null || prNum === null)) {
        existingKey = mappedKey
      }
    }
    const prev = existingKey ? deliveryMap.get(existingKey) : null
    if (!prev) {
      deliveryMap.set(key, {
        key,
        repo: repo || (key.includes('#') ? key.slice(0, key.lastIndexOf('#')) : null),
        prNumber: prNum,
        title: raw.title || null,
        mergedAt: raw.mergedAt || null,
        mergeCommitSha: incomingSha,
        mergeTreeSha: normSha40(raw.mergeTreeSha) || raw.mergeTreeSha || null,
        mergeKind: raw.mergeKind || null,
        issues: Array.isArray(raw.issues) ? [...new Set(raw.issues)] : [],
        runIds: Array.isArray(raw.runIds) ? [...new Set(raw.runIds)] : [],
        sessionIds: Array.isArray(raw.sessionIds) ? [...new Set(raw.sessionIds)] : [],
        worktree: raw.worktree || null,
        worktrees: Array.isArray(raw.worktrees) ? [...new Set(raw.worktrees)] : (raw.worktree ? [raw.worktree] : []),
        review: raw.review ? { ...raw.review } : {},
        mergeGate: raw.mergeGate ? { ...raw.mergeGate } : null,
        chain: raw.chain || null,
        owner: raw.owner || null,
        effort: raw.effort ? { ...raw.effort } : null,
        reworkChains: Array.isArray(raw.reworkChains) ? raw.reworkChains : undefined,
        taskRoleBySession: raw.taskRoleBySession ? { ...raw.taskRoleBySession } : {},
        phases: Array.isArray(raw.phases) ? raw.phases : null,
        startMs: raw.startMs ?? raw.startedAt ?? null,
        endMs: raw.endMs ?? raw.mergedAt ?? null,
        evidenceRefs: Array.isArray(raw.evidenceRefs) ? [...raw.evidenceRefs] : [],
        sources: [sourceTag]
      })
      if (repoShaKey) repoShaToDeliveryKey.set(repoShaKey, key)
      return
    }
    const preferredKey = key.includes('/') && !existingKey.includes('/') ? key : existingKey
    const preferredRepo = preferredKey.includes('#') ? preferredKey.slice(0, preferredKey.lastIndexOf('#')) : (repo || prev.repo)
    const mergedIssues = [...new Set([...(prev.issues || []), ...(Array.isArray(raw.issues) ? raw.issues : [])])]
    const mergedRunIds = [...new Set([...(prev.runIds || []), ...(Array.isArray(raw.runIds) ? raw.runIds : [])])]
    const mergedSids = [...new Set([...(prev.sessionIds || []), ...(Array.isArray(raw.sessionIds) ? raw.sessionIds : [])])]
    const mergedWts = [...new Set([...(prev.worktrees || []), ...(Array.isArray(raw.worktrees) ? raw.worktrees : (raw.worktree ? [raw.worktree] : []))])]
    const mergedSha = incomingSha40 || normSha40(prev.mergeCommitSha) || prev.mergeCommitSha
    if (preferredKey !== existingKey) deliveryMap.delete(existingKey)
    deliveryMap.set(preferredKey, {
      ...prev,
      key: preferredKey,
      repo: preferredRepo,
      prNumber: prev.prNumber ?? prNum,
      title: raw.title || prev.title,
      mergedAt: raw.mergedAt || prev.mergedAt,
      mergeCommitSha: mergedSha,
      mergeTreeSha: normSha40(raw.mergeTreeSha) || prev.mergeTreeSha,
      mergeKind: raw.mergeKind || prev.mergeKind,
      issues: mergedIssues,
      runIds: mergedRunIds,
      sessionIds: mergedSids,
      worktree: raw.worktree || prev.worktree,
      worktrees: mergedWts,
      review: { ...(prev.review || {}), ...(raw.review || {}) },
      mergeGate: raw.mergeGate ? { ...(prev.mergeGate || {}), ...raw.mergeGate } : prev.mergeGate,
      chain: raw.chain || prev.chain,
      owner: raw.owner || prev.owner,
      effort: raw.effort ? { ...(prev.effort || {}), ...raw.effort } : prev.effort,
      reworkChains: Array.isArray(raw.reworkChains) ? raw.reworkChains : prev.reworkChains,
      taskRoleBySession: { ...(prev.taskRoleBySession || {}), ...(raw.taskRoleBySession || {}) },
      phases: Array.isArray(raw.phases) ? raw.phases : prev.phases,
      startMs: raw.startMs ?? raw.startedAt ?? prev.startMs,
      endMs: raw.endMs ?? raw.mergedAt ?? prev.endMs,
      evidenceRefs: [...new Set([...(prev.evidenceRefs || []), ...(Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs : [])])],
      sources: [...new Set([...prev.sources, sourceTag])]
    })
    const prevSha40 = normSha40(prev.mergeCommitSha)
    if (preferredRepo && prevSha40) repoShaToDeliveryKey.set(`${preferredRepo}::${prevSha40}`, preferredKey)
    if (preferredRepo && incomingSha40) repoShaToDeliveryKey.set(`${preferredRepo}::${incomingSha40}`, preferredKey)
  }

  for (const gd of gitDeliveries?.deliveries || []) upsertRawDelivery(gd, 'git_first_parent')
  for (const pr of ghSummary?.prs || []) {
    if (pr.state === 'MERGED' || pr.mergedAt) {
      upsertRawDelivery({
        key: canonDeliveryKey(pr.key, pr.repo, pr.number),
        repo: pr.repo,
        prNumber: pr.number,
        title: pr.title || null,
        mergedAt: pr.mergedAt,
        mergeCommitSha: pr.mergeCommitSha || null
      }, 'gh')
    }
  }
  const bundleDuplicateDeliveryKeys = []
  const seenBundleKeys = new Set()
  const seenBundleRepoShas = new Set()
  for (const bd of Array.isArray(bundle?.deliveries) ? bundle.deliveries : []) {
    const rawKey = deliveryKeyOf(bd)
    const rawRepo = bd?.repo || (rawKey.includes('#') ? rawKey.slice(0, rawKey.lastIndexOf('#')) : null)
    const repo = rawRepo ? canonRepo(rawRepo) : null
    const key = canonDeliveryKey(rawKey, bd?.repo, bd?.prNumber ?? bd?.pr)
    const sha40 = normSha40(bd?.mergeCommitSha)
    const repoShaKey = repo && sha40 ? `${repo}::${sha40}` : null
    if (seenBundleKeys.has(key) || (repoShaKey && seenBundleRepoShas.has(repoShaKey))) {
      bundleDuplicateDeliveryKeys.push(key)
      continue
    }
    seenBundleKeys.add(key)
    if (repoShaKey) seenBundleRepoShas.add(repoShaKey)
    upsertRawDelivery(bd, 'bundle')
  }
  for (const [key, ann] of Object.entries(mergedAnnotations.deliveries)) {
    const m = key.match(/^(.+)#(\d+)$/)
    const repo = m ? m[1] : null
    const prNumber = m ? Number(m[2]) : null
    upsertRawDelivery({ key: canonDeliveryKey(key, repo, prNumber), repo, prNumber, ...ann }, 'annotation')
  }

  // Filter deliveries strictly by [winStartMs, winEndMs) on mergedAt when strictWin is enabled.
  let droppedInvalidTimestampDeliveries = 0
  const allDeliveries = []
  for (const d of deliveryMap.values()) {
    if (strictWin) {
      const mMs = parseTimestampMs(d.mergedAt)
      if (mMs === null) {
        droppedInvalidTimestampDeliveries++
        continue
      }
      if (!isInTimeWindow(mMs, winStartMs, winEndMs)) {
        continue
      }
    }
    // Resolve mergeTreeSha from local git if mergeCommitSha is known
    if (!normSha40(d.mergeTreeSha) && d.mergeCommitSha) {
      for (const root of allRepoRoots) {
        const tree = resolveGitTreeSha(root, d.mergeCommitSha)
        if (tree) {
          d.mergeTreeSha = tree
          break
        }
      }
    }
    allDeliveries.push(d)
  }

  // --- 5b. Filter shared agentKitEvents & delivery chain issues against unified [winStartMs, winEndMs) window (R8) ---
  // Pre-window events traceable to an in-window delivery remain as evidence without triggering new alerts.
  // Out-of-window unlinked events (e.g. 2024 P0 incidents), right-edge, and future events are excluded.
  // Missing-timestamp events are recorded as blind spots and NEVER trigger fake alerts.
  const inWindowDeliveryKeys = new Set(allDeliveries.map(d => d.key))
  let missingTimestampEventCount = 0
  const eventWindowById = new Map()
  const agentKitEvents = []
  for (const ev of rawAgentKitEvents) {
    const isLinkedToWindowDelivery = Boolean(ev.deliveryKey && inWindowDeliveryKeys.has(ev.deliveryKey))
    const rel = classifyEventWindowRelation(ev.tsMs, { strictWin, winStartMs, winEndMs, isLinkedToWindowDelivery })
    if (ev.eventId) {
      const prevRel = eventWindowById.get(ev.eventId)
      if (!prevRel || (prevRel.triggersAlert && !rel.triggersAlert)) {
        eventWindowById.set(ev.eventId, rel)
      }
    }
    if (rel.timestampMissing) missingTimestampEventCount++
    if (!rel.include) continue
    agentKitEvents.push({
      ...ev,
      windowRelation: rel.windowRelation,
      ...(rel.timestampMissing ? { timestampMissing: true } : {}),
      triggersAlert: rel.triggersAlert
    })
  }
  for (const d of allDeliveries) {
    if (!d.chain || !Array.isArray(d.chain.issues) || !d.chain.issues.length) continue
    const normalizedIssues = []
    for (const issue of d.chain.issues) {
      if (!issue || typeof issue !== 'object') continue
      const matchedEvRel = issue.eventId && eventWindowById.has(issue.eventId) ? eventWindowById.get(issue.eventId) : null
      const hasOwnTs = issue.ts !== undefined && issue.ts !== null || issue.timestampMs !== undefined && issue.timestampMs !== null || issue.timestamp !== undefined && issue.timestamp !== null
      let rel
      if (!hasOwnTs && matchedEvRel) {
        rel = matchedEvRel
      } else {
        const issueTsRaw = issue.ts ?? issue.timestampMs ?? issue.timestamp ?? d.mergedAt ?? null
        rel = classifyEventWindowRelation(issueTsRaw, { strictWin, winStartMs, winEndMs, isLinkedToWindowDelivery: true })
        if (matchedEvRel && !matchedEvRel.triggersAlert && rel.triggersAlert) {
          rel = matchedEvRel
        }
        if (rel.timestampMissing) missingTimestampEventCount++
      }
      if (!rel.include) continue
      normalizedIssues.push({
        ...issue,
        windowRelation: rel.windowRelation,
        ...(rel.timestampMissing ? { timestampMissing: true } : {}),
        triggersAlert: rel.triggersAlert
      })
    }
    d.chain = { ...d.chain, issues: normalizedIssues }
  }
  const mergeGateRecords = agentKitEvents.filter(e => e.kind === 'merge_gate' && e.mergeGate).map(e => ({
    ...e.mergeGate,
    repo: e.mergeGate.repo ? canonRepo(e.mergeGate.repo) : e.repo,
    deliveryKey: e.mergeGate.deliveryKey ? canonDeliveryKey(e.mergeGate.deliveryKey) : e.deliveryKey,
    eventId: e.eventId,
    verdict: e.verdict,
    bucket: e.bucket,
    cause: e.cause
  }))

  // Reconcile merge_gate history strictly by composite canonicalRepo#prNumber key
  for (const d of allDeliveries) {
    const gateHistory = mergeGateRecords
      .filter(r => r.deliveryKey && r.deliveryKey === d.key)
      .sort((a, b) => (a.tsMs ?? 0) - (b.tsMs ?? 0))
    d.mergeGateHistory = gateHistory
    if (!d.mergeGate && gateHistory.length > 0) {
      const terminal = gateHistory.filter(r => r.isTerminal)
      const chosen = terminal[terminal.length - 1] || gateHistory[gateHistory.length - 1]
      if (chosen) {
        d.mergeGate = {
          status: chosen.classification === 'pass' ? 'pass'
            : chosen.classification === 'stale_base' ? 'drift'
              : chosen.classification === 'timeout' ? 'timeout'
                : chosen.classification === 'waiting' ? 'pending'
                  : 'fail',
          passTreeSha: chosen.classification === 'pass' ? chosen.treeSha : null,
          treeSha: chosen.treeSha,
          onlyCiGreen: chosen.onlyCiGreen,
          onlyPassText: chosen.onlyPassText,
          mode: chosen.mode,
          eventId: chosen.eventId
        }
      }
    }
  }

  // Assign direct delivery effort (initial/rework) from full deduped request pool once per request
  const claimedEffortReqKeys = new Set()
  const requestsByDeliveryAndPhase = new Map()
  for (const entry of dedupedReqInfo.entries) {
    const { req, key: reqKey } = entry
    const rawDKey = req.deliveryKey || (req.repo && req.prNumber ? `${req.repo}#${req.prNumber}` : null)
    const dKey = rawDKey ? canonDeliveryKey(rawDKey) : null
    const phase = typeof req.effortPhase === 'string' ? req.effortPhase.trim().toLowerCase() : null
    if (!dKey || !phase || (phase !== 'initial' && phase !== 'rework')) continue
    if (claimedEffortReqKeys.has(reqKey)) continue
    claimedEffortReqKeys.add(reqKey)
    let bucket = requestsByDeliveryAndPhase.get(dKey)
    if (!bucket) requestsByDeliveryAndPhase.set(dKey, bucket = { initial: [], rework: [] })
    bucket[phase].push(req)
  }

  let directInitTokens = 0
  let directReworkTokens = 0
  let directInitMs = 0
  let directReworkMs = 0
  let preWindowDirectTokens = 0
  let preWindowDirectCostUsd = 0
  let preWindowDirectCostPresent = false
  let directUnattributedCount = 0

  for (const d of allDeliveries) {
    const assigned = requestsByDeliveryAndPhase.get(d.key)
    const hasRevisionSignal = v2DetectSubstantiveRevision(d)
    if (assigned && (assigned.initial.length || assigned.rework.length)) {
      const nextEffort = { ...(d.effort || {}) }
      if (!nextEffort.initial && assigned.initial.length) nextEffort.initial = { requests: assigned.initial }
      if (!nextEffort.rework && assigned.rework.length) {
        nextEffort.rework = { requests: assigned.rework }
        nextEffort.hasRework = true
      } else if (nextEffort.hasRework === undefined && assigned.rework.length === 0 && !hasRevisionSignal) {
        const fv = Array.isArray(d.review?.firstTaskVerdicts) && d.review.firstTaskVerdicts.length
          ? d.review.firstTaskVerdicts
          : (d.review?.firstVerdict ? [d.review.firstVerdict] : [])
        if (fv.length && fv.every(v => ['APPROVE', 'APPROVE_WITH_NOTES'].includes(String(v).toUpperCase()))) {
          nextEffort.hasRework = false
        }
      }
      d.effort = nextEffort
    }
    // Default M09 lastRoundKind='no_rework' only after request assignment and only when confirmed free of rework & substantive post-review delta
    const hasAssignedRework = Boolean(assigned && assigned.rework.length > 0)
    if (!d.review.lastReviewReceipt && !d.review.lastRoundKind && !d.review.postReviewDelta && !hasRevisionSignal && !hasAssignedRework) {
      const firstVerdicts = Array.isArray(d.review.firstTaskVerdicts) && d.review.firstTaskVerdicts.length
        ? d.review.firstTaskVerdicts
        : (d.review.firstVerdict ? [d.review.firstVerdict] : [])
      if (firstVerdicts.length > 0 && firstVerdicts.every(v => ['APPROVE', 'APPROVE_WITH_NOTES'].includes(String(v).toUpperCase()))) {
        d.review.lastRoundKind = 'no_rework'
      }
    }
    const initReqs = Array.isArray(d.effort?.initial?.requests) ? d.effort.initial.requests : []
    const rwReqs = Array.isArray(d.effort?.rework?.requests) ? d.effort.rework.requests : []
    for (const r of [...initReqs, ...rwReqs]) {
      const t = parseTimestampMs(r.timestampMs ?? r.timestamp ?? r.ts)
      if (winStartMs !== null && t !== null && t < winStartMs) {
        preWindowDirectTokens += requestAddedTokens(r)
        const c = finiteNum(r.estimatedCostUsd)
        if (c !== null) {
          preWindowDirectCostUsd += c
          preWindowDirectCostPresent = true
        }
      }
      if (r.sessionId && !d.sessionIds.includes(r.sessionId)) d.sessionIds.push(r.sessionId)
    }
    // Also resolve linked runIds/worktrees from delivery sessions & deterministic agent-kit events
    for (const ev of agentKitEvents) {
      if (ev.deliveryKey !== d.key) continue
      if (ev.runId && !d.runIds.includes(ev.runId)) d.runIds.push(ev.runId)
      if (ev.sessionId && !d.sessionIds.includes(ev.sessionId)) d.sessionIds.push(ev.sessionId)
    }
    for (const sid of d.sessionIds) {
      const runId = boundRunBySessionId.get(sid)
      if (runId && !d.runIds.includes(runId)) d.runIds.push(runId)
      const sItem = sessById.get(sid)
      const sWt = sItem?.cwd ? canonicalizeWorktreePath(sItem.cwd) : null
      if (sWt && !d.worktrees.some(w => canonicalizeWorktreePath(w) === sWt)) d.worktrees.push(sWt)
    }
  }

  // --- 6. Build short labels (adaptive disambiguation for 17+ prefix collisions!) ---
  const allShortIdCandidates = [
    ...allSessionIds,
    ...allUnits.filter(u => u.kind === 'run').map(u => u.id),
    ...[...runsIndex.keys()]
  ]
  const shortLabels = buildShortLabels(allShortIdCandidates, { minLen: 8 })

  // --- 7. Build Scope Catalog for --list-scope and Stage 3 HTML ---
  const flowCatalogMap = new Map()
  for (const r of activeRunRetros) {
    const rid = r.subject.id
    const meta = runsIndex.get(rid) || null
    const unit = allUnits.find(u => u.id === rid)
    flowCatalogMap.set(rid, {
      id: rid,
      shortLabel: shortLabels[rid] || rid.slice(0, 8),
      name: r.subject?.label || meta?.objective || rid,
      repo: canonRepo(meta?.repo || r.subject?.repo || target?.project || null),
      kind: 'flow',
      linkedIssues: [],
      linkedPrs: [],
      sessionIds: new Set(unit?.sessionIds || collectRunSessionIds(r, orcaOwnedByRunId.get(rid) || null, meta)),
      hasMajorRisk: Boolean(unit?.anomalies?.some(a => a.severity === 'P0'))
    })
  }
  // In lightweight --list-scope mode (no deep runRetros), seed flowCatalogMap from runsIndex
  for (const [rid, meta] of runsIndex.entries()) {
    if (flowCatalogMap.has(rid)) continue
    if (String(rid).startsWith('session:')) {
      const rootSid = String(rid).slice('session:'.length)
      if (subsumedSessionIds.has(rootSid) || orcaOwnersBySessionId.has(rootSid)) continue
    }
    const seededSids = new Set(Array.isArray(meta?.sessionIds) ? meta.sessionIds : [])
    const explicitLinkedPrs = []
    if (meta?.prNumber && (meta.repo || target?.project)) {
      explicitLinkedPrs.push(canonDeliveryKey(null, meta.repo || target?.project, meta.prNumber))
    }
    for (const lp of Array.isArray(meta?.linkedPrs) ? meta.linkedPrs : []) {
      const ck = canonDeliveryKey(lp)
      if (ck && !explicitLinkedPrs.includes(ck)) explicitLinkedPrs.push(ck)
    }
    flowCatalogMap.set(rid, {
      id: rid,
      shortLabel: shortLabels[rid] || rid.slice(0, 8),
      name: meta?.objective || meta?.label || rid,
      repo: canonRepo(meta?.repo || target?.project || null),
      kind: 'flow',
      linkedIssues: [],
      linkedPrs: explicitLinkedPrs,
      sessionIds: seededSids,
      hasMajorRisk: false
    })
  }
  const worktreeCatalogMap = new Map()
  const ensureWorktreeItem = (repo, wtPath) => {
    if (!wtPath) return null
    const canonWt = canonicalizeWorktreePath(wtPath)
    const resolvedRepo = resolveWorktreeRepo(canonWt, repo) || 'unknown'
    const key = `${resolvedRepo}::${canonWt}`
    let item = worktreeCatalogMap.get(key)
    if (!item) {
      item = {
        id: key,
        shortLabel: `${resolvedRepo}::${basename(canonWt)}`,
        name: basename(canonWt),
        repo: resolvedRepo === 'unknown' ? null : resolvedRepo,
        worktreePath: canonWt,
        kind: 'worktree',
        linkedIssues: new Set(),
        linkedPrs: new Set(),
        sessionIds: new Set(),
        hasMajorRisk: false
      }
      worktreeCatalogMap.set(key, item)
    }
    return item
  }
  for (const d of allDeliveries) {
    for (const rid of d.runIds) {
      const fc = flowCatalogMap.get(rid)
      if (fc) {
        if (!fc.linkedPrs.includes(d.key)) fc.linkedPrs.push(d.key)
        for (const iss of d.issues || []) if (!fc.linkedIssues.includes(iss)) fc.linkedIssues.push(iss)
      }
    }
    for (const wt of d.worktrees) {
      const wi = ensureWorktreeItem(d.repo, wt)
      if (wi) {
        wi.linkedPrs.add(d.key)
        for (const iss of d.issues || []) wi.linkedIssues.add(iss)
        for (const sid of d.sessionIds) wi.sessionIds.add(sid)
      }
    }
  }
  for (const sid of allSessionIds) {
    const sItem = sessById.get(sid)
    const attr = attributionBySessionId.get(sid)
    const repo = resolveSessionRepo(sid)
    if (sItem?.cwd) {
      const wi = ensureWorktreeItem(repo, sItem.cwd)
      if (wi) wi.sessionIds.add(sid)
    }
    if (attr?.attributionStatus === 'bound') {
      for (const rid of attr.assignedRunIds) {
        flowCatalogMap.get(rid)?.sessionIds.add(sid)
      }
    }
  }
  for (const u of allUnits) {
    const uRepo = u.kind === 'session'
      ? resolveSessionRepo(u.sessionId)
      : canonRepo(runsIndex.get(u.id)?.repo || (u.sessionIds?.length ? resolveSessionRepo(u.sessionIds[0]) : null) || target?.project || null)
    for (const wt of u.workspacePaths || []) {
      const wi = ensureWorktreeItem(uRepo, wt)
      if (wi) {
        for (const sid of u.sessionIds || []) wi.sessionIds.add(sid)
      }
    }
  }
  const sessionlessReqByWtKey = new Map()
  const sessionlessReqByWtPath = new Map()
  for (const req of allUniqueRequests) {
    if (req.sessionId) continue
    const rawWt = req.worktree || req.cwd
    if (!rawWt) continue
    const canonWt = canonicalizeWorktreePath(rawWt)
    const wtRepo = resolveWorktreeRepo(canonWt, req.repo) ||
      (target?.project && target.project !== 'all' ? canonRepo(target.project) : null)
    const wi = ensureWorktreeItem(wtRepo, canonWt)
    const inWin = (winStartMs === null && winEndMs === null) ? true : isInTimeWindow(req.timestampMs, winStartMs, winEndMs)
    if (inWin && wi) {
      let arr = sessionlessReqByWtKey.get(wi.id)
      if (!arr) sessionlessReqByWtKey.set(wi.id, arr = [])
      arr.push(req)
      if (!wi.repo) {
        let pArr = sessionlessReqByWtPath.get(canonWt)
        if (!pArr) sessionlessReqByWtPath.set(canonWt, pArr = [])
        pArr.push(req)
      }
    }
  }

  const reqsBySessionId = new Map()
  for (const req of windowAllRequests) {
    if (!req.sessionId) continue
    let arr = reqsBySessionId.get(req.sessionId)
    if (!arr) reqsBySessionId.set(req.sessionId, arr = [])
    arr.push(req)
  }

  const summarizeSessionSet = sids => {
    const reqs = []
    for (const sid of sids) for (const r of reqsBySessionId.get(sid) || []) reqs.push(r)
    const tok = summarizeRequestList(reqs, { sessRoleById })
    const ph = hasRequestLevel ? computeProxyHours(allUniqueRequests.filter(r => sids.has(r.sessionId)), { startMs: winStartMs, endMs: winEndMs, gapMs: effectiveGap }) : null
    return {
      sessionCount: sids.size,
      requestCount: tok.requestCount,
      addedTokens: tok.addedTokens,
      cacheReadTokens: tok.cacheReadTokens,
      estimatedCostUsd: tok.estimatedCostUsd,
      costStatus: tok.costStatus,
      costCoveragePct: tok.costCoveragePct,
      proxyMs: ph ? ph.totalMs : null
    }
  }

  const scopeFlows = [...flowCatalogMap.values()].map(fc => {
    const sum = summarizeSessionSet(fc.sessionIds)
    return {
      id: fc.id,
      shortLabel: fc.shortLabel,
      name: fc.name,
      repo: fc.repo,
      kind: 'flow',
      linkedIssues: fc.linkedIssues,
      linkedPrs: fc.linkedPrs,
      sessionIds: [...fc.sessionIds].sort(),
      ...sum,
      hasMajorRisk: fc.hasMajorRisk
    }
  })
  const scopeWorktrees = [...worktreeCatalogMap.values()].map(wi => {
    const reqs = []
    for (const sid of wi.sessionIds) for (const r of reqsBySessionId.get(sid) || []) reqs.push(r)
    for (const r of sessionlessReqByWtKey.get(wi.id) || []) reqs.push(r)
    if (!wi.repo) for (const r of sessionlessReqByWtPath.get(wi.worktreePath) || []) if (!reqs.includes(r)) reqs.push(r)
    const tok = summarizeRequestList(reqs, { sessRoleById })
    const ph = hasRequestLevel ? computeProxyHours(allUniqueRequests.filter(r => (r.sessionId && wi.sessionIds.has(r.sessionId)) || (!r.sessionId && (r.worktree || r.cwd) && canonicalizeWorktreePath(r.worktree || r.cwd) === wi.worktreePath && (!r.repo || !wi.repo || canonRepo(r.repo) === wi.repo))), { startMs: winStartMs, endMs: winEndMs, gapMs: effectiveGap }) : null
    const sum = {
      sessionCount: wi.sessionIds.size,
      requestCount: tok.requestCount,
      addedTokens: tok.addedTokens,
      cacheReadTokens: tok.cacheReadTokens,
      estimatedCostUsd: tok.estimatedCostUsd,
      costStatus: tok.costStatus,
      costCoveragePct: tok.costCoveragePct,
      proxyMs: ph ? ph.totalMs : null
    }
    return {
      id: wi.id,
      shortLabel: wi.shortLabel,
      name: wi.name,
      repo: wi.repo,
      worktreePath: wi.worktreePath,
      kind: 'worktree',
      linkedIssues: [...wi.linkedIssues].sort((a, b) => a - b),
      linkedPrs: [...wi.linkedPrs].sort(),
      sessionIds: [...wi.sessionIds].sort(),
      ...sum,
      hasMajorRisk: wi.hasMajorRisk
    }
  })
  const windowSessIdSet = new Set(sessItems.map(x => x.sessionId).filter(Boolean))
  const scopeSessions = [...allSessionIds].sort().map(sid => {
    const sItem = sessById.get(sid)
    const attr = attributionBySessionId.get(sid)
    const windowRequestCount = (reqsBySessionId.get(sid) || []).length
    const windowActive = hasRequestLevel ? windowRequestCount > 0 : windowSessIdSet.has(sid)
    const sum = summarizeSessionSet(new Set([sid]))
    const linkedPrs = allDeliveries.filter(d => d.sessionIds.includes(sid)).map(d => d.key)
    const linkedIssues = [...new Set(allDeliveries.filter(d => d.sessionIds.includes(sid)).flatMap(d => d.issues || []))].sort((a, b) => a - b)
    return {
      id: sid,
      shortLabel: shortLabels[sid] || sid.slice(0, 8),
      name: sItem?.title || sid,
      repo: resolveSessionRepo(sid),
      kind: 'session',
      attributionStatus: attr?.attributionStatus || 'unbound',
      assignedRunIds: attr?.assignedRunIds || [],
      linkedIssues,
      linkedPrs,
      windowActive,
      windowRequestCount,
      ...sum,
      hasMajorRisk: agentKitEvents.some(e => e.sessionId === sid && e.isMajorRisk)
    }
  })
  const scopePrs = allDeliveries.map(d => {
    const sum = summarizeSessionSet(new Set(d.sessionIds))
    return {
      id: d.key,
      shortLabel: d.key,
      name: d.title || d.key,
      repo: d.repo,
      prNumber: d.prNumber,
      kind: 'pr',
      linkedIssues: d.issues || [],
      linkedPrs: [d.key],
      sessionIds: [...d.sessionIds].sort(),
      ...sum,
      hasMajorRisk: agentKitEvents.some(e => e.deliveryKey === d.key && e.isMajorRisk)
    }
  })

  // --- 8. Apply selection filtering (--scope-kind + --select) ---
  const isEmptyExplicitSelection = explicitSelection && effectiveSelectedIds.length === 0
  let selectedSet = null
  if (explicitSelection) {
    if (effectiveScopeKind === 'pr') {
      const resolvedIds = []
      for (const sel of effectiveSelectedIds) {
        if (sel.includes('#')) {
          resolvedIds.push(canonDeliveryKey(sel))
          continue
        }
        const matches = allDeliveries.filter(d => String(d.prNumber) === sel).map(d => d.key)
        if (matches.length > 1) {
          throw new Error(`PR 选择项 "#${sel}" 跨仓库重名，请使用完整主键: ${matches.join(', ')}`)
        }
        resolvedIds.push(matches[0] || sel)
      }
      selectedSet = new Set(resolvedIds)
    } else if (effectiveScopeKind === 'worktree') {
      const resolvedIds = []
      for (const sel of effectiveSelectedIds) {
        if (sel.includes('::')) {
          const cut = sel.indexOf('::')
          const selRepo = sel.slice(0, cut)
          const selWt = sel.slice(cut + 2)
          resolvedIds.push(`${canonRepo(selRepo) || selRepo}::${canonicalizeWorktreePath(selWt)}`)
          continue
        }
        const canonSel = canonicalizeWorktreePath(sel)
        const matches = scopeWorktrees.filter(w =>
          canonicalizeWorktreePath(w.worktreePath) === canonSel ||
          resolve(w.worktreePath) === resolve(sel) ||
          w.worktreePath === sel ||
          basename(w.worktreePath) === sel
        ).map(w => w.id)
        if (matches.length > 1) {
          throw new Error(`Worktree 选择项 "${sel}" 存在重名，请使用完整主键: ${matches.join(', ')}`)
        }
        resolvedIds.push(matches[0] || sel)
      }
      selectedSet = new Set(resolvedIds)
    } else {
      selectedSet = new Set(effectiveSelectedIds)
    }
  } else if (targetRunId) {
    selectedSet = new Set([targetRunId])
  } else if (worktreeScopeActive && effectiveScopeKind === 'worktree') {
    const matched = scopeWorktrees.filter(w => canonicalizeWorktreePath(w.worktreePath) === targetWorktree)
    const wtRepo = worktreeCatalogWs
      ? (() => {
        const proj = catalogProjects.find(p => p.id === worktreeCatalogWs.projectId)
        return proj ? canonRepo(proj.repo || proj.name || proj.id) : null
      })()
      : (target?.projectId
        ? (() => {
          const proj = catalogProjects.find(p => p.id === target.projectId)
          return proj ? canonRepo(proj.repo || proj.name || proj.id) : null
        })()
        : (target?.project && target.project !== 'all' ? canonRepo(target.project) : null))
    if (matched.length === 1) {
      selectedSet = new Set([matched[0].id])
    } else if (matched.length > 1) {
      const byRepo = wtRepo ? matched.filter(w => w.repo === wtRepo) : []
      const slashRepos = matched.filter(w => typeof w.repo === 'string' && w.repo.includes('/'))
      const chosen = byRepo.length ? byRepo : (slashRepos.length === 1 ? slashRepos : matched)
      selectedSet = new Set(chosen.map(w => w.id))
    } else {
      selectedSet = new Set([`${wtRepo || 'unknown'}::${targetWorktree}`])
    }
  }

  const canonicalSelectedIds = selectedSet !== null ? [...selectedSet].sort() : null

  let scopedSessionIds = new Set(allSessionIds)
  let scopedDeliveries = allDeliveries
  let scopedUnits = allUnits
  let matchedWorktrees = []
  let excludedFromSelection = { unboundSessions: 0, conflictSessions: 0 }

  const matchesWorktreeSelection = ({ repo = null, worktree = null, worktreeKey = null } = {}, targetSet = selectedSet, wts = matchedWorktrees) => {
    if (!targetSet || effectiveScopeKind !== 'worktree') return false
    const canonWt = worktree ? canonicalizeWorktreePath(worktree) : null
    let cRepo = repo ? canonRepo(repo) : null
    let effKey = null
    if (worktreeKey) {
      const pk = parseWorktreeKey(worktreeKey)
      if (pk && pk.repo && pk.repo !== 'unknown' && !cRepo) cRepo = pk.repo
      effKey = pk && pk.path ? `${pk.repo}::${pk.path}` : worktreeKey
    } else if (canonWt) {
      effKey = resolveCanonicalWorktreeKey(canonWt, cRepo)
    }
    if (effKey && targetSet.has(effKey)) return true
    if (effKey && wts.some(w => w.id === effKey)) return true
    if (!canonWt) return false
    const matchesTarget = (tRepo, tPath) => {
      if (!tPath || canonicalizeWorktreePath(tPath) !== canonWt) return false
      const ct = tRepo ? canonRepo(tRepo) : null
      if (!cRepo || !ct || ct === 'unknown') return true
      return ct === cRepo
    }
    if (wts.some(w => matchesTarget(w.repo, w.worktreePath))) return true
    for (const selId of targetSet) {
      const pk = parseWorktreeKey(selId)
      if (pk && matchesTarget(pk.repo, pk.path)) return true
    }
    return false
  }

  if (selectedSet !== null && !(worktreeScopeActive && !explicitSelection && !hasCompetingWorktreeScope)) {
    if (isEmptyExplicitSelection) {
      scopedSessionIds = new Set()
      scopedDeliveries = []
      scopedUnits = []
    } else if (effectiveScopeKind === 'flow') {
      // Single/multi Flow selection: include ONLY sessions deterministically bound to selected Flow(s) (P03/P15)!
      scopedSessionIds = new Set()
      for (const sid of allSessionIds) {
        const attr = attributionBySessionId.get(sid)
        if (attr?.attributionStatus === 'bound' && attr.assignedRunIds.some(rid => selectedSet.has(rid))) {
          scopedSessionIds.add(sid)
        } else if (attr?.attributionStatus === 'unbound') {
          excludedFromSelection.unboundSessions++
        } else if (attr?.attributionStatus === 'conflict') {
          excludedFromSelection.conflictSessions++
        }
      }
      scopedDeliveries = allDeliveries.filter(d => d.runIds.some(rid => selectedSet.has(rid)))
      scopedUnits = allUnits.filter(u => selectedSet.has(u.id))
    } else if (effectiveScopeKind === 'session') {
      scopedSessionIds = new Set([...selectedSet].filter(sid => allSessionIds.has(sid)))
      scopedDeliveries = allDeliveries.filter(d => d.sessionIds.some(sid => scopedSessionIds.has(sid)))
      scopedUnits = allUnits.filter(u => u.sessionIds?.some(sid => scopedSessionIds.has(sid)))
    } else if (effectiveScopeKind === 'worktree') {
      matchedWorktrees = scopeWorktrees.filter(w => selectedSet.has(w.id))
      scopedSessionIds = new Set(matchedWorktrees.flatMap(w => w.sessionIds))
      scopedDeliveries = allDeliveries.filter(d => {
        const dWts = Array.isArray(d.worktrees) && d.worktrees.length ? d.worktrees : (d.worktree ? [d.worktree] : [])
        return dWts.some(wt => matchesWorktreeSelection({ repo: d.repo, worktree: wt }))
      })
      scopedUnits = allUnits.filter(u =>
        u.workspacePaths?.some(wt => matchesWorktreeSelection({ worktree: wt })) ||
        u.sessionIds?.some(sid => scopedSessionIds.has(sid))
      )
    } else if (effectiveScopeKind === 'pr') {
      scopedDeliveries = allDeliveries.filter(d => selectedSet.has(d.key))
      scopedSessionIds = new Set(scopedDeliveries.flatMap(d => d.sessionIds))
      const runIds = new Set(scopedDeliveries.flatMap(d => d.runIds))
      scopedUnits = allUnits.filter(u => runIds.has(u.id) || u.sessionIds?.some(sid => scopedSessionIds.has(sid)))
    }
  }
  const scopedRunIds = new Set(
    selectedSet === null
      ? allUnits.filter(u => u.kind === 'run').map(u => u.id)
      : scopedUnits.filter(u => u.kind === 'run').map(u => u.id)
  )
  if (effectiveScopeKind === 'flow' && selectedSet !== null) {
    for (const rid of selectedSet) scopedRunIds.add(rid)
  }

  // Attribution summary over all sessions in the snapshot
  const attributionSummary = {
    totalSessions: allSessionIds.size,
    boundSessions: [...attributionBySessionId.values()].filter(a => a.attributionStatus === 'bound').length,
    unboundSessions: [...attributionBySessionId.values()].filter(a => a.attributionStatus === 'unbound').length,
    conflictSessions: [...attributionBySessionId.values()].filter(a => a.attributionStatus === 'conflict').length,
    excludedFromSelection
  }

  // Filter requests strictly to selected scope (session/flow/worktree/pr)
  const scopedAllRequests = hasRequestLevel
    ? (selectedSet === null
      ? allUniqueRequests
      : allUniqueRequests.filter(r =>
        (r.sessionId && scopedSessionIds.has(r.sessionId)) ||
        (effectiveScopeKind === 'flow' && r.runId && scopedRunIds.has(r.runId)) ||
        (effectiveScopeKind === 'worktree' && (
          (r.runId && scopedRunIds.has(r.runId)) ||
          matchesWorktreeSelection({ repo: r.repo, worktree: r.worktree || r.cwd })
        ))
      ))
    : []
  const scopedWindowRequests = hasRequestLevel
    ? scopedAllRequests.filter(r => (winStartMs === null && winEndMs === null) ? true : isInTimeWindow(r.timestampMs, winStartMs, winEndMs))
    : []

  // Preview & Total summaries (deduplicated union!)
  const makeScopePreview = (sids, reqsWindow, reqsAll, delivs) => {
    const tok = summarizeRequestList(reqsWindow, { sessRoleById })
    const ph = hasRequestLevel ? computeProxyHours(reqsAll, { startMs: winStartMs, endMs: winEndMs, gapMs: effectiveGap }) : null
    return {
      sessionCount: sids.size,
      requestCount: tok.requestCount,
      deliveryCount: delivs.length,
      addedTokens: tok.addedTokens,
      cacheReadTokens: tok.cacheReadTokens,
      proxyMs: ph ? ph.totalMs : null,
      estimatedCostUsd: tok.estimatedCostUsd,
      costStatus: tok.costStatus,
      costCoveragePct: tok.costCoveragePct,
      unknownCostRequests: tok.unknownCostRequests,
      unknownPriceModels: tok.unknownPriceModels
    }
  }
  const totalSummary = makeScopePreview(allSessionIds, windowAllRequests, allUniqueRequests, allDeliveries)
  const previewSummary = makeScopePreview(scopedSessionIds, scopedWindowRequests, scopedAllRequests, scopedDeliveries)

  // --- 9. Filter shared events & build UNCAPPED majorEvents (A08, P11, P15) ---
  const scopedAgentKitEvents = selectedSet === null
    ? agentKitEvents
    : agentKitEvents.filter(e =>
      (e.sessionId && scopedSessionIds.has(e.sessionId)) ||
      (e.runId && (scopedRunIds.has(e.runId) || selectedSet.has(e.runId))) ||
      (e.deliveryKey && scopedDeliveries.some(d => d.key === e.deliveryKey)) ||
      matchesWorktreeSelection({ repo: e.repo, worktree: e.worktree, worktreeKey: e.worktreeKey })
    )
  const scopedEventIds = new Set(scopedAgentKitEvents.map(e => e.eventId))
  const scopedMergeGateRecords = mergeGateRecords.filter(r =>
    selectedSet === null ||
    (r.eventId && scopedEventIds.has(r.eventId)) ||
    (r.deliveryKey && scopedDeliveries.some(d => d.key === r.deliveryKey)) ||
    (r.sessionKey && scopedSessionIds.has(sessionKeyToId.get(r.sessionKey)))
  )

  const collectMajorEventsForScope = (evList, delivList, unitList, filterSet) => {
    const map = new Map()
    const add = item => {
      if (!item) return
      const key = item.eventId || `maj_${sha256(`${item.kind}|${item.deliveryKey || ''}|${item.runId || ''}|${item.detail || ''}`).slice(0, 16)}`
      const wt = item.worktree ? canonicalizeWorktreePath(item.worktree) : null
      const repo = item.repo ? canonRepo(item.repo) : null
      const wtKey = item.worktreeKey || (wt ? resolveCanonicalWorktreeKey(wt, repo) : null)
      const normalized = {
        eventId: key,
        ...item,
        ...(repo ? { repo } : {}),
        ...(wt ? { worktree: wt } : {}),
        ...(wtKey ? { worktreeKey: wtKey } : {}),
        ...(item.deliveryKey ? { deliveryKey: canonDeliveryKey(item.deliveryKey) } : {})
      }
      const prev = map.get(key)
      if (!prev) {
        map.set(key, normalized)
      } else {
        const downgrade = prev.triggersAlert === true && normalized.triggersAlert === false
        // Never allow a duplicate record to promote a non-alerting/pre-window/undated event to alerting;
        // if the duplicate proves non-alerting time attribution, downgrade cleanly.
        map.set(key, {
          ...prev,
          ...(prev.repo || normalized.repo ? { repo: prev.repo || normalized.repo } : {}),
          ...(prev.worktree || normalized.worktree ? { worktree: prev.worktree || normalized.worktree } : {}),
          ...(prev.worktreeKey || normalized.worktreeKey ? { worktreeKey: prev.worktreeKey || normalized.worktreeKey } : {}),
          ...(downgrade ? {
            triggersAlert: false,
            windowRelation: normalized.windowRelation || prev.windowRelation,
            ...(normalized.timestampMissing ? { timestampMissing: true } : {})
          } : {})
        })
      }
    }
    for (const e of evList) {
      if (e.isMajorRisk) {
        add({
          eventId: e.eventId,
          ts: e.ts,
          severity: e.severity === 'P0' ? 'P0' : 'P1',
          kind: e.kind,
          source: 'event',
          repo: e.repo || null,
          deliveryKey: e.deliveryKey,
          runId: e.runId,
          sessionId: e.sessionId,
          worktree: e.worktree || null,
          worktreeKey: e.worktreeKey || null,
          detail: e.detail || e.outcome || e.kind,
          verdict: e.verdict,
          bucket: e.bucket,
          refs: e.refs,
          windowRelation: e.windowRelation || 'in_window',
          ...(e.timestampMissing ? { timestampMissing: true } : {}),
          triggersAlert: e.triggersAlert !== false
        })
      }
    }
    for (const d of delivList) {
      const dWt = d.worktree || d.worktrees?.[0] || null
      for (const issue of d.chain?.issues || []) {
        const k = String(issue?.kind || '').toLowerCase()
        if (MAJOR_RISK_KINDS.has(k) || issue?.severity === 'P0' || issue?.major === true) {
          const issueTsRaw = issue.ts ?? issue.timestampMs ?? issue.timestamp ?? d.mergedAt ?? null
          const rel = classifyEventWindowRelation(issueTsRaw, { strictWin, winStartMs, winEndMs, isLinkedToWindowDelivery: true })
          if (!rel.include) continue
          const triggersAlert = issue.triggersAlert === false ? false : rel.triggersAlert
          const windowRelation = issue.windowRelation || rel.windowRelation
          add({
            eventId: issue.eventId || `chain_${sha256(`${d.key}|${k}|${issue.detail || ''}`).slice(0, 16)}`,
            ts: issue.ts || d.mergedAt || null,
            severity: issue.severity || (k === 'wrong_env' ? 'P0' : 'P1'),
            kind: k || 'chain_risk',
            source: 'delivery_chain',
            repo: d.repo || null,
            deliveryKey: d.key,
            runId: issue.runId || d.runIds[0] || null,
            sessionId: issue.sessionId || null,
            worktree: issue.worktree || dWt,
            detail: issue.detail || issue.summary || k,
            refs: Array.isArray(issue.refs) ? issue.refs : (d.evidenceRefs || []),
            windowRelation,
            ...(rel.timestampMissing || issue.timestampMissing ? { timestampMissing: true } : {}),
            triggersAlert
          })
        }
      }
    }
    for (const me of [...(Array.isArray(bundle?.majorEvents) ? bundle.majorEvents : []), ...(mergedAnnotations.majorEvents || [])]) {
      if (!me || typeof me !== 'object') continue
      const meKey = me.deliveryKey ? canonDeliveryKey(me.deliveryKey) : null
      const meRepo = me.repo ? canonRepo(me.repo) : null
      const meWt = me.worktree ? canonicalizeWorktreePath(me.worktree) : null
      const meWtKey = meWt ? resolveCanonicalWorktreeKey(meWt, meRepo) : null
      if (projectScopeActive) {
        const direct = classifyProjectSignal({ projectId: me.projectId, repo: meRepo, deliveryKey: meKey, worktree: me.worktree })
        let pv = direct
        if (pv === 'unknown' && me.runId && rawRunVerdictById.has(me.runId)) pv = rawRunVerdictById.get(me.runId)
        if (pv === 'unknown' && me.sessionId && rawSessionVerdictsById.has(me.sessionId)) pv = mergeVerdictSet(rawSessionVerdictsById.get(me.sessionId))
        if (!acceptProjectVerdict(pv)) continue
      }
      if (worktreeScopeActive) {
        let wv = classifyWorktreePaths({ worktree: me.worktree })
        if (wv === 'unknown' && meKey && rawWtDeliveryVerdictByKey.has(meKey)) wv = rawWtDeliveryVerdictByKey.get(meKey)
        if (wv === 'unknown' && me.runId && rawWtRunVerdictById.has(me.runId)) wv = rawWtRunVerdictById.get(me.runId)
        if (wv === 'unknown' && me.sessionId && rawWtSessionVerdictsById.has(me.sessionId)) wv = mergeVerdictSet(rawWtSessionVerdictsById.get(me.sessionId))
        if (!acceptWorktreeVerdict(wv)) continue
      }
      if (filterSet !== null) {
        const matches = (meKey && delivList.some(d => d.key === meKey)) ||
          (me.runId && (scopedRunIds.has(me.runId) || filterSet.has(me.runId))) ||
          (me.sessionId && scopedSessionIds.has(me.sessionId)) ||
          matchesWorktreeSelection({ repo: meRepo, worktree: meWt, worktreeKey: meWtKey }, filterSet)
        if (!matches) continue
      }
      const linkedToWindow = Boolean(meKey && inWindowDeliveryKeys.has(meKey))
      const rel = classifyEventWindowRelation(me.ts ?? me.timestampMs ?? me.timestamp, { strictWin, winStartMs, winEndMs, isLinkedToWindowDelivery: linkedToWindow })
      if (rel.timestampMissing) missingTimestampEventCount++
      if (!rel.include) continue
      add({
        eventId: me.eventId,
        ts: me.ts || null,
        severity: me.severity || 'P0',
        kind: me.kind || 'major_event',
        source: 'major_event',
        repo: meRepo || null,
        deliveryKey: meKey || null,
        runId: me.runId || null,
        sessionId: me.sessionId || null,
        worktree: meWt || null,
        worktreeKey: meWtKey || null,
        detail: me.detail || me.summary || me.kind || 'major event',
        refs: Array.isArray(me.refs) ? me.refs : [],
        windowRelation: rel.windowRelation,
        ...(rel.timestampMissing ? { timestampMissing: true } : {}),
        triggersAlert: rel.triggersAlert
      })
    }
    for (const u of unitList) {
      const uRepo = u.kind === 'session'
        ? resolveSessionRepo(u.sessionId)
        : canonRepo(runsIndex.get(u.id)?.repo || (u.sessionIds?.length ? resolveSessionRepo(u.sessionIds[0]) : null) || null)
      const uWt = u.workspacePaths?.[0] || null
      for (const a of u.anomalies || []) {
        if (a.severity === 'P0') {
          const uTsRaw = a.ts ?? u.endedAt ?? u.startedAt ?? null
          const rel = classifyEventWindowRelation(uTsRaw, { strictWin, winStartMs, winEndMs, isLinkedToWindowDelivery: true })
          if (!rel.include) continue
          add({
            eventId: `unit_${sha256(`${u.id}|${a.code}`).slice(0, 16)}`,
            ts: uTsRaw !== null ? (parseTimestampMs(uTsRaw) !== null ? new Date(parseTimestampMs(uTsRaw)).toISOString() : uTsRaw) : null,
            severity: 'P0',
            kind: a.code,
            source: 'diagnostic_unit',
            repo: uRepo || null,
            deliveryKey: null,
            runId: u.kind === 'run' ? u.id : null,
            sessionId: u.kind === 'session' ? u.sessionId : null,
            worktree: uWt,
            detail: a.detail,
            refs: a.evidence || [],
            windowRelation: rel.windowRelation,
            ...(rel.timestampMissing ? { timestampMissing: true } : {}),
            triggersAlert: rel.triggersAlert
          })
        }
      }
    }
    // UNCAPPED: never slice majorEvents to Top-3!
    return [...map.values()]
  }
  const majorEvents = collectMajorEventsForScope(scopedAgentKitEvents, scopedDeliveries, scopedUnits, selectedSet)
  const allMajorEvents = includeFactSet
    ? collectMajorEventsForScope(agentKitEvents, allDeliveries, allUnits, null)
    : []

  // --- 10. Single authoritative v2 scoring via scoreDeliveries (NEVER override scores!) ---
  const p0EventsForScorer = majorEvents
    .filter(m => m.severity === 'P0' && m.triggersAlert !== false)
    .map(m => ({ kind: m.kind, severity: 'P0', deliveryKey: m.deliveryKey, detail: m.detail }))
  const guardDeniedEventsForScorer = scopedAgentKitEvents
    .filter(e => e.kind === 'guard_denied')
    .map(e => ({ kind: 'guard_denied', deliveryKey: e.deliveryKey, detail: e.detail }))

  const isSessionScope = effectiveScopeKind === 'session' && selectedSet !== null
  const scoreRes = scoreDeliveries(
    {
      deliveries: isSessionScope ? [] : scopedDeliveries,
      requests: hasRequestLevel ? scopedAllRequests : undefined,
      events: [...p0EventsForScorer, ...guardDeniedEventsForScorer],
      guardDeniedCount: guardDeniedEventsForScorer.length
    },
    {
      gapMs: effectiveGap,
      windowStartMs: winStartMs,
      windowEndMs: winEndMs,
      alertPolicy: alertPolicy || undefined
    }
  )

  // Session scope: do NOT inherit parent PR's score; still keep P0 alerts & linked delivery background (P15)!
  const finalStatus = isSessionScope ? 'session_scope_only' : scoreRes.status
  const finalDisplayLabel = isSessionScope ? '会话范围（不继承 PR 评分）' : scoreRes.displayLabel
  const finalScore = isSessionScope ? null : scoreRes.score
  const finalScoreLow = isSessionScope ? null : scoreRes.scoreLow
  const finalScoreHigh = isSessionScope ? null : scoreRes.scoreHigh
  const finalIsRange = isSessionScope ? false : scoreRes.isRange
  const linkedDeliveries = isSessionScope
    ? scopedDeliveries.map(d => ({
      key: d.key,
      repo: d.repo,
      prNumber: d.prNumber,
      title: d.title,
      mergedAt: d.mergedAt,
      issues: d.issues,
      note: '仅作会话背景关联，不继承整笔 PR 评分。'
    }))
    : []

  // Summarize direct delivery effort from scoreRes.deliveries
  for (const sd of scoreRes.deliveries) {
    if (sd.m06.status === 'scored') {
      directInitTokens += sd.m06.initialTokens
      directReworkTokens += sd.m06.reworkTokens
    } else {
      directUnattributedCount++
    }
    if (sd.m07.status === 'scored') {
      directInitMs += sd.m07.initialMs
      directReworkMs += sd.m07.reworkMs
    }
  }
  const directEffortSummary = {
    deliveryCount: scoreRes.deliveries.length,
    initialTokens: directInitTokens,
    reworkTokens: directReworkTokens,
    totalDirectTokens: directInitTokens + directReworkTokens,
    initialMs: directInitMs,
    reworkMs: directReworkMs,
    totalDirectMs: directInitMs + directReworkMs,
    preWindowTokens: preWindowDirectTokens,
    preWindowCostUsd: preWindowDirectCostPresent ? preWindowDirectCostUsd : null,
    unattributedCount: directUnattributedCount
  }

  // --- 11. Timelines (window + full) & wait concurrency (P08) ---
  const deliveriesWithTimeline = (isSessionScope ? [] : scopedDeliveries)
    .filter(d => (Array.isArray(d.phases) && d.phases.length > 0) || (d.startMs !== null && d.endMs !== null))
  const timelinesWindow = deliveriesWithTimeline.map(d =>
    splitTimelinePhases(d, { windowStartMs: winStartMs, windowEndMs: winEndMs, mode: 'window' })
  )
  const timelinesFull = deliveriesWithTimeline.map(d =>
    splitTimelinePhases(d, { windowStartMs: winStartMs, windowEndMs: winEndMs, mode: 'full' })
  )
  const waitConcurrencyWindow = computeWaitConcurrency(timelinesWindow)
  const waitConcurrencyFull = computeWaitConcurrency(timelinesFull)
  const unresolvedWaits = [...timelinesWindow, ...timelinesFull]
    .flatMap(tl => tl.unresolvedWaits || [])
    .filter((w, i, arr) => arr.findIndex(x => x.deliveryKey === w.deliveryKey && x.startMs === w.startMs && x.label === w.label) === i)

  const timelines = {
    defaultMode: effectiveTimelineMode,
    window: timelinesWindow,
    full: timelinesFull,
    waitConcurrency: { window: waitConcurrencyWindow, full: waitConcurrencyFull },
    stageTotals: { window: resolveStageTotals(timelinesWindow), full: resolveStageTotals(timelinesFull) },
    unresolvedWaits,
    coverage: { covered: deliveriesWithTimeline.length, total: isSessionScope ? 0 : scopedDeliveries.length }
  }

  // --- 12. Window resource summary (separate from direct delivery effort!) ---
  const sessionSummaryTotalTokens = !hasRequestLevel
    ? scopedUnits.reduce((s, u) => s + Number(u.rawMetrics?.totalTokens || 0), 0)
    : null
  const windowTokens = hasRequestLevel
    ? summarizeRequestList(scopedWindowRequests, { sessRoleById })
    : {
      requestCount: scopedUnits.reduce((s, u) => s + Number(u.rawMetrics?.requestCount || 0), 0),
      sessionCount: scopedSessionIds.size,
      duplicateCount: 0,
      invalidTimestampCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0,
      // session_summary totalTokens includes cacheRead; never misreport it as addedTokens.
      addedTokens: null,
      totalTokensIncludingCache: sessionSummaryTotalTokens,
      totalWithCacheReadTokens: sessionSummaryTotalTokens,
      estimatedCostUsd: null,
      costStatus: 'unknown',
      costCoveragePct: null,
      unknownCostRequests: null,
      unknownPriceModels: [],
      pricingCoverage: { priced: 0, unpriced: 0, total: 0, pct: null },
      byRole: []
    }
  const windowProxyHours = hasRequestLevel
    ? computeProxyHours(scopedAllRequests, { startMs: winStartMs, endMs: winEndMs, gapMs: effectiveGap })
    : null
  const windowProxySensitivity = hasRequestLevel
    ? computeProxySensitivity(scopedAllRequests, { startMs: winStartMs, endMs: winEndMs })
    : null
  const windowResources = {
    granularity: hasRequestLevel ? 'request' : 'session_summary',
    tokens: windowTokens,
    proxyHours: windowProxyHours,
    proxySensitivity: windowProxySensitivity,
    byRole: windowTokens.byRole,
    attributionSummary,
    duplicateRequestCount: dedupedReqInfo.duplicateCount,
    invalidTimestampRequestCount: dedupedReqInfo.invalidTimestampCount
  }

  // --- 13. Three-layer versionEvidence (A06) & Coverage / Confidence / Blind Spots (P16) ---
  const versionEvidence = buildVersionEvidence({
    reportTimeLock: skillsLock,
    reportTimeLocks: reportTimeLocks || [],
    bundle,
    annotations: mergedAnnotations,
    targetSessionIds: scopedSessionIds,
    allSessionIds,
    agentKitEvents: scopedAgentKitEvents,
    localEvidence: effLocalEv,
    sessionKeyToId
  })
  const fullVersionEvidence = includeFactSet
    ? buildVersionEvidence({
      reportTimeLock: skillsLock,
      reportTimeLocks: reportTimeLocks || [],
      bundle,
      annotations: mergedAnnotations,
      targetSessionIds: allSessionIds,
      allSessionIds,
      agentKitEvents,
      localEvidence: effLocalEv,
      sessionKeyToId
    })
    : versionEvidence

  const targetReportForCov = targetRunId ? runRetroList[0] || null : null
  const scopeCov = targetRunId
    ? (targetReportForCov?.subject?.linkCoverage || null)
    : (bundle?.sessions?.linkCoverage || bundle?.scopeRetro?.subject?.linkCoverage || null)
  const exactSum = scopedUnits.reduce((s, u) => s + Number(u.linkCounts?.exact || 0), 0)
  const infSum = scopedUnits.reduce((s, u) => s + Number(u.linkCounts?.inferred || 0), 0)
  const unlSum = scopedUnits.reduce((s, u) => s + Number(u.linkCounts?.unlinked || 0), 0)
  const ambSum = scopedUnits.reduce((s, u) => s + Number(u.linkCounts?.ambiguous || 0), 0)
  const linkDenom = exactSum + infSum + unlSum + ambSum
  let exactLinkRatio = null
  if (linkDenom > 0) {
    exactLinkRatio = exactSum / linkDenom
  } else if (scopeCov?.stateCounts && typeof scopeCov.stateCounts === 'object') {
    const sc = scopeCov.stateCounts
    const scExact = Number(sc.linkedExact ?? sc.exact ?? 0) || 0
    const scInferred = Number(sc.linkedInferred ?? sc.inferred ?? 0) || 0
    const scUnlinked = Number(sc.unlinked ?? 0) || 0
    const scAmbiguous = Number(sc.ambiguous ?? 0) || 0
    const scDenom = scExact + scInferred + scUnlinked + scAmbiguous
    if (scDenom > 0) exactLinkRatio = scExact / scDenom
  }
  const runUnits = scopedUnits.filter(u => u.kind === 'run')
  const codeAvailCount = runUnits.filter(u => u.codeOutput && u.codeOutput.attribution && u.codeOutput.attribution !== 'unavailable').length
  const egCov = {
    inboxAvailable: orcaRunRetros.length ? orcaRunRetros.every(r => r.eventGraphSummary?.coverage?.inboxAvailable !== false) : true,
    hasLegacyV6Files: activeRunRetros.some(r => Boolean(r.eventGraphSummary?.coverage?.hasLegacyV6Files)),
    truncated: activeRunRetros.some(r => isEventGraphTruncated(r))
  }

  let avgCostCov = hasRequestLevel ? windowTokens.costCoveragePct : null
  if (avgCostCov === null) {
    const costCovs = activeRunRetros.map(r => r.facts?.costCoveragePct).filter(v => typeof v === 'number')
    avgCostCov = costCovs.length ? costCovs.reduce((s, v) => s + v, 0) / costCovs.length : null
  }
  if (avgCostCov === null && sessItems.length) {
    const priced = sessItems.filter(s => typeof s.estimatedCostUsd === 'number').length
    avgCostCov = (priced / sessItems.length) * 100
  }
  if (avgCostCov === null && !strictWin && typeof bundle?.scopeRetro?.facts?.costCoveragePct === 'number') {
    avgCostCov = bundle.scopeRetro.facts.costCoveragePct
  }

  const invalidTimestampDrops = {
    runs: Math.max(droppedInvalidTimestampRuns, droppedInvalidTimestampRunList),
    sessions: droppedInvalidTimestampSessions,
    requests: dedupedReqInfo.invalidTimestampCount,
    events: Number(effLocalEv.invalidTimestampEvents || 0) + missingTimestampEventCount,
    prs: Number(ghSummary?.invalidTimestampPrs || 0),
    deliveries: droppedInvalidTimestampDeliveries
  }
  const computedOrcaStatus = scopeCov?.orcaSourceStatus ||
    (orcaSourcePartial ? 'partial' : (runRetroList.length || sessItems.length || allUniqueRequests.length ? 'available' : 'unavailable'))
  const allSourceErrors = [...new Set([...(sourceErrors || []), ...(gitDeliveries?.sourceErrors || []), ...(ghSummary?.sourceErrors || [])])]

  const confidence = computeConfidence({
    orcaSourceStatus: orcaSourcePartial && computedOrcaStatus === 'available' ? 'partial' : computedOrcaStatus,
    hasRequestLevel,
    requestGranularity: hasRequestLevel ? 'request' : 'session_summary',
    attributionConflicts: attributionSummary.conflictSessions,
    exactLinkRatio,
    costCoveragePct: avgCostCov,
    hasJskEvents: effLocalEv.hasEvents || agentKitEvents.length > 0,
    codeOutputAvailableRatio: runUnits.length > 0 ? codeAvailCount / runUnits.length : null,
    eventGraphCoverage: egCov,
    ghAvailable: ghSummary?.available ?? false,
    runsTruncated,
    runsSampled: runRetroList.length,
    runsTotal: runsTotal ?? runRetroList.length,
    runsSelected: runsSelected ?? runRetroList.length,
    failedRunFetchIds,
    invalidTimestampDrops,
    sessionsTruncated,
    sessionsSampled,
    sessionsTotal,
    requestsTruncated,
    requestsSampled,
    requestsTotal,
    worktreeDeleted
  })
  const pushBlindSpot = bs => {
    if (!confidence.blindSpots.includes(bs)) confidence.blindSpots.push(bs)
  }
  if (!hasRequestLevel) pushBlindSpot('request_level_granularity_missing')
  if (requestsTruncated) pushBlindSpot(`requests_sampled_capped:${requestsSampled || 0}/${requestsTotal || 0}`)
  if (ghSummary?.ghTruncated) pushBlindSpot(`gh_pr_list_capped:${ghSummary.limit || DEFAULT_GH_LIMIT}`)
  if (mergedAnnotations.ignoredManualOverrides > 0) pushBlindSpot('manual_score_override_ignored')
  if (bundleDuplicateDeliveryKeys.length > 0) pushBlindSpot(`duplicate_delivery_keys:${bundleDuplicateDeliveryKeys.join(',')}`)
  if (attributionSummary.conflictSessions > 0) pushBlindSpot(`attribution_conflicts:${attributionSummary.conflictSessions}`)
  if (allSourceErrors.length > 0) pushBlindSpot(`source_errors:${allSourceErrors.length}`)
  if (allSourceErrors.some(e => e.startsWith('corrupt_ledger_skipped_readonly'))) pushBlindSpot('corrupt_ledger_skipped_readonly')
  if (missingTimestampEventCount > 0) pushBlindSpot(`events_missing_timestamp:${missingTimestampEventCount}`)
  for (const u of scopedUnits) for (const bs of u.blindSpots || []) pushBlindSpot(bs)

  const coverage = {
    orcaSourceStatus: orcaSourcePartial && computedOrcaStatus === 'available' ? 'partial' : computedOrcaStatus,
    requestGranularity: hasRequestLevel ? 'request' : 'session_summary',
    exactLinkRatio,
    costCoveragePct: avgCostCov,
    unknownCostRequests: windowTokens.unknownCostRequests,
    unknownPriceModels: windowTokens.unknownPriceModels,
    ghAvailable: ghSummary?.available ?? false,
    ghTruncated: Boolean(ghSummary?.ghTruncated),
    runsTruncated: Boolean(runsTruncated),
    runSampleCapped: Boolean(runsTruncated),
    runsSampled: runRetroList.length,
    runsTotal: runsTotal ?? runRetroList.length,
    sessionsTruncated: Boolean(sessionsTruncated),
    sessionsSampled,
    sessionsTotal,
    requestsTruncated: Boolean(requestsTruncated),
    requestsSampled,
    requestsTotal,
    sourceErrors: allSourceErrors,
    invalidTimestampDrops,
    deliveryCommonCount: isSessionScope ? 0 : scoreRes.commonCount,
    deliveryTotalMerged: isSessionScope ? 0 : scoreRes.totalMerged
  }

  // --- 14. Operational cohorts & anomalies (diagnostic only, no fake scores) ---
  const flowUnits = scopedUnits.filter(u => u.cohort === 'run')
  const standaloneUnits = scopedUnits.filter(u => u.cohort === 'session' && !u.isTrivial)
  const trivialUnits = scopedUnits.filter(u => u.cohort === 'session' && u.isTrivial)
  const anomalyMap = new Map()
  for (const u of [...flowUnits, ...standaloneUnits]) {
    for (const a of u.anomalies || []) {
      const prev = anomalyMap.get(a.code)
      if (!prev) anomalyMap.set(a.code, { ...a, count: 1, evidence: [...(a.evidence || [])] })
      else {
        prev.count++
        for (const e of a.evidence || []) if (!prev.evidence.includes(e)) prev.evidence.push(e)
      }
    }
  }
  const anomalies = [...anomalyMap.values()]

  const projectKeys = [...new Set((
    Array.isArray(target?.projects) && target.projects.length
      ? target.projects
      : [target?.project || 'unknown']
  ).map(p => canonRepo(p)).filter(Boolean))]
  const scopeKey = computeScopeKey({
    target,
    scopeKind: effectiveScopeKind,
    selectedIds: canonicalSelectedIds,
    projectKeys
  })
  const metricMode = `gapMs=${effectiveGap}|timelineMode=${effectiveTimelineMode}|threshold=${scoreRes.alertPolicy.scoreThreshold ?? 'none'}|granularity=${hasRequestLevel ? 'request' : 'session_summary'}`
  const scopeHash = sha256(`${scopeKey}|${target?.windowStart || ''}|${target?.windowEnd || ''}|${metricMode}`).slice(0, 8)
  const dedupeKey = computeLedgerDedupeKey({
    formulaVersion: FORMULA_VERSION,
    scopeKey,
    windowStart: target?.windowStart || null,
    windowEnd: target?.windowEnd || null,
    metricMode
  })
  const trend = buildTrendFromLedger(priorLedgerEntries, {
    scopeKey,
    metricMode,
    dedupeKey,
    currentScoreLow: finalScoreLow,
    windowStartMs: winStartMs,
    windowEndMs: winEndMs
  })

  const jskSummary = targetRunId
    ? summarizeJskEvents(collectUnitJskEvents(runSessionIds, effLocalEv, targetRunId))
    : effLocalEv.summary

  // Enrich deliveries with short labels & shared eventIds
  const enrichedDeliveries = scoreRes.deliveries.map(sd => {
    const src = allDeliveries.find(d => d.key === sd.key) || {}
    return {
      ...sd,
      issues: src.issues || [],
      runIds: src.runIds || [],
      sessionIds: src.sessionIds || [],
      worktrees: src.worktrees || [],
      sources: src.sources || [],
      evidenceRefs: src.evidenceRefs || [],
      mergeGateHistory: src.mergeGateHistory || [],
      eventIds: scopedAgentKitEvents.filter(e => e.deliveryKey === sd.key).map(e => e.eventId)
    }
  })

  return {
    schemaVersion: SCHEMA_VERSION,
    formulaVersion: FORMULA_VERSION,
    generatedAt: effectiveNowIso,
    snapshotAt: effectiveSnapshotAt,
    timezone: effectiveTimezone,
    scopeKey,
    scopeHash,
    metricMode,
    dedupeKey,
    target: {
      ...target,
      scope: target?.scope || effectiveScopeKind,
      scopeKind: effectiveScopeKind,
      projects: projectKeys,
      selectedIds: canonicalSelectedIds,
      windowStartMs: winStartMs,
      windowEndMs: winEndMs,
      timelineMode: effectiveTimelineMode,
      gapMs: effectiveGap
    },
    initialSelection: {
      scopeKind: effectiveScopeKind,
      selectedIds: canonicalSelectedIds,
      project: projectKeys.length === 1 ? projectKeys[0] : 'all'
    },
    // Authoritative v2 scoring fields:
    status: finalStatus,
    displayLabel: finalDisplayLabel,
    score: finalScore,
    scoreLow: finalScoreLow,
    scoreHigh: finalScoreHigh,
    isRange: finalIsRange,
    allFirstPass: isSessionScope ? false : scoreRes.allFirstPass,
    pendingReceiptCount: isSessionScope ? 0 : scoreRes.pendingReceiptCount,
    totalMerged: isSessionScope ? 0 : scoreRes.totalMerged,
    commonCount: isSessionScope ? 0 : scoreRes.commonCount,
    excludedCount: isSessionScope ? 0 : scoreRes.excludedCount,
    dimensions: scoreRes.dimensions,
    metrics: scoreRes.metrics,
    partialMetrics: isSessionScope ? null : scoreRes.partialMetrics,
    sensitivityByGapMs: isSessionScope ? null : scoreRes.sensitivityByGapMs,
    deliveries: enrichedDeliveries,
    excluded: isSessionScope ? [] : scoreRes.excluded,
    duplicateDeliveryKeys: [...new Set([...scoreRes.duplicateDeliveryKeys, ...bundleDuplicateDeliveryKeys])],
    exceptions: scoreRes.exceptions,
    guardSummary: scoreRes.guardSummary,
    positiveEndorsements: [],
    riskEvents: scoreRes.riskEvents,
    alertPolicy: scoreRes.alertPolicy,
    alert: scoreRes.alert,
    // Resource / effort / timeline boundaries:
    windowResources,
    directEffortSummary,
    timelines,
    // Shared entities & evidence:
    scopeCatalog: {
      flows: scopeFlows,
      worktrees: scopeWorktrees,
      sessions: scopeSessions,
      prs: scopePrs,
      projects: projectKeys,
      shortLabels,
      totalSummary,
      previewSummary,
      canGenerate: !isEmptyExplicitSelection && (scopedSessionIds.size > 0 || scopedDeliveries.length > 0 || allSessionIds.size === 0)
    },
    attributionSummary,
    linkedDeliveries,
    majorEvents,
    agentKitEvents: scopedAgentKitEvents,
    mergeGateRecords: scopedMergeGateRecords,
    versionEvidence,
    skillsLock: versionEvidence.reportTimeLock,
    annotationsSummary: {
      applied: mergedAnnotations.applied,
      deliveryCount: Object.keys(mergedAnnotations.deliveries).length,
      eventCount: mergedAnnotations.events.length,
      ignoredManualOverrides: mergedAnnotations.ignoredManualOverrides
    },
    coverage,
    confidence,
    trend,
    // Operational & backward-compatible fields:
    flowCohort: { count: flowUnits.length, score: null },
    standaloneCohort: { count: standaloneUnits.length, score: null },
    excludedTrivialCount: trivialUnits.length,
    units: [...flowUnits, ...standaloneUnits],
    anomalies,
    jskSummary,
    gitSummary: gitSummary?.available ? gitSummary : null,
    ghSummary: ghSummary?.available
      ? {
        available: true,
        repo: ghSummary.repo,
        repos: ghSummary.repos || [ghSummary.repo].filter(Boolean),
        prCount: ghSummary.prs.length,
        mergedCount: ghSummary.mergedCount ?? ghSummary.prs.filter(p => p.state === 'MERGED' || Boolean(p.mergedAt)).length,
        failedCheckPrCount: ghSummary.failedCheckPrCount ?? ghSummary.prs.filter(p => p.failedChecks > 0).length,
        ghTruncated: Boolean(ghSummary.ghTruncated),
        windowFiltered: Boolean(ghSummary.windowFiltered),
        prs: ghSummary.prs.slice(0, 20)
      }
      : null,
    ...(includeFactSet ? {
      factSet: buildFactSetForHtml({
        dedupedReqInfo,
        hasRequestLevel,
        sessRoleById,
        sessById,
        scopeSessions,
        scopeFlows,
        scopeWorktrees,
        scopePrs,
        allDeliveries,
        agentKitEvents,
        allMajorEvents,
        mergeGateRecords,
        versionEvidence: fullVersionEvidence,
        attributionBySessionId,
        projectKeys,
        winStartMs,
        winEndMs,
        effectiveGap,
        effectiveTimelineMode,
        alertPolicy: scoreRes.alertPolicy,
        shortLabels,
        effectiveTimezone,
        effectiveSnapshotAt,
        effectiveScopeKind,
        effectiveSelectedIds,
        canonicalSelectedIds,
        target,
        canonRepo,
        canonDeliveryKey,
        canonicalizeWorktreePath,
        resolveCanonicalWorktreeKey
      })
    } : {})
  }
}

export function renderEvaluationMarkdown(ev) {
  const t = ev.target || {}
  const winLabel = t.windowLabel || t.range || '7d'
  const tok = ev.windowResources?.tokens || {}
  const ph = ev.windowResources?.proxyHours || null
  const core = ev.status === 'session_scope_only'
    ? [
      `# /jsk-retro v2 会话范围复盘（${ev.displayLabel}）`,
      '',
      `- 公式版本：\`v${ev.formulaVersion}\` · 代理工时上限：\`${t.gapMs}ms\``,
      `- 告警状态：${ev.alert.triggered ? `**ALERT (exit 2)** — ${ev.alert.reasons.join('；')}` : 'HEALTHY (exit 0)'}`,
      `- 告警策略：${ev.alertPolicy.note}`,
      '',
      '> 当前为单选/多选 Session 范围，仅统计所选请求投入与背景关联，不继承整笔 PR 评分。',
      ''
    ].join('\n')
    : renderV2MarkdownReport({
      formulaVersion: ev.formulaVersion,
      gapMs: t.gapMs,
      status: ev.status,
      displayLabel: ev.displayLabel,
      totalMerged: ev.totalMerged,
      commonCount: ev.commonCount,
      isRange: ev.isRange,
      score: ev.score,
      scoreLow: ev.scoreLow,
      scoreHigh: ev.scoreHigh,
      dimensions: ev.dimensions,
      metrics: ev.metrics,
      partialMetrics: ev.partialMetrics,
      deliveries: ev.deliveries,
      alert: ev.alert,
      alertPolicy: ev.alertPolicy,
      riskEvents: ev.riskEvents,
      resourceSummary: ev.windowResources?.granularity === 'request'
        ? { tokens: { ...tok, missingPriceModels: tok.missingPriceModels ?? tok.unknownPriceModels ?? [] }, proxyHours: ph }
        : null,
      excluded: ev.excluded,
      exceptions: ev.exceptions,
      guardSummary: ev.guardSummary
    })

  const metaLines = [
    '## 范围、证据与版本层',
    '',
    `- 快照时间：\`${ev.snapshotAt}\` · 时区：\`${ev.timezone}\` · 粒度：\`${ev.windowResources?.granularity}\``,
    `- 评估时间窗：\`${winLabel}\`（\`[${t.windowStart || '—'}, ${t.windowEnd || '—'})\`）· 范围键：\`${ev.scopeHash}\``,
    `- 证据置信度：**${ev.confidence.level} (${ev.confidence.score}/100)**（独立指标，不计入评分）`,
    `- 会话归属：绑定 \`${ev.attributionSummary.boundSessions}\` / 未绑定 \`${ev.attributionSummary.unboundSessions}\` / 冲突 \`${ev.attributionSummary.conflictSessions}\``,
    `- 窗内资源：新增 token=\`${tok.addedTokens === null || tok.addedTokens === undefined ? '未知' : tok.addedTokens}\`${tok.totalTokensIncludingCache != null ? `（含缓存总量=\`${tok.totalTokensIncludingCache}\`）` : ''} · 估价=${tok.estimatedCostUsd === null || tok.estimatedCostUsd === undefined ? '未知' : `$${tok.estimatedCostUsd.toFixed(2)}`}（覆盖 \`${tok.costCoveragePct ?? 'N/A'}%\`）`,
    `- 交付直接投入：首版 \`${ev.directEffortSummary.initialTokens}\` / 返修 \`${ev.directEffortSummary.reworkTokens}\` token · 窗前追溯 \`${ev.directEffortSummary.preWindowTokens}\` token（不增加本窗费用）`,
    `- 版本证据：报告时锁=\`${ev.versionEvidence.reportTimeLock?.primaryHash?.slice(0, 12) || 'unknown'}\` · 仓库当时锁=\`${ev.versionEvidence.repoTimeLock?.primaryHash?.slice(0, 12) || 'unknown'}\` · 会话已证加载=\`${ev.versionEvidence.knownSessionCount}\` / 未知=\`${ev.versionEvidence.unknownSessionCount}\``,
    ...((ev.gitSummary?.available || ev.ghSummary?.available) ? [[
      '- 窗口 Git/PR：',
      ev.gitSummary?.available
        ? `commits=${ev.gitSummary.commitsCount} (+${ev.gitSummary.insertions}/-${ev.gitSummary.deletions}, ${ev.gitSummary.filesChanged} files)`
        : 'git=N/A',
      ' · ',
      ev.ghSummary?.available
        ? `PR=${ev.ghSummary.prCount} (merged=${ev.ghSummary.mergedCount ?? 0}${ev.ghSummary.ghTruncated ? ', capped' : ''})`
        : 'PR=N/A'
    ].join('')] : []),
    ''
  ]

  if (ev.majorEvents?.length) {
    metaLines.push(`## 重大与高风险事件（全量保留，共 ${ev.majorEvents.length} 项）`, '')
    for (const m of ev.majorEvents) {
      metaLines.push(`- **[${m.severity}] \`${m.kind}\`**${m.deliveryKey ? ` (${m.deliveryKey})` : ''}${m.runId ? ` [run:${m.runId}]` : ''}：${m.detail}`)
    }
    metaLines.push('')
  }

  if (ev.confidence.blindSpots?.length) {
    metaLines.push('## 数据盲区（Blind Spots）', '')
    for (const bs of ev.confidence.blindSpots) metaLines.push(`- \`${bs}\``)
    metaLines.push('')
  }

  return `${core}\n${metaLines.join('\n')}`
}

function buildScopeListOutput(ev) {
  const kind = ev.target.scopeKind
  const items = kind === 'worktree' ? ev.scopeCatalog.worktrees
    : kind === 'session' ? ev.scopeCatalog.sessions
      : kind === 'pr' ? ev.scopeCatalog.prs
        : ev.scopeCatalog.flows
  return {
    schemaVersion: SCHEMA_VERSION,
    formulaVersion: FORMULA_VERSION,
    mode: 'list-scope',
    snapshotAt: ev.snapshotAt,
    timezone: ev.timezone,
    window: {
      label: ev.target.windowLabel,
      start: ev.target.windowStart,
      end: ev.target.windowEnd
    },
    scopeKind: kind,
    projects: ev.scopeCatalog.projects,
    canGenerate: ev.scopeCatalog.canGenerate,
    emptyReason: items.length === 0 ? '当前窗口内无活跃工作对象' : (ev.scopeCatalog.canGenerate ? null : '未选择任何工作项'),
    totalSummary: ev.scopeCatalog.totalSummary,
    previewSummary: ev.scopeCatalog.previewSummary,
    attributionSummary: ev.attributionSummary,
    blindSpots: ev.confidence.blindSpots,
    items
  }
}

function formatCompactSummary(ev, paths = {}) {
  const scoreStr = ev.isRange ? `${ev.scoreLow}–${ev.scoreHigh}` : (ev.score === null ? ev.displayLabel : String(ev.score))
  const tok = ev.windowResources?.tokens || {}
  const lines = [
    `[jsk-retro v2] ${ev.alert.triggered ? 'ALERT (exit 2)' : 'HEALTHY (exit 0)'} · ${ev.displayLabel} · 评分: ${scoreStr}`,
    `快照: ${ev.snapshotAt} | 时间窗: ${ev.target.windowLabel || 'run'} [${ev.target.windowStart || '—'}, ${ev.target.windowEnd || '—'}) | 范围: ${ev.scopeHash}`,
    `窗内资源: 请求=${tok.requestCount ?? 0} | 新增 token=${tok.addedTokens === null || tok.addedTokens === undefined ? '未知' : tok.addedTokens} | 估价=${tok.estimatedCostUsd === null || tok.estimatedCostUsd === undefined ? '未知' : `$${tok.estimatedCostUsd.toFixed(2)}`} | 粒度=${ev.windowResources?.granularity}`,
    `置信度: ${ev.confidence.level} (${ev.confidence.score}/100) | 重大事件: ${ev.majorEvents.length} | 归属: bound=${ev.attributionSummary.boundSessions}, unbound=${ev.attributionSummary.unboundSessions}, conflict=${ev.attributionSummary.conflictSessions}`
  ]
  if (paths.ledger) lines.push(`账本: ${paths.ledger}`)
  if (paths.report) lines.push(`报告: ${paths.report}`)
  if (paths.html) lines.push(`HTML: ${paths.html}`)
  return lines.join('\n')
}

function preprocessHtmlFlag(rawArgs) {
  let htmlRequested = false
  let htmlPath = null
  const cleaned = []
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    if (arg === '--html') {
      htmlRequested = true
      const next = rawArgs[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        htmlPath = next
        i++
      }
      continue
    }
    if (arg.startsWith('--html=')) {
      htmlRequested = true
      const val = arg.slice('--html='.length).trim()
      if (val) htmlPath = val
      continue
    }
    cleaned.push(arg)
  }
  return { htmlRequested, htmlPath, cleaned }
}

async function main() {
  const rawArgs = process.argv.slice(2)
  if (!rawArgs.length || rawArgs.includes('--help') || rawArgs.includes('-h')) {
    console.log([
      'eval-flow.mjs (--project NAME|ID | --projects a,b|all | --worktree PATH | --run RUN_ID) [options]',
      '  --projects LIST        多项目逗号分隔或 all（Fork 保留独立仓库身份）',
      '  --scope-kind KIND      筛选粒度：flow|worktree|session|pr',
      '  --select IDS           多选工作标识（逗号分隔或重复传入）',
      '  --list-scope           轻量清单模式：输出活跃工作及去重预览汇总',
      '  --snapshot-at TS       固定快照时间（ISO 或 ms）',
      '  --annotations PATH     语义裁决补充包 JSON（与事实集合并后复算）',
      '  --range PRESET         today|24h|yesterday|7d|30d|all (默认 7d，与 --since-hours 互斥)',
      '  --since-hours H        滑动窗起点：距快照 H 小时（含）',
      '  --until-hours H        滑动窗终点：距快照 H 小时（不含，默认 0）',
      '  --gap-ms MS            代理工时相邻间隔上限毫秒数（默认 120000）',
      '  --alert-threshold N    显式启用 v2 分数告警阈值（0-100；默认不启用旧 75/60/-8）',
      '  --timeline-mode MODE   默认时间轴模式：window|full（默认 window）',
      '  --timezone TZ          展示时区标签',
      '  --max-runs N           范围模式最多深拉 Run 数（默认 15）',
      '  --extra-repo PATH      透传外部仓路径（可重复）',
      '  --insighter-bin PATH   显式指定 orca-insighter CLI',
      '  --bundle PATH          离线 JSON 文件或目录',
      '  --out DIR              产物目录（默认 ~/.agent-kit/eval/<project>）',
      '  --ledger-dir DIR       账本目录（默认同 --out）',
      '  --no-ledger            不写入 ledger.jsonl',
      '  --no-gh                跳过只读 gh pr list 增强',
      '  --report / --always-report  写 Markdown 报告',
      '  --html [PATH]          调用 ./render-html.mjs 生成单文件离线 HTML 报告',
      '  --json                 输出结构化 JSON（退出码仍按 0/2/1）'
    ].join('\n'))
    return
  }

  const { htmlRequested, htmlPath: explicitHtmlPath, cleaned } = preprocessHtmlFlag(rawArgs)
  const { values } = parseArgs({
    args: cleaned,
    allowPositionals: false,
    options: {
      project: { type: 'string' },
      projects: { type: 'string', multiple: true },
      'scope-kind': { type: 'string' },
      select: { type: 'string', multiple: true },
      'list-scope': { type: 'boolean' },
      'snapshot-at': { type: 'string' },
      annotations: { type: 'string' },
      range: { type: 'string' },
      'since-hours': { type: 'string' },
      'until-hours': { type: 'string' },
      'gap-ms': { type: 'string' },
      'alert-threshold': { type: 'string' },
      'timeline-mode': { type: 'string' },
      timezone: { type: 'string' },
      worktree: { type: 'string' },
      run: { type: 'string' },
      'max-runs': { type: 'string' },
      'extra-repo': { type: 'string', multiple: true },
      'insighter-bin': { type: 'string' },
      bundle: { type: 'string' },
      out: { type: 'string' },
      'ledger-dir': { type: 'string' },
      'no-ledger': { type: 'boolean' },
      'no-gh': { type: 'boolean' },
      report: { type: 'boolean' },
      'always-report': { type: 'boolean' },
      json: { type: 'boolean' }
    }
  })

  const projectFilters = splitCsvValues([
    ...(values.project ? [values.project] : []),
    ...(values.projects || [])
  ])
  if (!projectFilters.length && !values.worktree && !values.run && !values['list-scope']) {
    throw new Error('请至少指定 --project、--projects、--worktree 或 --run 之一')
  }
  if (values['scope-kind'] && !VALID_SCOPE_KINDS.has(values['scope-kind'])) {
    throw new Error(`无效 --scope-kind: ${values['scope-kind']}（可选 flow|worktree|session|pr）`)
  }
  if (values['timeline-mode'] && !VALID_TIMELINE_MODES.has(values['timeline-mode'])) {
    throw new Error(`无效 --timeline-mode: ${values['timeline-mode']}（可选 window|full）`)
  }

  let nowMs = Date.now()
  if (values['snapshot-at'] !== undefined) {
    const parsedSnap = parseTimestampMs(values['snapshot-at'])
    if (parsedSnap === null) throw new Error(`无效 --snapshot-at: ${values['snapshot-at']}`)
    nowMs = parsedSnap
  }
  const snapshotAt = new Date(nowMs).toISOString()

  let gapMs = DEFAULT_PROXY_GAP_MS
  if (values['gap-ms'] !== undefined) {
    gapMs = Number(values['gap-ms'])
    if (!Number.isFinite(gapMs) || gapMs <= 0) throw new Error(`无效 --gap-ms: ${values['gap-ms']}`)
  }

  let alertPolicy = null
  if (values['alert-threshold'] !== undefined) {
    const thr = Number(values['alert-threshold'])
    if (!Number.isFinite(thr) || thr < 0 || thr > 100) {
      throw new Error(`无效 --alert-threshold: ${values['alert-threshold']}（须在 0..100）`)
    }
    alertPolicy = { scoreThreshold: thr }
  }

  let cliAnnotations = null
  if (values.annotations) {
    const annPath = resolve(values.annotations)
    if (!existsSync(annPath)) throw new Error(`annotations 文件不存在: ${annPath}`)
    cliAnnotations = readJsonSafe(annPath)
    if (!cliAnnotations || typeof cliAnnotations !== 'object') {
      throw new Error(`annotations JSON 解析失败: ${annPath}`)
    }
  }

  const windowSpec = resolveTimeWindow({
    rangeArg: values.range,
    sinceHoursArg: values['since-hours'],
    untilHoursArg: values['until-hours'],
    isRunMode: Boolean(values.run),
    nowMs
  })
  const maxRunsRaw = values['max-runs'] === undefined ? 15 : Number(values['max-runs'])
  if (!Number.isInteger(maxRunsRaw) || maxRunsRaw < 1) {
    throw new Error(`无效 --max-runs: ${values['max-runs']}`)
  }
  const maxRuns = maxRunsRaw

  const hasSelectFlag = values.select !== undefined
  const selectedIds = hasSelectFlag ? splitCsvValues(values.select) : null
  const extraRepos = (values['extra-repo'] || []).map(p => resolve(p))

  let worktreeDeleted = false
  let bundle = null
  let projectMeta = null
  let projectMetas = []
  let repoRoot = null
  let repoRoots = []
  let runsTotal = null
  let runsSelected = null
  let runsTruncated = false
  let failedRunFetchIds = []
  let droppedInvalidTimestampRunList = 0
  let orcaSourcePartial = false
  let sessionsTruncated = false
  let sessionsSampled = null
  let sessionsTotal = null
  let requestsTruncated = false
  let requestsSampled = null
  let requestsTotal = null
  const sourceErrors = []

  const isWeakCodeOutput = co =>
    !co ||
    co.attribution === 'unavailable' ||
    co.attribution === 'uncommitted_only' ||
    (Number(co.filesChanged || 0) === 0 && Number(co.commitsCount || 0) === 0)

  if (values.bundle) {
    bundle = loadBundle(values.bundle)
    if (Array.isArray(bundle._sourceErrors) && bundle._sourceErrors.length) {
      sourceErrors.push(...bundle._sourceErrors)
    }
    if (values.run) {
      const rawRunRetros = bundle.runRetros || {}
      const keyedReport = rawRunRetros[values.run]
      const targetReport = isValidRunReport(keyedReport, values.run)
        ? keyedReport
        : Object.values(rawRunRetros).find(r => isValidRunReport(r, values.run)) || null
      if (!targetReport) {
        throw new Error(`bundle 中未找到目标 Run（或 subject.id 不匹配）: ${values.run}`)
      }
      const targetRunMeta = (bundle.runs?.runs || []).find(r => r?.runId === values.run) || null
      const targetSids = collectRunSessionIds(targetReport)
      const filteredSessions = (Array.isArray(bundle.sessions?.items) ? bundle.sessions.items : []).filter(item => {
        if (!item?.sessionId) return false
        return targetSids.has(item.sessionId) ||
          item.runId === values.run ||
          (Array.isArray(item.linkRunIds) && item.linkRunIds.includes(values.run))
      })
      bundle = {
        ...bundle,
        runs: { ...(bundle.runs || {}), runs: targetRunMeta ? [targetRunMeta] : [] },
        sessions: { items: filteredSessions },
        scopeRetro: null,
        runRetros: { [values.run]: targetReport }
      }
    }

    if (projectFilters.length > 1 || projectFilters.includes('all')) {
      projectMetas = resolveProjectsFromCatalog(bundle.catalog, projectFilters)
      projectMeta = projectMetas[0] || null
      repoRoots = projectMetas.map(p => p.path).filter(Boolean).map(p => resolve(p))
      repoRoot = repoRoots[0] || null
    } else {
      projectMeta = resolveProjectMeta(bundle.catalog, { projectArg: projectFilters[0], worktreeArg: values.worktree })
      if (projectMeta) projectMetas = [projectMeta]
      if (values.worktree && !existsSync(values.worktree)) worktreeDeleted = true
      repoRoot = projectMeta?.path || (values.worktree && existsSync(values.worktree) ? resolve(values.worktree) : null)
      if (repoRoot) repoRoots = [resolve(repoRoot)]
    }

    if (values.run) {
      const targetReport = bundle.runRetros[values.run]
      const targetRunMeta = (bundle.runs?.runs || []).find(r => r?.runId === values.run) || null
      const wsPaths = [...new Set([
        ...(Array.isArray(targetReport?.subject?.workspacePaths) ? targetReport.subject.workspacePaths : []),
        ...(Array.isArray(targetRunMeta?.workspacePaths) ? targetRunMeta.workspacePaths : [])
      ].filter(Boolean))]
      if (!projectMeta || !repoRoot) {
        const inferred = inferProjectFromWorkspacePaths(bundle.catalog, wsPaths)
        if (!projectMeta && inferred.projectMeta) projectMeta = inferred.projectMeta
        if (!repoRoot && inferred.repoRoot) {
          repoRoot = inferred.repoRoot
          repoRoots = [resolve(repoRoot)]
        }
      }
      if (wsPaths.length > 0 && wsPaths.every(p => !existsSync(p))) worktreeDeleted = true
    }

    const runRetrosObj = bundle.runRetros || {}
    const runsIndex = new Map((bundle.runs?.runs || []).map(r => [r.runId, r]))
    if (windowSpec.strictFilter) {
      const inWinRetros = Object.values(runRetrosObj).filter(r => {
        const meta = runsIndex.get(r?.subject?.id)
        const ts = parseTimestampMs(r?.subject?.endedAt) ??
          parseTimestampMs(r?.subject?.startedAt) ??
          parseTimestampMs(meta?.endedAt) ??
          parseTimestampMs(meta?.startedAt)
        return ts !== null && isInTimeWindow(ts, windowSpec.startMs, windowSpec.endMs)
      })
      const inWinRunList = (bundle.runs?.runs || []).filter(r => {
        const ts = parseTimestampMs(r?.endedAt) ?? parseTimestampMs(r?.startedAt)
        if (ts === null) {
          droppedInvalidTimestampRunList++
          return false
        }
        return isInTimeWindow(ts, windowSpec.startMs, windowSpec.endMs)
      })
      runsTotal = Math.max(inWinRunList.length, inWinRetros.length)
      runsSelected = inWinRetros.length
      runsTruncated = inWinRunList.length > inWinRetros.length
    } else {
      const listedRuns = Array.isArray(bundle.runs?.runs) ? bundle.runs.runs.length : 0
      runsTotal = Math.max(listedRuns, Object.keys(runRetrosObj).length)
      runsSelected = Object.keys(runRetrosObj).length
      runsTruncated = listedRuns > Object.keys(runRetrosObj).length
    }
  } else {
    const runner = findInsighterBin(values['insighter-bin'])
    if (!runner) throw new Error('未找到 orca-insighter CLI，请传 --insighter-bin / ORCA_INSIGHTER_BIN 或使用 --bundle')

    const catRes = callInsighter(runner, ['catalog', '--json'], { timeout: 20_000 })
    const catalog = catRes.ok ? catRes.data : null
    if (!catRes.ok) sourceErrors.push(`insighter_catalog:${catRes.error}`)

    if (projectFilters.length > 1 || projectFilters.includes('all')) {
      projectMetas = resolveProjectsFromCatalog(catalog, projectFilters)
      if (!projectMetas.length) throw new Error('未在 catalog 中匹配到目标项目')
      projectMeta = projectMetas[0]
      repoRoots = projectMetas.map(p => p.path).filter(Boolean).map(p => resolve(p))
      repoRoot = repoRoots[0] || null
    } else {
      projectMeta = resolveProjectMeta(catalog, { projectArg: projectFilters[0], worktreeArg: values.worktree })
      if (projectMeta) projectMetas = [projectMeta]
      if (values.worktree && !existsSync(values.worktree)) worktreeDeleted = true
      repoRoot = projectMeta?.path || (values.worktree && existsSync(values.worktree) ? resolve(values.worktree) : null)
      if (repoRoot) repoRoots = [resolve(repoRoot)]
    }

    const effectiveExtraRepos = [...new Set([
      ...extraRepos,
      ...(worktreeDeleted && repoRoot && existsSync(repoRoot) ? [resolve(repoRoot)] : [])
    ])]
    const extraArgs = effectiveExtraRepos.flatMap(p => ['--extra-repo', p])

    if (values.run) {
      const runRes = callInsighter(runner, ['retro', '--type', 'run', '--run', values.run, '--detail', 'full', '--format', 'json', '--lang', 'zh', ...extraArgs], { timeout: 30_000 })
      if (!runRes.ok || !isValidRunReport(runRes.data, values.run)) {
        const detail = !runRes.ok ? runRes.error : `返回 subject.id=${runRes.data?.subject?.id || 'missing'} 与目标不匹配`
        throw new Error(`拉取 Run 复盘失败 (${values.run}): ${detail}`)
      }
      let report = runRes.data
      const wsPaths = Array.isArray(report.subject?.workspacePaths) ? report.subject.workspacePaths.filter(Boolean) : []
      if (!projectMeta || !repoRoot) {
        const inferred = inferProjectFromWorkspacePaths(catalog, wsPaths)
        if (!projectMeta && inferred.projectMeta) projectMeta = inferred.projectMeta
        if (!repoRoot && inferred.repoRoot) {
          repoRoot = inferred.repoRoot
          repoRoots = [resolve(repoRoot)]
        }
      }
      const hasMissingWs = worktreeDeleted || (wsPaths.length > 0 && wsPaths.some(p => !existsSync(p)))
      if (wsPaths.length > 0 && wsPaths.every(p => !existsSync(p))) worktreeDeleted = true
      const normRepoRoot = repoRoot ? resolve(repoRoot) : null
      const normEffectiveExtras = new Set(effectiveExtraRepos.map(p => resolve(p)))
      if (
        normRepoRoot &&
        existsSync(normRepoRoot) &&
        !normEffectiveExtras.has(normRepoRoot) &&
        isWeakCodeOutput(report.codeOutput) &&
        (hasMissingWs || !report.codeOutput || report.codeOutput.attribution === 'unavailable')
      ) {
        const mergedExtraRepos = [...new Set([normRepoRoot, ...effectiveExtraRepos.map(p => resolve(p))])]
        const retryArgs = mergedExtraRepos.flatMap(p => ['--extra-repo', p])
        const retry = callInsighter(runner, ['retro', '--type', 'run', '--run', values.run, '--detail', 'full', '--format', 'json', '--lang', 'zh', ...retryArgs], { timeout: 30_000 })
        if (!retry.ok || !isValidRunReport(retry.data, values.run)) {
          const detail = !retry.ok ? retry.error : `返回 subject.id=${retry.data?.subject?.id || 'missing'} 与目标不匹配`
          throw new Error(`主仓重试拉取 Run 复盘失败 (${values.run}): ${detail}`)
        }
        report = retry.data
      }
      if (needsLoopDetail(report)) {
        enrichRunReportFromDetail(runner, values.run, report, { needLoops: true })
      }
      bundle = { catalog, runs: { runs: [] }, sessions: { items: [] }, scopeRetro: null, runRetros: { [values.run]: report } }
      runsTotal = 1
      runsSelected = 1
      runsTruncated = false
    } else {
      const targetScopes = projectMetas.length > 1
        ? projectMetas.map(pm => ({
          flags: ['--scope', 'project', '--project', pm.id || pm.name],
          repoLabel: pm.repo || pm.name || pm.id || null
        }))
        : [{
          flags: values.worktree
            ? ['--scope', 'workspace', '--workspace', resolve(values.worktree)]
            : ['--scope', 'project', '--project', projectMeta?.id || projectFilters[0]],
          repoLabel: projectMeta?.repo || projectMeta?.name || projectFilters[0] || null
        }]
      const upstreamRange = windowSpec.upstreamRange
      const runMap = new Map()
      const mergedSessMap = new Map()
      const mergedRequests = []
      const seenReqKeys = new Set()
      let anyRequestsOk = false
      let anyScopeOk = false
      let lastRunsErr = null
      let lastSessErr = null
      let lastScopeErr = null
      let scopeRetroData = null

      for (const { flags: scopeFlags, repoLabel } of targetScopes) {
        const runsRes = callInsighter(runner, ['runs', ...scopeFlags, '--range', upstreamRange, '--limit', '200', '--json'], { timeout: 25_000 })
        const sessRes = callInsighter(runner, ['sessions', ...scopeFlags, '--range', upstreamRange, '--limit', '100', '--json'], { timeout: 25_000 })
        const scopeRes = (windowSpec.mode === 'sliding' || values['list-scope'])
          ? { ok: false, data: null, error: values['list-scope'] ? 'skipped_for_list_scope' : 'skipped_for_sliding_window' }
          : callInsighter(runner, ['retro', '--type', 'scope', ...scopeFlags, '--range', upstreamRange, '--detail', 'compact', '--format', 'json', '--lang', 'zh', ...extraArgs], { timeout: 30_000 })
        const reqRes = fetchInsighterRequests(runner, scopeFlags, { upstreamRange, windowSpec, repoLabel })

        if (!runsRes.ok) lastRunsErr = runsRes.error
        if (!sessRes.ok) lastSessErr = sessRes.error
        if (!scopeRes.ok) lastScopeErr = scopeRes.error
        if (runsRes.ok || sessRes.ok || scopeRes.ok || reqRes.ok) anyScopeOk = true
        if (!runsRes.ok || !sessRes.ok) orcaSourcePartial = true
        if (scopeRes.ok && !scopeRetroData) scopeRetroData = scopeRes.data
        if (reqRes.ok) {
          anyRequestsOk = true
          if (reqRes.truncated) {
            requestsTruncated = true
            if (reqRes.error) sourceErrors.push(`insighter_requests:${reqRes.error}`)
          }
          requestsTotal = (requestsTotal || 0) + (reqRes.totalMatched || 0)
          for (const item of reqRes.items || []) {
            const tsMs = parseTimestampMs(item.timestampMs ?? item.timestamp ?? item.ts)
            const rk = tsMs !== null ? requestDedupeKey(item, tsMs) : null
            if (rk !== null) {
              if (seenReqKeys.has(rk)) continue
              seenReqKeys.add(rk)
            }
            mergedRequests.push(item)
          }
        } else if (reqRes.error) {
          sourceErrors.push(`insighter_requests:${reqRes.error}`)
        }

        for (const r of (runsRes.ok && Array.isArray(runsRes.data?.runs) ? runsRes.data.runs : [])) {
          if (r?.runId) runMap.set(r.runId, r)
        }
        const beforeSessCount = mergedSessMap.size
        for (const item of (sessRes.ok && Array.isArray(sessRes.data?.items) ? sessRes.data.items : [])) {
          if (item?.sessionId) mergedSessMap.set(item.sessionId, item)
        }
        const upstreamTotalMatched = Number(sessRes.data?.totalMatched || 0)
        if (
          windowSpec.mode === 'sliding' &&
          windowSpec.untilHours >= 12 &&
          windowSpec.sinceHours <= 72 &&
          upstreamTotalMatched > (mergedSessMap.size - beforeSessCount)
        ) {
          const yRes = callInsighter(runner, ['sessions', ...scopeFlags, '--range', 'yesterday', '--limit', '100', '--json'], { timeout: 25_000 })
          if (yRes.ok && Array.isArray(yRes.data?.items)) {
            for (const item of yRes.data.items) {
              if (item?.sessionId && !mergedSessMap.has(item.sessionId)) mergedSessMap.set(item.sessionId, item)
            }
          }
        }
        if (upstreamTotalMatched > (mergedSessMap.size - beforeSessCount)) {
          const oldestTs = [...mergedSessMap.values()].reduce((min, s) => {
            const t = parseTimestampMs(s.endedAt) ?? parseTimestampMs(s.startedAt)
            return t !== null && t < min ? t : min
          }, Infinity)
          if (!windowSpec.strictFilter || windowSpec.startMs === null || oldestTs > windowSpec.startMs) {
            sessionsTruncated = true
            sessionsSampled = mergedSessMap.size
            sessionsTotal = (sessionsTotal || 0) + upstreamTotalMatched
          }
        }
      }

      if (!anyScopeOk) {
        throw new Error(`orca-insighter 采集全部失败: runs=${lastRunsErr}; sessions=${lastSessErr}; scope=${lastScopeErr}`)
      }

      const mergedSessions = [...mergedSessMap.values()]
      const recoveredByRunId = new Map()
      for (const s of mergedSessions) {
        const rids = [s.runId, ...(Array.isArray(s.linkRunIds) ? s.linkRunIds : [])].filter(Boolean)
        for (const rid of rids) {
          if (runMap.has(rid)) continue
          let stub = recoveredByRunId.get(rid)
          if (!stub) {
            stub = {
              runId: rid,
              source: String(rid).startsWith('session:') ? 'session' : 'orca',
              startedAt: Infinity,
              endedAt: -Infinity,
              workerCount: 0,
              exactCount: 0,
              inferredCount: 0,
              unlinkedCount: 0,
              workspacePaths: new Set(),
              sessionTimestamps: [],
              _recoveredFromSessions: true
            }
            recoveredByRunId.set(rid, stub)
          }
          stub.workerCount++
          stub.exactCount++
          const sStart = parseTimestampMs(s.startedAt)
          const sEnd = parseTimestampMs(s.endedAt)
          if (sStart !== null) stub.startedAt = Math.min(stub.startedAt, sStart)
          if (sEnd !== null) stub.endedAt = Math.max(stub.endedAt, sEnd)
          const sRef = sEnd ?? sStart
          if (sRef !== null) stub.sessionTimestamps.push(sRef)
          if (s.cwd) stub.workspacePaths.add(s.cwd)
        }
      }
      for (const stub of recoveredByRunId.values()) {
        runMap.set(stub.runId, {
          ...stub,
          startedAt: Number.isFinite(stub.startedAt) ? stub.startedAt : null,
          endedAt: Number.isFinite(stub.endedAt) ? stub.endedAt : null,
          workspacePaths: [...stub.workspacePaths]
        })
      }

      const allRuns = [...runMap.values()]
      const candidateRuns = windowSpec.strictFilter
        ? allRuns.filter(r => {
          if (r._recoveredFromSessions) {
            const validSessionTs = (r.sessionTimestamps || []).map(parseTimestampMs).filter(t => t !== null)
            const fallbackTs = parseTimestampMs(r.endedAt) ?? parseTimestampMs(r.startedAt)
            if (!validSessionTs.length && fallbackTs === null) {
              droppedInvalidTimestampRunList++
              return false
            }
            return validSessionTs.some(ts => isInTimeWindow(ts, windowSpec.startMs, windowSpec.endMs)) ||
              (fallbackTs !== null && isInTimeWindow(fallbackTs, windowSpec.startMs, windowSpec.endMs))
          }
          const ts = parseTimestampMs(r.endedAt) ?? parseTimestampMs(r.startedAt)
          if (ts === null) {
            droppedInvalidTimestampRunList++
            return false
          }
          return isInTimeWindow(ts, windowSpec.startMs, windowSpec.endMs)
        })
        : allRuns

      if (anyRequestsOk) requestsSampled = mergedRequests.length
      const selected = values['list-scope'] ? [] : selectRunsForDeepFetch(candidateRuns, maxRuns)
      const runRetros = {}
      const failedRunFetches = []
      let excludedAfterFetch = 0
      const normRepoRoot = repoRoot ? resolve(repoRoot) : null
      for (const r of selected) {
        const hasMissingWs = !Array.isArray(r.workspacePaths) || r.workspacePaths.length === 0 || r.workspacePaths.some(p => !existsSync(p))
        const rExtraRepos = (hasMissingWs || r._recoveredFromSessions) && normRepoRoot && existsSync(normRepoRoot)
          ? [...new Set([normRepoRoot, ...effectiveExtraRepos.map(p => resolve(p))])]
          : effectiveExtraRepos
        const rExtra = rExtraRepos.flatMap(p => ['--extra-repo', p])
        const rr = callInsighter(runner, ['retro', '--type', 'run', '--run', r.runId, '--detail', 'compact', '--format', 'json', '--lang', 'zh', ...rExtra], { timeout: 30_000 })
        if (rr.ok && isValidRunReport(rr.data, r.runId)) {
          if (windowSpec.strictFilter) {
            const authTs = parseTimestampMs(rr.data.subject?.endedAt) ??
              parseTimestampMs(rr.data.subject?.startedAt) ??
              parseTimestampMs(r.endedAt) ??
              parseTimestampMs(r.startedAt)
            if (authTs === null) {
              excludedAfterFetch++
              droppedInvalidTimestampRunList++
              continue
            }
            if (!isInTimeWindow(authTs, windowSpec.startMs, windowSpec.endMs)) {
              excludedAfterFetch++
              continue
            }
          }
          runRetros[r.runId] = rr.data
        } else {
          const errDetail = !rr.ok ? (rr.error || 'unknown') : `subject.id=${rr.data?.subject?.id || 'missing'}`
          failedRunFetches.push({ runId: r.runId, error: errDetail })
        }
      }
      const hasSessionCandidates = selected.some(r => String(r.runId).startsWith('session:')) || mergedSessions.length > 0
      for (const [rid, report] of Object.entries(runRetros)) {
        const isOrcaRun = !String(rid).startsWith('session:')
        const topCount = Array.isArray(report.breakdowns?.topSessions) ? report.breakdowns.topSessions.length : 0
        const needLoops = needsLoopDetail(report)
        const needDispatches = isOrcaRun && hasSessionCandidates && (
          Number(report.facts?.sessionCount || 0) > topCount ||
          Number(report.facts?.dispatchCount || 0) > topCount
        )
        if (needLoops || needDispatches) {
          enrichRunReportFromDetail(runner, rid, report, { needLoops, needDispatches })
        }
      }
      if (selected.length > 0 && failedRunFetches.length === selected.length) {
        const sampleErrs = failedRunFetches.slice(0, 3).map(f => `${f.runId}(${f.error})`).join('; ')
        throw new Error(`选中的 ${selected.length} 个 Run 全部深拉失败: ${sampleErrs}`)
      }
      failedRunFetchIds = failedRunFetches.map(f => f.runId)
      runsSelected = selected.length
      runsTotal = Math.max(0, candidateRuns.length - excludedAfterFetch)
      runsTruncated = !values['list-scope'] && candidateRuns.length > selected.length

      bundle = {
        catalog,
        runs: { runs: candidateRuns },
        sessions: { items: mergedSessions },
        ...(anyRequestsOk ? { requests: mergedRequests } : {}),
        scopeRetro: scopeRetroData,
        runRetros
      }
    }
  }

  const allEvalRoots = [...new Set([...repoRoots, ...extraRepos].filter(Boolean).map(p => resolve(p)))]
  const projectLabelsList = projectMetas.length > 1
    ? projectMetas.map(p => p.name || p.id || basename(p.path || 'unknown'))
    : [projectMeta?.name || projectFilters[0] || (values.worktree ? basename(resolve(values.worktree)) : (values.run || 'all'))]
  const projectLabel = projectLabelsList.length > 1 ? `multi-${projectLabelsList.length}` : projectLabelsList[0]

  const evSinceMs = windowSpec.startMs
  const evUntilMs = windowSpec.endMs
  const localEvidence = loadLocalJskEvidence(allEvalRoots, { sinceMs: evSinceMs, untilMs: evUntilMs })
  const reportTimeLocks = allEvalRoots.map(loadSkillsLock).filter(Boolean)
  const skillsLock = reportTimeLocks[0] || loadSkillsLock(repoRoot)
  const gitSummary = fetchGitWindowSummary(allEvalRoots, { sinceMs: evSinceMs, untilMs: evUntilMs })
  const gitDeliveries = discoverGitDeliveries(allEvalRoots, { sinceMs: evSinceMs, untilMs: evUntilMs })
  const ghSummary = fetchGhPrSummaryMulti(allEvalRoots, { noGh: Boolean(values['no-gh']), sinceMs: evSinceMs, untilMs: evUntilMs })

  const outDir = values.out ? resolve(values.out) : defaultOutDir(projectLabel)
  const ledgerDir = values['ledger-dir'] ? resolve(values['ledger-dir']) : outDir
  const ledgerPath = join(ledgerDir, 'ledger.jsonl')
  let priorLedgerEntries = []
  try {
    priorLedgerEntries = readJsonlLines(ledgerPath, { strict: true })
  } catch (err) {
    if (!values['no-ledger']) throw err
    sourceErrors.push(`corrupt_ledger_skipped_readonly:${err?.message || err}`)
  }

  const target = {
    scope: values.run ? 'run' : values.worktree ? 'worktree' : 'project',
    project: projectLabel,
    projects: projectLabelsList,
    projectScopeAll: projectFilters.includes('all'),
    projectId: projectMeta?.id || null,
    worktree: values.worktree ? resolve(values.worktree) : null,
    runId: values.run || null,
    range: windowSpec.label,
    windowLabel: windowSpec.label,
    windowStart: windowSpec.startIso,
    windowEnd: windowSpec.endIso,
    sinceHours: windowSpec.sinceHours,
    untilHours: windowSpec.untilHours,
    extraRepos
  }

  const evaluation = evaluateFromBundle({
    bundle,
    target,
    repoRoot,
    repoRoots: allEvalRoots,
    localEvidence,
    skillsLock,
    reportTimeLocks,
    gitSummary,
    gitDeliveries,
    ghSummary,
    priorLedgerEntries,
    worktreeDeleted,
    runsTotal,
    runsSelected,
    runsTruncated,
    failedRunFetchIds,
    droppedInvalidTimestampRunList,
    orcaSourcePartial,
    sessionsTruncated,
    sessionsSampled,
    sessionsTotal,
    requestsTruncated,
    requestsSampled,
    requestsTotal,
    sourceErrors,
    windowBounds: windowSpec,
    annotations: cliAnnotations,
    snapshotAt,
    timezone: values.timezone || null,
    scopeKind: values['scope-kind'] || null,
    selectedIds,
    gapMs,
    timelineMode: values['timeline-mode'] || 'window',
    alertPolicy,
    nowIso: snapshotAt,
    includeFactSet: htmlRequested
  })
  const { factSet: htmlFactSet, ...publicEvaluation } = evaluation

  if (values['list-scope']) {
    const scopeList = buildScopeListOutput(publicEvaluation)
    if (values.json) {
      console.log(JSON.stringify(scopeList, null, 2))
    } else {
      console.log(`[jsk-retro v2] scope=${scopeList.scopeKind} items=${scopeList.items.length} snapshot=${scopeList.snapshotAt}`)
      for (const it of scopeList.items) {
        console.log(`- ${it.shortLabel} (${it.repo || '—'}) ${it.name} | sessions=${it.sessionCount} req=${it.requestCount} cost=${it.estimatedCostUsd === null ? '未知' : `$${it.estimatedCostUsd.toFixed(2)}`}`)
      }
      console.log(`preview: sessions=${scopeList.previewSummary.sessionCount} req=${scopeList.previewSummary.requestCount} deliveries=${scopeList.previewSummary.deliveryCount} addedTokens=${scopeList.previewSummary.addedTokens ?? '未知'} cost=${scopeList.previewSummary.estimatedCostUsd === null ? '未知' : `$${scopeList.previewSummary.estimatedCostUsd.toFixed(2)}`}`)
    }
    process.exitCode = 0
    return
  }

  const paths = { ledger: null, report: null, html: null }
  if (!values['no-ledger']) {
    upsertLedgerV2(ledgerPath, buildLedgerEntry(publicEvaluation))
    paths.ledger = ledgerPath
  }

  const reportsDir = join(outDir, 'reports')
  const dateTag = publicEvaluation.generatedAt.slice(0, 10)
  const scopeSlug = slugify(values.run || (values.worktree ? `${basename(resolve(values.worktree))}-${windowSpec.label || 'wt'}` : (windowSpec.label || 'scope')))
  const wantReport = Boolean(values.report || values['always-report'] || (!values['no-ledger'] && publicEvaluation.alert.triggered))
  if (wantReport) {
    paths.report = join(reportsDir, `${dateTag}-${scopeSlug}-${publicEvaluation.scopeHash}.md`)
    writeFileAtomic(paths.report, renderEvaluationMarkdown(publicEvaluation))
  }

  if (htmlRequested) {
    const rendererPath = join(dirname(fileURLToPath(import.meta.url)), 'render-html.mjs')
    if (!existsSync(rendererPath)) {
      throw new Error(`未找到 HTML 渲染器 (${rendererPath})，Stage 3 render-html.mjs 尚未安装`)
    }
    const mod = await import(pathToFileURL(rendererPath).href)
    if (typeof mod.renderHtmlReport !== 'function') {
      throw new Error('render-html.mjs 缺少 renderHtmlReport(reportPayload) 导出')
    }
    const fullPayload = { ...publicEvaluation, paths, ...(htmlFactSet ? { factSet: htmlFactSet } : {}) }
    const html = await mod.renderHtmlReport(fullPayload)
    paths.html = explicitHtmlPath ? resolve(explicitHtmlPath) : join(reportsDir, `${dateTag}-${scopeSlug}-${publicEvaluation.scopeHash}.html`)
    writeFileAtomic(paths.html, html)
  }

  if (values.json) {
    console.log(JSON.stringify({ ...publicEvaluation, paths }, null, 2))
  } else {
    console.log(formatCompactSummary(publicEvaluation, paths))
  }
  process.exitCode = publicEvaluation.alert.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(err => {
    console.error(err.message || String(err))
    process.exitCode = 1
  })
}
