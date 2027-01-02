#!/usr/bin/env node
/**
 * Deterministic Flow Health Evaluation Collector & CLI for /jsk-retro.
 * Reads orca-insighter telemetry (auto-discovered CLI or --bundle JSON),
 * local git / jsk-sessions / events.jsonl / skills-lock.json, and optional
 * 1-call `gh pr list` enrichment; scores via score-engine.mjs, appends
 * compact ledger history, and exits 0 (healthy) / 2 (alert) / 1 (error).
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { aggregateEvaluation, FLAGSHIP_MODEL_RE, FORMULA_VERSION, renderMarkdownReport } from './score-engine.mjs'

const RANGE_MS = {
  today: 24 * 3600_000,
  '24h': 24 * 3600_000,
  yesterday: 48 * 3600_000,
  '7d': 7 * 86400_000,
  '30d': 30 * 86400_000,
  all: null
}

function parseNonNegNumber(raw, flagName) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error(`${flagName} 必须为非负数值`)
  const n = Number(s)
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flagName} 必须为非负数值: ${raw}`)
  return n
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
    // Leave margin for clock/bucketing boundaries when fetching upstream range before local [startMs, endMs) trim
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
    strictFilter: false
  }
}

function sha256(str) {
  return createHash('sha256').update(String(str)).digest('hex')
}

function slugify(str) {
  return String(str || 'unknown').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'unknown'
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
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

function callInsighter(runner, args, { cwd, timeout = 30_000 } = {}) {
  return runJson(runner.bin, [...runner.prefix, ...args], { cwd, timeout })
}

function gitCommonDir(repoPath) {
  if (!repoPath || !existsSync(repoPath)) return null
  const r = runCmd('git', ['rev-parse', '--git-common-dir'], { cwd: repoPath, timeout: 2000 })
  return r.ok && r.stdout.trim() ? resolve(repoPath, r.stdout.trim()) : null
}

function loadSkillsLock(repoRoot) {
  if (!repoRoot || !existsSync(repoRoot)) return null
  const lock = readJsonSafe(join(repoRoot, 'skills-lock.json'))
  if (!lock || typeof lock !== 'object' || !lock.skills) return null
  const tracked = ['jsk-workflow-orca', 'jsk-pr', 'jsk-spec', 'jsk-retro', 'jsk-tidy-workspace']
  const entries = {}
  for (const name of tracked) {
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
    primaryHash,
    skills: entries,
    drift: false
  }
}

function readJsonlLines(file) {
  if (!existsSync(file)) return []
  const out = []
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)
        if (obj && typeof obj === 'object') out.push(obj)
      } catch {}
    }
  } catch {}
  return out
}

function classifyMergeGateEvent(ev) {
  if (!ev || ev.kind !== 'merge_gate') return null
  if (ev.outcome === 'drift') return 'drift'
  if (ev.outcome === 'timeout') return 'timeout'
  if (ev.outcome === 'pass') return 'pass'
  if (ev.outcome === 'pending' || ev.pending === true || ev.hardFail === false) return 'pending'
  if (ev.hardFail === true || ['blocked', 'fail', 'checks_failed', 'conflict'].includes(ev.outcome)) return 'blocked'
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
    mergeGateTimeoutCount: 0
  }
  for (const ev of events) {
    if (ev.kind === 'guard_denied') summary.guardDeniedCount++
    else if (ev.kind === 'handoff') ev.ok ? summary.handoffOkCount++ : summary.handoffFailedCount++
    else if (ev.kind === 'compaction' && ev.mode === 'post') summary.compactionCount++
    else if (ev.kind === 'skill_drift') summary.skillDriftCount++
    else if (ev.kind === 'checkpoint') {
      if (ev.action === 'conflict') summary.checkpointConflicts++
    } else if (ev.kind === 'merge_gate') {
      const cls = classifyMergeGateEvent(ev)
      if (cls === 'drift') summary.mergeGateDriftCount++
      else if (cls === 'blocked') summary.mergeGateBlockedCount++
      else if (cls === 'pending') summary.mergeGatePendingCount++
      else if (cls === 'timeout') summary.mergeGateTimeoutCount++
    }
  }
  return summary
}

function loadLocalJskEvidence(repoRoot, { sinceMs = null, untilMs = null } = {}) {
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
    summary: summarizeJskEvents([])
  }
  if (!repoRoot || !existsSync(repoRoot)) return empty

  const common = gitCommonDir(repoRoot)
  const sessionsDir = common ? join(common, 'jsk-sessions') : join(repoRoot, '.jsk', 'sessions')
  if (!existsSync(sessionsDir)) return { ...empty, sessionsDir }

  const rawEvents = [
    ...readJsonlLines(join(sessionsDir, 'events.jsonl.1')),
    ...readJsonlLines(join(sessionsDir, 'events.jsonl'))
  ]
  const hasWindow = sinceMs !== null || untilMs !== null
  let invalidTimestampEvents = 0
  const events = rawEvents.filter(ev => {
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
  const summary = summarizeJskEvents(events)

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
    summary
  }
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

function fetchGhPrSummary(repoRoot, { noGh = false, sinceMs = null, untilMs = null } = {}) {
  if (noGh || !repoRoot || !existsSync(repoRoot)) return { available: false, prs: [], repo: null, reason: noGh ? 'disabled' : 'no_repo' }
  const repo = detectGithubRepo(repoRoot)
  if (!repo) return { available: false, prs: [], repo: null, reason: 'no_github_remote' }
  const res = runJson('gh', [
    'pr', 'list', '--repo', repo, '--state', 'all', '--limit', '50',
    '--json', 'number,headRefName,state,createdAt,updatedAt,mergedAt,closedAt,reviewDecision,statusCheckRollup'
  ], { cwd: repoRoot, timeout: 10_000 })
  if (!res.ok || !Array.isArray(res.data)) {
    return { available: false, prs: [], repo, reason: res.error || 'gh_failed' }
  }
  const hasWindow = sinceMs !== null || untilMs !== null
  const allPrs = res.data.map(pr => {
    const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : []
    const failedChecks = checks.filter(c => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED'].includes(String(c.conclusion || c.state || '').toUpperCase())).length
    const activityIso = pr.mergedAt || pr.closedAt || pr.updatedAt || pr.createdAt || null
    return {
      number: pr.number,
      headRefName: pr.headRefName || null,
      state: pr.state || null,
      createdAt: pr.createdAt || null,
      updatedAt: pr.updatedAt || null,
      mergedAt: pr.mergedAt || null,
      closedAt: pr.closedAt || null,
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
  return { available: true, prs, repo, totalFetched: allPrs.length, mergedCount, failedCheckPrCount, invalidTimestampPrs, windowFiltered: hasWindow, reason: null }
}

function loadBundle(bundlePath) {
  const full = resolve(bundlePath)
  if (!existsSync(full)) throw new Error(`bundle 路径不存在: ${full}`)
  const isDir = !full.endsWith('.json')
  if (!isDir) {
    const data = readJsonSafe(full)
    if (!data) throw new Error(`bundle JSON 解析失败: ${full}`)
    return data
  }
  const runRetros = {}
  const runsDir = join(full, 'run-retros')
  if (existsSync(runsDir)) {
    for (const f of readdirSync(runsDir)) {
      if (!f.endsWith('.json')) continue
      const parsed = readJsonSafe(join(runsDir, f))
      if (parsed) runRetros[parsed.subject?.id || f.replace(/\.json$/, '')] = parsed
    }
  }
  return {
    catalog: readJsonSafe(join(full, 'catalog.json')),
    runs: readJsonSafe(join(full, 'runs.json')),
    sessions: readJsonSafe(join(full, 'sessions.json')),
    scopeRetro: readJsonSafe(join(full, 'scope-retro.json')),
    runRetros
  }
}

function resolveProjectMeta(catalog, { projectArg, worktreeArg }) {
  const projects = Array.isArray(catalog?.projects) ? catalog.projects : []
  const workspaces = Array.isArray(catalog?.workspaces) ? catalog.workspaces : []

  if (projectArg) {
    const hit = projects.find(p => p.id === projectArg || p.name === projectArg || (p.path && basename(p.path) === projectArg))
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
  // Only promote when parent output is unavailable or uncommitted_only; never overwrite a real exact_worktree/worktree_window zero-commit result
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
  const parentCost = typeof parentReport.facts?.estimatedCostUsd === 'number' && Number.isFinite(parentReport.facts.estimatedCostUsd)
    ? parentReport.facts.estimatedCostUsd
    : null
  const costPer100LinesUsd = parentCost !== null && bestLines > 0
    ? Math.round((parentCost / (bestLines / 100)) * 100) / 100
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
  const eventCount = unitEvents.length
  for (const ev of unitEvents) {
    if (ev.kind === 'guard_denied') guardDeniedCount++
    else if (ev.kind === 'handoff') ev.ok ? handoffOkCount++ : handoffFailedCount++
    else if (ev.kind === 'skill_drift') skillDriftCount++
    else if (ev.kind === 'compaction' && ev.mode === 'post' && ev.role === 'coordinator') coordinatorCompactionCount++
    else if (ev.kind === 'checkpoint') {
      if (ev.action === 'conflict') checkpointConflicts++
    } else if (ev.kind === 'merge_gate') {
      const cls = classifyMergeGateEvent(ev)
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
    eventCount,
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

function buildUnitFromRunRetro(report, runMeta, localEvidence, skillsLock, { worktreeDeleted = false, extraSessionIds = null, codeOutputOverride = null } = {}) {
  const f = report.facts || {}
  const sub = report.subject || {}
  const sids = collectRunSessionIds(report, extraSessionIds, runMeta)
  const coordSids = collectCoordinatorSessionIds(report, runMeta)

  const jsk = aggregateJskForSessions(sids, localEvidence, { runId: sub.id || null, skillsLock })
  // Coordinator compaction fallback from orca-insighter link watermark
  if (jsk.coordinatorCompactionCount === 0) {
    for (const cl of (sub.coordinatorLinks?.length ? sub.coordinatorLinks : [sub.coordinatorLink].filter(Boolean))) {
      if ((cl?.compactionCount || 0) >= 1) jsk.coordinatorCompactionCount += cl.compactionCount
    }
  }

  // Approximate meta coverage from semantic breakdowns (byRole includes non-unknown roles)
  const byRole = report.breakdowns?.byRole || []
  const dispatchTotal = Number(f.dispatchCount || 0)
  const taggedDispatches = byRole
    .filter(r => r.key && !['unknown', 'untagged', 'none', 'other'].includes(String(r.key).toLowerCase()))
    .reduce((s, r) => s + Number(r.dispatches || 0), 0)
  jsk.metaTaggedRatio = dispatchTotal >= 2 ? Math.min(1, taggedDispatches / dispatchTotal) : null

  // Scout flagship spend estimate (only when role === 'scout' and model matches score-engine FLAGSHIP_MODEL_RE)
  const roleModelRows = report.breakdowns?.roleModelMatrix || []
  const scoutFlagshipSpendUsd = roleModelRows
    .filter(r => /scout/i.test(String(r.key || r.label || '')) && FLAGSHIP_MODEL_RE.test(String(r.sublabel || r.label || r.key || '')))
    .reduce((s, r) => s + (typeof r.estimatedCostUsd === 'number' ? r.estimatedCostUsd : 0), 0)

  const ctxSamples = Array.isArray(report.contextSamples) ? report.contextSamples : []
  const maxToolOutputSharePct = ctxSamples.length
    ? Math.max(...ctxSamples.map(c => (typeof c.toolOutputSharePct === 'number' ? c.toolOutputSharePct : -1)))
    : -1
  const overheadSamples = ctxSamples.filter(c =>
    typeof c.initialOverheadPct === 'number' &&
    (typeof c.initialOverheadTokens !== 'number' || c.initialOverheadTokens >= 35_000)
  )
  const maxInitialOverheadPct = overheadSamples.length
    ? Math.max(...overheadSamples.map(c => c.initialOverheadPct))
    : -1

  const bottlenecks = report.breakdowns?.bottlenecks || []
  const topSessions = report.breakdowns?.topSessions || []
  const wallMs = Number(f.wallMs || 0)
  const topBottleneckSharePct = bottlenecks.length && wallMs > 0
    ? (Number(bottlenecks[0].wallMs || 0) / wallMs) * 100
    : null
  const topNodeSharePct = topSessions.length >= 3
    ? Number(topSessions[0].sharePct || 0)
    : (bottlenecks.length >= 3 ? Number(bottlenecks[0].sharePct || 0) : null)

  const linkCounts = sub.linkCounts || {
    exact: Number(runMeta?.exactCount || 0),
    inferred: Number(runMeta?.inferredCount || 0),
    unlinked: Number(runMeta?.unlinkedCount || 0)
  }
  const failedPreflightCount = Number(linkCounts.failedPreflight || sub.linkCoverage?.stateCounts?.failedPreflight || 0)

  const evidence = [sub.id, ...[...sids].slice(0, 2)].filter(Boolean)
  const source = runMeta?.source || (String(sub.id || '').startsWith('session:') ? 'session' : 'orca')
  const isReadOnly = byRole.length > 0 && byRole.every(r => ['reviewer', 'scout'].includes(String(r.key).toLowerCase()))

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

  return {
    id: sub.id,
    label: sub.label || runMeta?.objective || sub.id,
    kind: 'run',
    source,
    isReadOnly,
    evidence,
    metrics: {
      totalTokens: Number(f.totalTokens || 0),
      estimatedCostUsd: typeof f.estimatedCostUsd === 'number' ? f.estimatedCostUsd : null,
      costCoveragePct: typeof f.costCoveragePct === 'number' ? f.costCoveragePct : null,
      wallMs,
      llmMs: Number(f.llmMs || 0),
      toolMs: Number(f.toolMs || 0),
      waitMs: Number(f.waitMs || 0),
      waitBreakdown: f.waitBreakdown || null,
      sessionCount: Number(f.sessionCount || sids.size || 1),
      requestCount: Number(f.requestCount || 0),
      taskCount: Number(f.taskCount || 0),
      dispatchCount: dispatchTotal || Number(runMeta?.workerCount || 0),
      subagentCount: Number(f.subagentCount || runMeta?.subagentCount || 0),
      followUpCount: Number(f.followUpCount || 0),
      retryCount: Number(f.retryCount || 0),
      reworkTotal: Number(f.reworkTotal ?? (Number(f.followUpCount || 0) + Number(f.retryCount || 0))),
      maxChainDepth: Number(f.maxChainDepth || 0),
      toolErrorCount: Number(f.toolErrorCount || 0),
      consecutiveToolErrorMax: Number(f.consecutiveToolErrorMax || 0),
      errorSessionCount: Number(f.errorSessionCount || 0),
      abortedCount: Number(f.abortedCount || 0),
      compactionCount: Number(f.compactionCount || 0),
      peakContextUsed: typeof f.peakContextUsed === 'number' ? f.peakContextUsed : null,
      peakContextPct: typeof f.peakContextPct === 'number' ? f.peakContextPct : null,
      cacheHitRate: typeof f.cacheHitRate === 'number' ? f.cacheHitRate : null,
      maxToolOutputSharePct: maxToolOutputSharePct >= 0 ? maxToolOutputSharePct : null,
      maxInitialOverheadPct: maxInitialOverheadPct >= 0 ? maxInitialOverheadPct : null,
      failedPreflightCount,
      parallelismRatio: typeof f.parallelismRatio === 'number' ? f.parallelismRatio : null,
      bottleneckCount: bottlenecks.length,
      topBottleneckSharePct,
      nodeCount: Math.max(topSessions.length, bottlenecks.length),
      topNodeSharePct,
      scoutFlagshipSpendUsd: scoutFlagshipSpendUsd > 0 ? scoutFlagshipSpendUsd : null
    },
    linkCounts,
    coordinatorLink: sub.coordinatorLink || null,
    eventGraphSummary: normalizeEventGraphSummary(report),
    findings: report.findings || [],
    codeOutput: normalizedCodeOutput,
    jsk: { ...jsk, coordinatorSessionCount: coordSids.size }
  }
}

function buildUnitFromStandaloneSession(item, localEvidence, skillsLock) {
  const jsk = aggregateJskForSessions(new Set([item.sessionId]), localEvidence, { runId: null, skillsLock })
  const role = String(item.agentRole || '').toLowerCase()
  return {
    id: `session:${item.sessionId}`,
    label: item.title || item.sessionId,
    kind: 'session',
    source: 'session',
    isReadOnly: role === 'reviewer' || role === 'scout',
    evidence: [item.sessionId],
    metrics: {
      totalTokens: Number(item.totalTokens || 0),
      estimatedCostUsd: typeof item.estimatedCostUsd === 'number' ? item.estimatedCostUsd : null,
      wallMs: Number(item.wallMs || 0),
      llmMs: Number(item.llmMs || 0),
      toolMs: Number(item.toolMs || 0),
      waitMs: Number(item.inTurnWaitMs || 0),
      waitBreakdown: null,
      turnCount: Number(item.turnCount || 0),
      requestCount: Number(item.requestCount || 0),
      sessionCount: 1,
      dispatchCount: 0,
      subagentCount: 0,
      followUpCount: Number(item.followUpCount || 0),
      retryCount: Number(item.retryCount || 0),
      reworkTotal: Number(item.reworkCount ?? (Number(item.followUpCount || 0) + Number(item.retryCount || 0))),
      maxChainDepth: Number(item.maxChainDepth || 0),
      toolErrorCount: Number(item.toolErrorCount || 0),
      consecutiveToolErrorMax: Number(item.consecutiveToolErrorMax || 0),
      errorSessionCount: item.status === 'error' ? 1 : 0,
      abortedCount: Number(item.abortedCount || 0),
      compactionCount: Number(item.compactionCount || 0),
      peakContextUsed: typeof item.peakContextUsed === 'number' ? item.peakContextUsed : null,
      peakContextPct: typeof item.peakContextPct === 'number' ? item.peakContextPct : null,
      cacheHitRate: typeof item.cacheHitRate === 'number' ? item.cacheHitRate : null,
      maxToolOutputSharePct: null,
      maxInitialOverheadPct: null,
      failedPreflightCount: 0,
      parallelismRatio: null
    },
    linkCounts: { exact: 0, inferred: 0, unlinked: 0 },
    coordinatorLink: null,
    eventGraphSummary: null,
    findings: [],
    codeOutput: null,
    jsk
  }
}

export function evaluateFromBundle({
  bundle,
  target,
  repoRoot,
  localEvidence,
  skillsLock,
  gitSummary = null,
  ghSummary,
  priorLedgerEntries,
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
  windowBounds = null
}) {
  const strictWin = Boolean(windowBounds?.strictFilter && (windowBounds.startMs !== null || windowBounds.endMs !== null))
  const runRetrosObj = bundle.runRetros || {}
  const runsIndex = new Map((bundle.runs?.runs || []).map(r => [r.runId, r]))
  const targetRunId = target?.runId || null
  let droppedInvalidTimestampRuns = 0
  const runRetroList = Object.values(runRetrosObj).filter(report => {
    if (!report?.subject?.id) return false
    if (targetRunId && report.subject.id !== targetRunId) return false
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
    return isInTimeWindow(ts, windowBounds.startMs, windowBounds.endMs)
  })
  const rawSessItems = Array.isArray(bundle.sessions?.items) ? bundle.sessions.items : []
  let droppedInvalidTimestampSessions = 0
  const sessItems = strictWin
    ? rawSessItems.filter(item => {
      const ts = parseTimestampMs(item?.endedAt) ?? parseTimestampMs(item?.startedAt)
      if (ts === null) {
        droppedInvalidTimestampSessions++
        return false
      }
      return isInTimeWindow(ts, windowBounds.startMs, windowBounds.endMs)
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
  const explicitRunIdsBySessionId = new Map()
  for (const item of rawSessItems) {
    if (!item?.sessionId) continue
    sessById.set(item.sessionId, item)
    const rids = [...new Set([item.runId, item.worker?.runId, ...(Array.isArray(item.linkRunIds) ? item.linkRunIds : [])].filter(Boolean))]
    if (rids.length > 0) explicitRunIdsBySessionId.set(item.sessionId, new Set(rids))
  }
  const canAssignToOrcaRun = (runId, sid) => {
    const exp = explicitRunIdsBySessionId.get(sid)
    return !exp || exp.size === 0 || exp.has(runId)
  }
  for (const item of rawSessItems) {
    if (!item?.sessionId) continue
    const rids = explicitRunIdsBySessionId.get(item.sessionId)
    if (!rids) continue
    for (const rid of rids) {
      addLinked(rid, item.sessionId)
      for (const cid of item.childSessionIds || []) {
        if (canAssignToOrcaRun(rid, cid)) addLinked(rid, cid)
      }
    }
  }

  // Deduplicate child/coordinator `session:*` runs against parent Orca Runs in the same window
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
    const coordSet = collectCoordinatorSessionIds(report, runMeta)
    orcaCoordByRunId.set(rid, coordSet)
    for (const sid of collectRunSessionIds(report, linkedSessionIdsByRunId.get(rid) || null, runMeta)) {
      registerOrcaSession(rid, sid)
    }
  }

  // Transitive parentSessionId / childSessionIds closure respecting explicit parent Run boundaries
  let closureChanged = true
  while (closureChanged) {
    closureChanged = false
    for (const item of rawSessItems) {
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
      // Disambiguate parent Run: reject explicit conflicts and known disjoint time spans before promotion
      let pool = directRids.length > 0 ? directRids : graphRids
      if (allExplicitRids.size > 0) {
        pool = pool.filter(rid => allExplicitRids.has(rid))
      }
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
  const units = []

  for (const report of orcaRunRetros) {
    const rid = report.subject.id
    const runMeta = runsIndex.get(rid) || null
    const extraSids = orcaOwnedByRunId.get(rid) || null
    for (const sid of collectRunSessionIds(report, extraSids, runMeta)) runSessionIds.add(sid)
    const twins = coordTwinsByRunId.get(rid) || null
    const promotedCode = twins ? mergeTwinCodeOutput(report, twins) : null
    units.push(buildUnitFromRunRetro(report, runMeta, localEvidence, skillsLock, {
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
    units.push(buildUnitFromRunRetro(sReport, runMeta, localEvidence, skillsLock, {
      worktreeDeleted,
      extraSessionIds: extraSids
    }))
  }

  // Propagate parentSessionId / childSessionIds closure onto runSessionIds for standalone filtering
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
      units.push(buildUnitFromStandaloneSession(item, localEvidence, skillsLock))
    }
  }

  // Coverage computation (single --run never inherits project/bundle-wide linkCoverage)
  const targetReportForCov = targetRunId ? runRetroList[0] || null : null
  const scopeCov = targetRunId
    ? (targetReportForCov?.subject?.linkCoverage || null)
    : (bundle.sessions?.linkCoverage || bundle.scopeRetro?.subject?.linkCoverage || null)
  const exactSum = units.reduce((s, u) => s + Number(u.linkCounts?.exact || 0), 0)
  const infSum = units.reduce((s, u) => s + Number(u.linkCounts?.inferred || 0), 0)
  const unlSum = units.reduce((s, u) => s + Number(u.linkCounts?.unlinked || 0), 0)
  const ambSum = units.reduce((s, u) => s + Number(u.linkCounts?.ambiguous || 0), 0)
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

  const runUnits = units.filter(u => u.kind === 'run')
  const codeAvailCount = runUnits.filter(u => u.codeOutput && u.codeOutput.attribution && u.codeOutput.attribution !== 'unavailable').length

  const egCov = {
    inboxAvailable: orcaRunRetros.length ? orcaRunRetros.every(r => r.eventGraphSummary?.coverage?.inboxAvailable !== false) : true,
    hasLegacyV6Files: activeRunRetros.some(r => Boolean(r.eventGraphSummary?.coverage?.hasLegacyV6Files)),
    truncated: activeRunRetros.some(r => isEventGraphTruncated(r))
  }

  const costCovs = activeRunRetros.map(r => r.facts?.costCoveragePct).filter(v => typeof v === 'number')
  let avgCostCov = costCovs.length
    ? costCovs.reduce((s, v) => s + v, 0) / costCovs.length
    : null
  if (avgCostCov === null && sessItems.length) {
    const priced = sessItems.filter(s => typeof s.estimatedCostUsd === 'number').length
    avgCostCov = (priced / sessItems.length) * 100
  }
  if (avgCostCov === null && !strictWin && typeof bundle.scopeRetro?.facts?.costCoveragePct === 'number') {
    avgCostCov = bundle.scopeRetro.facts.costCoveragePct
  }

  const invalidTimestampDrops = {
    runs: Math.max(droppedInvalidTimestampRuns, droppedInvalidTimestampRunList),
    sessions: droppedInvalidTimestampSessions,
    events: Number(localEvidence.invalidTimestampEvents || 0),
    prs: Number(ghSummary?.invalidTimestampPrs || 0)
  }

  const computedOrcaStatus = scopeCov?.orcaSourceStatus ||
    (orcaSourcePartial ? 'partial' : (runRetroList.length || sessItems.length ? 'available' : 'unavailable'))

  const coverageInput = {
    orcaSourceStatus: orcaSourcePartial && computedOrcaStatus === 'available' ? 'partial' : computedOrcaStatus,
    exactLinkRatio,
    costCoveragePct: avgCostCov,
    hasJskEvents: localEvidence.hasEvents,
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
    worktreeDeleted
  }

  const jskSummary = targetRunId
    ? summarizeJskEvents(collectUnitJskEvents(runSessionIds, localEvidence, targetRunId))
    : localEvidence.summary

  return aggregateEvaluation({
    target,
    units,
    priorLedgerEntries,
    coverageInput,
    skillsLock,
    gitSummary: gitSummary?.available ? gitSummary : null,
    ghSummary: ghSummary?.available
      ? {
        available: true,
        repo: ghSummary.repo,
        prCount: ghSummary.prs.length,
        mergedCount: ghSummary.mergedCount ?? ghSummary.prs.filter(p => p.state === 'MERGED' || Boolean(p.mergedAt)).length,
        failedCheckPrCount: ghSummary.failedCheckPrCount ?? ghSummary.prs.filter(p => p.failedChecks > 0).length,
        windowFiltered: Boolean(ghSummary.windowFiltered),
        prs: ghSummary.prs.slice(0, 10)
      }
      : null,
    jskSummary
  })
}

function defaultOutDir(projectSlug) {
  return join(homedir(), '.agent-kit', 'eval', slugify(projectSlug))
}

function buildLedgerEntry(ev) {
  // shortcut: ledger persists rawMetrics + formulaVersion; add recompute CLI only when formulaVersion bumps to 2.0.0
  return {
    ts: ev.generatedAt,
    formulaVersion: ev.formulaVersion,
    target: ev.target,
    windowLabel: ev.target?.windowLabel || ev.target?.range || null,
    windowStart: ev.target?.windowStart || null,
    windowEnd: ev.target?.windowEnd || null,
    skillsLockHash: ev.skillsLock?.primaryHash || null,
    primaryScore: ev.primaryScore,
    flowScore: ev.flowCohort.score,
    flowCount: ev.flowCohort.count,
    flowP25: ev.flowCohort.p25Score,
    flowMin: ev.flowCohort.minScore,
    standaloneScore: ev.standaloneCohort.score,
    standaloneCount: ev.standaloneCohort.count,
    excludedTrivialCount: ev.excludedTrivialCount,
    confidenceLevel: ev.confidence.level,
    confidenceScore: ev.confidence.score,
    alertTriggered: ev.alert.triggered,
    alertReasons: ev.alert.reasons,
    anomalyCodes: ev.anomalies.map(a => a.code),
    unitMetrics: ev.units.slice(0, 30).map(u => ({
      id: u.id,
      cohort: u.cohort,
      score: u.score,
      dimensions: u.dimensions,
      rawMetrics: u.rawMetrics
    }))
  }
}

function formatCompactSummary(ev, reportPath, ledgerPath) {
  const fmt = v => (v === null || v === undefined ? 'N/A' : String(v))
  const winLine = ev.target?.windowStart || ev.target?.windowEnd
    ? `时间窗: ${ev.target.windowLabel || ev.target.range || 'custom'} [${ev.target.windowStart || '—'}, ${ev.target.windowEnd || '—'})`
    : null
  const lines = [
    `[jsk-retro] ${ev.alert.triggered ? 'ALERT (exit 2)' : 'HEALTHY (exit 0)'} · v${ev.formulaVersion} · 置信度 ${ev.confidence.level} (${ev.confidence.score})`,
    ...(winLine ? [winLine] : []),
    `主分: ${fmt(ev.primaryScore)} | 编排 Run (${ev.flowCohort.count}): ${fmt(ev.flowCohort.score)} (P25=${fmt(ev.flowCohort.p25Score)}, min=${fmt(ev.flowCohort.minScore)}) | 独立会话 (${ev.standaloneCohort.count}): ${fmt(ev.standaloneCohort.score)} | 轻问答过滤: ${ev.excludedTrivialCount}`,
    ev.trend.rollingBaseline !== null
      ? `趋势: ${ev.trend.deltaVsBaseline >= 0 ? '+' : ''}${ev.trend.deltaVsBaseline} vs 基线 ${ev.trend.rollingBaseline} (前 ${ev.trend.priorEntryCount} 期)`
      : '趋势: 首次基线',
    ev.anomalies.length
      ? `异常 (${ev.anomalies.length}): ${ev.anomalies.slice(0, 5).map(a => `[${a.severity}] ${a.code}(${a.count}${a.recurrence >= 2 ? `,复发${a.recurrence}x` : ''})`).join(', ')}`
      : '异常: 无',
    ev.positiveEndorsements.length
      ? `正向背书: ${ev.positiveEndorsements.slice(0, 4).map(e => `${e.title}(${e.count}x)`).join(', ')}`
      : '正向背书: 暂无'
  ]
  if (ledgerPath) lines.push(`账本: ${ledgerPath}`)
  if (reportPath) lines.push(`报告: ${reportPath}`)
  return lines.join('\n')
}

function main() {
  const rawArgs = process.argv.slice(2)
  if (!rawArgs.length || rawArgs.includes('--help') || rawArgs.includes('-h')) {
    console.log([
      'eval-flow.mjs (--project NAME|ID | --worktree PATH | --run RUN_ID) [options]',
      '  --range PRESET         today|24h|yesterday|7d|30d|all (默认 7d，与 --since-hours 互斥)',
      '  --since-hours H        精确滑动窗起点：距今 H 小时（含，如 24 或 48）',
      '  --until-hours H        精确滑动窗终点：距今 H 小时（不含，默认 0，须小于 --since-hours）',
      '  --max-runs N           范围模式最多深拉 Run 数 (默认 15)',
      '  --extra-repo PATH      透传外部仓路径给 orca-insighter (可重复)',
      '  --insighter-bin PATH   显式指定 orca-insighter CLI',
      '  --bundle PATH          离线 JSON 文件或目录（MCP 导出回退）',
      '  --out DIR              产物目录（默认 ~/.agent-kit/eval/<project>）',
      '  --no-ledger            不追加 ledger.jsonl',
      '  --no-gh                跳过只读 gh pr list 增强',
      '  --report               强制写 Markdown 报告',
      '  --always-report        同 --report（定时周报别名）',
      '  --json                 输出结构化 JSON（退出码仍按 0/2/1）'
    ].join('\n'))
    return
  }

  const { values } = parseArgs({
    args: rawArgs,
    allowPositionals: false,
    options: {
      project: { type: 'string' },
      worktree: { type: 'string' },
      run: { type: 'string' },
      range: { type: 'string' },
      'since-hours': { type: 'string' },
      'until-hours': { type: 'string' },
      'max-runs': { type: 'string' },
      'extra-repo': { type: 'string', multiple: true },
      'insighter-bin': { type: 'string' },
      bundle: { type: 'string' },
      out: { type: 'string' },
      'no-ledger': { type: 'boolean' },
      'no-gh': { type: 'boolean' },
      report: { type: 'boolean' },
      'always-report': { type: 'boolean' },
      json: { type: 'boolean' }
    }
  })

  if (!values.project && !values.worktree && !values.run) {
    throw new Error('请至少指定 --project、--worktree 或 --run 之一')
  }
  const nowMs = Date.now()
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

  const extraRepos = (values['extra-repo'] || []).map(p => resolve(p))
  let worktreeDeleted = false
  let bundle = null
  let projectMeta = null
  let repoRoot = null
  let runsTotal = null
  let runsSelected = null
  let runsTruncated = false
  let failedRunFetchIds = []
  let droppedInvalidTimestampRunList = 0
  let orcaSourcePartial = false
  let sessionsTruncated = false
  let sessionsSampled = null
  let sessionsTotal = null

  const isWeakCodeOutput = co =>
    !co ||
    co.attribution === 'unavailable' ||
    co.attribution === 'uncommitted_only' ||
    (Number(co.filesChanged || 0) === 0 && Number(co.commitsCount || 0) === 0)

  if (values.bundle) {
    bundle = loadBundle(values.bundle)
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

    projectMeta = resolveProjectMeta(bundle.catalog, { projectArg: values.project, worktreeArg: values.worktree })
    if (values.worktree && !existsSync(values.worktree)) worktreeDeleted = true
    repoRoot = projectMeta?.path || (values.worktree && existsSync(values.worktree) ? resolve(values.worktree) : null)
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
        if (!repoRoot && inferred.repoRoot) repoRoot = inferred.repoRoot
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
    projectMeta = resolveProjectMeta(catalog, { projectArg: values.project, worktreeArg: values.worktree })
    if (values.worktree && !existsSync(values.worktree)) worktreeDeleted = true
    repoRoot = projectMeta?.path || (values.worktree && existsSync(values.worktree) ? resolve(values.worktree) : null)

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
        if (!repoRoot && inferred.repoRoot) repoRoot = inferred.repoRoot
      }
      const hasMissingWs = worktreeDeleted || (wsPaths.length > 0 && wsPaths.some(p => !existsSync(p)))
      if (wsPaths.length > 0 && wsPaths.every(p => !existsSync(p))) worktreeDeleted = true
      // Deleted-worktree fallback: retry once merging inferred main repo + all --extra-repo (deduplicated) before degrading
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
      const scopeFlags = values.worktree
        ? ['--scope', 'workspace', '--workspace', resolve(values.worktree)]
        : ['--scope', 'project', '--project', projectMeta?.id || values.project]
      const upstreamRange = windowSpec.upstreamRange

      const runsRes = callInsighter(runner, ['runs', ...scopeFlags, '--range', upstreamRange, '--limit', '200', '--json'], { timeout: 25_000 })
      const sessRes = callInsighter(runner, ['sessions', ...scopeFlags, '--range', upstreamRange, '--limit', '100', '--json'], { timeout: 25_000 })
      const scopeRes = windowSpec.mode === 'sliding'
        ? { ok: false, data: null, error: 'skipped_for_sliding_window' }
        : callInsighter(runner, ['retro', '--type', 'scope', ...scopeFlags, '--range', upstreamRange, '--detail', 'compact', '--format', 'json', '--lang', 'zh', ...extraArgs], { timeout: 30_000 })

      if (!runsRes.ok && !sessRes.ok && !scopeRes.ok) {
        throw new Error(`orca-insighter 采集全部失败: runs=${runsRes.error}; sessions=${sessRes.error}; scope=${scopeRes.error}`)
      }
      if (!runsRes.ok || !sessRes.ok) orcaSourcePartial = true

      // Merge yesterday sessions when sliding window looks back >12h and upstream 7d sessions hit 100-item cap
      const mergedSessMap = new Map()
      for (const item of (sessRes.ok && Array.isArray(sessRes.data?.items) ? sessRes.data.items : [])) {
        if (item?.sessionId) mergedSessMap.set(item.sessionId, item)
      }
      const upstreamTotalMatched = Number(sessRes.data?.totalMatched || mergedSessMap.size)
      if (
        windowSpec.mode === 'sliding' &&
        windowSpec.untilHours >= 12 &&
        windowSpec.sinceHours <= 72 &&
        upstreamTotalMatched > mergedSessMap.size
      ) {
        const yRes = callInsighter(runner, ['sessions', ...scopeFlags, '--range', 'yesterday', '--limit', '100', '--json'], { timeout: 25_000 })
        if (yRes.ok && Array.isArray(yRes.data?.items)) {
          for (const item of yRes.data.items) {
            if (item?.sessionId && !mergedSessMap.has(item.sessionId)) mergedSessMap.set(item.sessionId, item)
          }
        }
      }
      const mergedSessions = [...mergedSessMap.values()]
      if (upstreamTotalMatched > mergedSessions.length) {
        const oldestTs = mergedSessions.reduce((min, s) => {
          const t = parseTimestampMs(s.endedAt) ?? parseTimestampMs(s.startedAt)
          return t !== null && t < min ? t : min
        }, Infinity)
        if (!windowSpec.strictFilter || windowSpec.startMs === null || oldestTs > windowSpec.startMs) {
          sessionsTruncated = true
          sessionsSampled = mergedSessions.length
          sessionsTotal = upstreamTotalMatched
        }
      }

      // Recover Orca runs dropped from `runs --scope project` when deleted worktrees left workspacePaths empty
      const runMap = new Map()
      for (const r of (runsRes.ok && Array.isArray(runsRes.data?.runs) ? runsRes.data.runs : [])) {
        if (r?.runId) runMap.set(r.runId, r)
      }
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

      const selected = selectRunsForDeepFetch(candidateRuns, maxRuns)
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
      runsTruncated = candidateRuns.length > selected.length

      bundle = {
        catalog,
        runs: { ...(runsRes.ok ? runsRes.data : {}), runs: candidateRuns },
        sessions: { ...(sessRes.ok ? sessRes.data : {}), items: mergedSessions },
        scopeRetro: scopeRes.ok ? scopeRes.data : null,
        runRetros
      }
    }
  }

  const projectLabel = projectMeta?.name || values.project || (values.worktree ? basename(resolve(values.worktree)) : (values.run || 'unknown'))
  const evSinceMs = windowSpec.startMs
  const evUntilMs = windowSpec.mode === 'sliding' || windowSpec.label === 'yesterday' ? windowSpec.endMs : null
  const localEvidence = loadLocalJskEvidence(repoRoot, { sinceMs: evSinceMs, untilMs: evUntilMs })
  const skillsLock = loadSkillsLock(repoRoot)
  const gitSummary = fetchGitWindowSummary([repoRoot, ...extraRepos], { sinceMs: evSinceMs, untilMs: evUntilMs })
  const ghSummary = fetchGhPrSummary(repoRoot, { noGh: Boolean(values['no-gh']), sinceMs: evSinceMs, untilMs: evUntilMs })

  const outDir = values.out ? resolve(values.out) : defaultOutDir(projectLabel)
  const ledgerPath = join(outDir, 'ledger.jsonl')
  const priorLedgerEntries = readJsonlLines(ledgerPath)

  const target = {
    scope: values.run ? 'run' : values.worktree ? 'worktree' : 'project',
    project: projectLabel,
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
    localEvidence,
    skillsLock,
    gitSummary,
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
    windowBounds: windowSpec
  })

  let writtenLedger = null
  let writtenReport = null
  if (!values['no-ledger']) {
    mkdirSync(outDir, { recursive: true })
    appendFileSync(ledgerPath, JSON.stringify(buildLedgerEntry(evaluation)) + '\n', 'utf8')
    writtenLedger = ledgerPath
  }

  const wantReport = Boolean(values.report || values['always-report'] || (!values['no-ledger'] && evaluation.alert.triggered))
  if (wantReport) {
    const reportsDir = join(outDir, 'reports')
    mkdirSync(reportsDir, { recursive: true })
    const dateTag = evaluation.generatedAt.slice(0, 10)
    const scopeSlug = slugify(values.run || (values.worktree ? `${basename(resolve(values.worktree))}-${windowSpec.label || 'wt'}` : (windowSpec.label || 'scope')))
    writtenReport = join(reportsDir, `${dateTag}-${scopeSlug}.md`)
    writeFileSync(writtenReport, renderMarkdownReport(evaluation), 'utf8')
  }

  if (values.json) {
    console.log(JSON.stringify({ ...evaluation, paths: { ledger: writtenLedger, report: writtenReport } }, null, 2))
  } else {
    console.log(formatCompactSummary(evaluation, writtenReport, writtenLedger))
  }
  process.exitCode = evaluation.alert.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main()
  } catch (err) {
    console.error(err.message || String(err))
    process.exitCode = 1
  }
}
