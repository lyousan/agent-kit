#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const HOOK_PATH = fileURLToPath(import.meta.url)
const SKILL_LOCK_IGNORED_RE = /(^|[/\\])(?:metadata\.json|\.git|__pycache__|__pypackages__)(?:[/\\]|$)/

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 500 })
  return res.status === 0 ? res.stdout.trim() || null : null
}

export function pointerDir(cwd) {
  const baseDir = resolve(cwd || process.cwd())
  const commonDir = git(baseDir, 'rev-parse', '--git-common-dir')
  return commonDir ? join(resolve(baseDir, commonDir), 'jsk-sessions') : join(baseDir, '.jsk', 'sessions')
}

function sessionKey(sessionId) {
  return createHash('sha256').update(sessionId).digest('hex')
}

function pointerPath(cwd, sessionId) {
  return join(pointerDir(cwd), sessionKey(sessionId))
}

function metaPath(cwd, sessionId) {
  return `${pointerPath(cwd, sessionId)}.meta.json`
}

function lastFirePath(cwd, client = 'unknown') {
  return join(pointerDir(cwd), `last-fire-${client}.json`)
}

export function eventsPath(cwd) {
  return join(pointerDir(cwd), 'events.jsonl')
}

function appendJskEvent(cwd, entry) {
  if (process.env.JSK_HOOK_NO_RECORD === '1') return
  try {
    const targetCwd = cwd || process.cwd()
    const file = eventsPath(targetCwd)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    try {
      if (statSync(file).size >= 2 * 1024 * 1024) renameSync(file, `${file}.1`)
    } catch {}
    const ver = resolveSkillVersion(targetCwd, entry)
    appendFileSync(file, JSON.stringify({
      ts: new Date().toISOString(),
      ...entry,
      skillHash: ver.skillHash,
      sessionLoadedHash: ver.sessionLoadedHash ?? null,
      skillsLockPath: ver.skillsLockPath,
      skillVersionSource: ver.skillVersionSource
    }) + '\n', { mode: 0o600 })
  } catch {}
}

function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, content, { mode: 0o600 })
  renameSync(tmp, file)
}

function envSessionId(env = process.env, { doctor = false } = {}) {
  if (env.ORCA_ACP_DIRECT_MCP_AGENT === 'antigravity') {
    if (env.ANTIGRAVITY_CONVERSATION_ID) return env.ANTIGRAVITY_CONVERSATION_ID
    if (doctor) return null
    throw new Error('Agy MCP 缺少 ANTIGRAVITY_CONVERSATION_ID，请用内置 run_command 执行 bind / unbind / handoff，勿用 MCP run_checks。')
  }
  return env.CODEX_SESSION_ID || env.CODEX_THREAD_ID || env.ANTIGRAVITY_CONVERSATION_ID ||
    env.PI_SESSION_ID || env.ORCA_AGENT_SESSION_ID || env.JSK_SESSION_ID || null
}

export function bindTarget(cwd, target, sessionId = envSessionId(), { role, skillHash: explicitSkillHash, sessionLoadedHash } = {}) {
  if (!sessionId) return { bound: false, reason: '缺少会话环境变量，压缩后可手动恢复' }
  const clean = String(target || '').trim()
  if (!clean || /[\r\n]/.test(clean)) throw new Error('绑定目标必须为非空单行标识（如 #1238）')
  const file = pointerPath(cwd, sessionId)
  writeAtomic(file, clean + '\n')
  const cleanRole = role ? String(role).trim().toLowerCase() : null
  if (cleanRole && !/^[a-z][a-z0-9_-]*$/.test(cleanRole)) throw new Error(`无效角色标识：${role}`)
  const ver = resolveSkillVersion(cwd, { skillHash: explicitSkillHash, sessionLoadedHash })
  const meta = readMeta(cwd, sessionId)
  writeMeta(cwd, sessionId, {
    ...meta,
    ...(cleanRole ? { role: cleanRole } : {}),
    skillHash: ver.skillHash,
    sessionLoadedHash: ver.sessionLoadedHash,
    skillsLockPath: ver.skillsLockPath,
    skillVersionSource: ver.skillVersionSource
  })
  appendJskEvent(cwd, {
    kind: 'bind',
    sessionKey: sessionKey(sessionId),
    bound: clean,
    ...(cleanRole ? { role: cleanRole } : {}),
    ...ver
  })
  return { bound: true, target: clean, ...(cleanRole ? { role: cleanRole } : {}), ...ver, file }
}

export function unbindTarget(cwd, sessionId = envSessionId()) {
  if (!sessionId) return { unbound: false }
  const file = pointerPath(cwd, sessionId)
  rmSync(file, { force: true })
  const meta = readMeta(cwd, sessionId)
  if (process.env.JSK_HOOK_NO_RECORD !== '1' && ('role' in meta || 'compactionCount' in meta)) {
    const { role: _role, compactionCount: _compactionCount, ...rest } = meta
    if (Object.keys(rest).length) writeMeta(cwd, sessionId, rest)
    else rmSync(metaPath(cwd, sessionId), { force: true })
  }
  return { unbound: true, file }
}

function readBound(cwd, sessionId) {
  if (!cwd || !sessionId) return null
  const file = pointerPath(cwd, sessionId)
  try {
    return readFileSync(file, 'utf8').trim() || null
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

// Only a completed handoff proves a binding was meant to be removed. A bare
// pointer may still be an active checkpoint summary in another worktree.
function cleanHandedOffPointers(dir, sessionId) {
  if (process.env.JSK_HOOK_NO_RECORD === '1') return 0
  const current = sessionId && sessionKey(sessionId)
  const cutoff = Date.now() - 7 * 86400000
  let count = 0
  let keys
  try {
    keys = readdirSync(dir)
  } catch { return 0 }
  for (const key of keys) {
    if (key === current || !/^[a-f0-9]{64}$/.test(key)) continue
    const file = join(dir, key)
    const meta = file + '.meta.json'
    try {
      const info = lstatSync(meta)
      if (!info.isFile() || info.mtimeMs >= cutoff) continue
      const { handedOffAt, handedOffTo } = JSON.parse(readFileSync(meta, 'utf8'))
      if (typeof handedOffTo !== 'string' || !handedOffTo.trim() || typeof handedOffAt !== 'string') continue
      const ended = Date.parse(handedOffAt)
      if (new Date(ended).toISOString() !== handedOffAt || info.mtimeMs > ended + 1000) continue
      const before = lstatSync(file)
      if (!before.isFile() || !(before.mtimeMs < ended && ended < cutoff)) continue
      // Claim the inode before deleting. Restore a concurrent atomic rebind
      // only if a later writer has not already replaced it.
      const tmp = file + '.cleanup-' + randomBytes(8).toString('hex')
      renameSync(file, tmp)
      if (lstatSync(tmp).ino !== before.ino || lstatSync(meta, { throwIfNoEntry: false })?.ino !== info.ino) {
        try { linkSync(tmp, file) } catch (err) { if (err.code !== 'EEXIST') throw err }
      } else count++
      rmSync(tmp)
    } catch {} // Unknown sessions and inaccessible files are never grounds for deletion.
  }
  return count
}

function readMeta(cwd, sessionId) {
  if (!cwd || !sessionId) return {}
  try {
    const raw = readFileSync(metaPath(cwd, sessionId), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeMeta(cwd, sessionId, meta) {
  if (!cwd || !sessionId || process.env.JSK_HOOK_NO_RECORD === '1') return
  try {
    writeAtomic(metaPath(cwd, sessionId), JSON.stringify(meta) + '\n')
  } catch {}
}

function recordLastFire(cwd, entry) {
  if (process.env.JSK_HOOK_NO_RECORD === '1') return
  try {
    writeAtomic(lastFirePath(cwd || process.cwd(), entry.client || 'unknown'), JSON.stringify({ ts: new Date().toISOString(), cwd, entry: HOOK_PATH, ...entry }) + '\n')
  } catch {}
}

const SKILL_REL = join('.agents', 'skills', 'jsk-workflow-orca')
const RUNNING_DIR = dirname(dirname(HOOK_PATH))

function readSkillLockEntry(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, 'skills-lock.json'), 'utf8'))
    if (lock?.version === 2) return lock.skills?.['jsk-workflow-orca']?.computedHash
  } catch {}
}

export function resolveSkillVersion(cwd, entry = {}, env = process.env) {
  const normLoaded = val => (typeof val === 'string' && val.trim() ? val.trim() : null)
  if (
    entry.skillHash !== undefined &&
    entry.skillsLockPath !== undefined &&
    entry.skillVersionSource !== undefined
  ) {
    const src = entry.skillVersionSource || 'unknown'
    const explicitLoaded = entry.sessionLoadedHash !== undefined
      ? normLoaded(entry.sessionLoadedHash)
      : (src === 'runtime_loaded' ? normLoaded(entry.skillHash) : null)
    return {
      skillHash: entry.skillHash ?? null,
      sessionLoadedHash: src === 'runtime_loaded' ? explicitLoaded : null,
      skillsLockPath: entry.skillsLockPath ?? null,
      skillVersionSource: src
    }
  }
  const baseDir = resolve(cwd || process.cwd())
  const root = git(baseDir, 'rev-parse', '--show-toplevel') || baseDir
  const lockFile = join(root, 'skills-lock.json')
  const lockHash = readSkillLockEntry(root)
  const runtimeLoadedHash = normLoaded(entry.sessionLoadedHash) || normLoaded(env?.JSK_LOADED_SKILL_HASH)
  if (runtimeLoadedHash) {
    return {
      skillHash: runtimeLoadedHash,
      sessionLoadedHash: runtimeLoadedHash,
      skillsLockPath: entry.skillsLockPath !== undefined ? entry.skillsLockPath : (lockHash ? lockFile : null),
      skillVersionSource: entry.skillVersionSource !== undefined ? entry.skillVersionSource : 'runtime_loaded'
    }
  }
  if (entry.skillHash !== undefined) {
    return {
      skillHash: entry.skillHash ?? null,
      sessionLoadedHash: null,
      skillsLockPath: entry.skillsLockPath !== undefined ? entry.skillsLockPath : (lockHash ? lockFile : null),
      skillVersionSource: entry.skillVersionSource !== undefined
        ? entry.skillVersionSource
        : (entry.skillHash ? 'runtime_hash' : 'unknown')
    }
  }
  if (lockHash) {
    return {
      skillHash: lockHash,
      sessionLoadedHash: null,
      skillsLockPath: entry.skillsLockPath !== undefined ? entry.skillsLockPath : lockFile,
      skillVersionSource: entry.skillVersionSource !== undefined ? entry.skillVersionSource : 'repo_lock'
    }
  }
  return {
    skillHash: null,
    sessionLoadedHash: null,
    skillsLockPath: entry.skillsLockPath !== undefined ? entry.skillsLockPath : null,
    skillVersionSource: entry.skillVersionSource !== undefined ? entry.skillVersionSource : 'unknown'
  }
}

// skills-lock.json v2 (skills@1.12.2) covers the whole skill, not hook.mjs alone.
function skillHash(skillDir) {
  const files = []
  for (const item of readdirSync(skillDir, { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) continue
    const rel = relative(skillDir, join(item.parentPath, item.name)).split(sep).join('/')
    if (SKILL_LOCK_IGNORED_RE.test(rel)) continue
    if (!item.isFile()) throw new Error('含非普通文件')
    files.push(rel)
  }
  if (!files.includes('SKILL.md')) throw new Error('缺失 SKILL.md')
  if (!files.includes('scripts/hook.mjs')) throw new Error('缺失 scripts/hook.mjs')
  const hash = createHash('sha256')
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  for (const rel of files) {
    let data = readFileSync(join(skillDir, rel))
    if (!data.includes(0) && data.includes('\r\n')) {
      data = Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
    }
    hash.update(`${rel}\0${data.length}\0`).update(data)
  }
  return hash.digest('hex')
}

function inspectSkills(cwd, entry) {
  const root = entry?.root || git(cwd, 'rev-parse', '--show-toplevel') || resolve(cwd)
  const workDir = join(root, SKILL_REL)
  const expected = entry?.expectedHash || readSkillLockEntry(root)
  const installed = RUNNING_DIR.endsWith(sep + SKILL_REL)
  if (!installed && !expected) return { checked: false }
  const warnings = []
  const hashes = new Map()
  function verify(label, dir, lock) {
    try {
      const path = realpathSync(dir)
      if (!hashes.has(path)) hashes.set(path, skillHash(path))
      const hash = hashes.get(path)
      if (!lock) warnings.push(`${label} ${dir} 未检测到 v2 skills-lock.json 哈希`)
      else if (hash !== lock) warnings.push(`${label} ${dir} 与 skills-lock.json 不一致（磁盘 ${hash.slice(0, 12)}，锁 ${String(lock).slice(0, 12)}）`)
      return hash
    } catch (err) {
      warnings.push(`${label} ${dir} ${err.code === 'ENOENT' ? '缺失技能目录' : err.message}`)
    }
  }
  const same = RUNNING_DIR === workDir
  const work = verify(same ? '工作树及实际执行' : '工作树', workDir, expected)
  const actual = !installed ? undefined : same ? work :
    verify('实际执行', RUNNING_DIR, readSkillLockEntry(resolve(RUNNING_DIR, '../../..')))
  if (actual && work && actual !== work) {
    warnings.push(`实际执行 ${HOOK_PATH}（${actual.slice(0, 12)}）与工作树 ${workDir}（${work.slice(0, 12)}）版本不同`)
  }
  return { checked: true, actual, drift: warnings.length ? '⚠️ ' + warnings.join('；') + '。请核对入口并同步技能。' : null }
}

export function checkSkillDrift(cwd, entry) {
  return cwd ? inspectSkills(cwd, entry).drift || null : null
}

export function latestCheckpointStep(transcriptPath) {
  if (!transcriptPath) return null
  let raw
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return null
  }
  let maxStep = null
  for (const line of raw.split('\n')) {
    if (!line.includes('"CHECKPOINT"')) continue
    try {
      const record = JSON.parse(line)
      if (record?.type === 'CHECKPOINT' && Number.isInteger(record.step_index)) {
        if (maxStep === null || record.step_index > maxStep) maxStep = record.step_index
      }
    } catch {}
  }
  return maxStep
}

function parseThresholdEnv(name) {
  const raw = process.env[name]?.trim()
  if (!raw) return null
  const value = Number(raw)
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null
}

function threshold(name, fallback) {
  return parseThresholdEnv(name) ?? fallback
}

function transcriptUsage(path, agy) {
  if (!path) return {}
  let bytes
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return {}
    bytes = stat.size
    const tail = Buffer.alloc(Math.min(bytes, 256 * 1024))
    const fd = openSync(path, 'r')
    let length
    try {
      length = readSync(fd, tail, 0, tail.length, bytes - tail.length)
    } finally {
      closeSync(fd)
    }
    for (const line of tail.toString('utf8', 0, length).split('\n').reverse()) {
      if (!line.includes(agy ? 'PLANNER_RESPONSE' : 'token_count')) continue
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue // The tail may start or end mid-record.
      }
      if (agy) {
        if (record.type !== 'PLANNER_RESPONSE') continue
        const { input_tokens, cache_read_tokens = 0 } = record
        if (Number.isSafeInteger(input_tokens) && input_tokens >= 0 &&
            Number.isSafeInteger(cache_read_tokens) && cache_read_tokens >= 0) {
          return { tokens: input_tokens + cache_read_tokens }
        }
      } else if (record.type === 'event_msg' && record.payload?.type === 'token_count') {
        const info = record.payload.info
        const tokens = info?.last_token_usage?.input_tokens
        if (Number.isSafeInteger(tokens) && tokens >= 0) return { tokens, window: info.model_context_window }
      }
    }
  } catch {}
  return { bytes }
}

const DEFAULT_WATERMARKS = {
  coordinator: { codex: { soft: 140_000, hard: 190_000 }, agy: { soft: 160_000, hard: 240_000 } },
  worker: { codex: { soft: 190_000, hard: 230_000 }, agy: { soft: 260_000, hard: 360_000 } },
  readonly: { codex: { soft: 180_000, hard: 0 }, agy: { soft: 180_000, hard: 0 } }
}
const READ_ONLY_ROLES = new Set(['reviewer', 'scout'])
const HEAD_SCAN_BYTES = 256 * 1024
const TASK_HEADER_RE = /(?:^|\n)(?:={3,}\s*TASK\s*={3,}|TASK\s*:)\s*/i
const LEADING_META_ROLE_RE = /^<!--\s*meta:(?:(?!-->).){0,400}?"role"\s*:\s*"([a-z][a-z0-9_-]*)"/i
const ESCAPED_TASK_META_RE = /(?:^|\\n)(?:={3,}\s*TASK\s*={3,}|TASK\s*:)\s*(?:\\n|\s)*<!--\s*meta:(?:(?!-->).){0,400}?\\*"role\\*"\s*:\s*\\*"([a-z][a-z0-9_-]*)\\*"/i
const CODEX_INJECTED_USER_RE = /^(?:#\s*AGENTS\.md\b|<(?:environment_context|permissions\b|INSTRUCTIONS|user_instructions|collaboration_mode|app-context|turn_aborted)\b)/i

function normRole(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function claimLockPath(cwd, sessionId, flag) {
  return `${pointerPath(cwd, sessionId)}.${flag}.lock`
}

function hasClaimed(cwd, sessionId, flag, meta) {
  if (meta?.[flag] === true) return true
  return Boolean(cwd && sessionId && existsSync(claimLockPath(cwd, sessionId, flag)))
}

export function claimOnce(cwd, sessionId, flag, dryRun = false) {
  if (dryRun || !cwd || !sessionId || process.env.JSK_HOOK_NO_RECORD === '1') return true
  const lock = claimLockPath(cwd, sessionId, flag)
  try {
    mkdirSync(dirname(lock), { recursive: true, mode: 0o700 })
    closeSync(openSync(lock, 'wx', 0o600))
    return true
  } catch (err) {
    return err?.code === 'EEXIST' ? false : true
  }
}

function extractTaskHeaderRole(text) {
  if (typeof text !== 'string' || !text) return null
  const head = text.trimStart()
  const direct = head.slice(0, 512).match(LEADING_META_ROLE_RE)
  if (direct) return direct[1].toLowerCase()
  const taskMatch = head.match(TASK_HEADER_RE)
  if (!taskMatch) return null
  const start = taskMatch.index + taskMatch[0].length
  const m = head.slice(start, start + 512).trimStart().match(LEADING_META_ROLE_RE)
  return m ? m[1].toLowerCase() : null
}

function readTranscriptRole(path) {
  if (!path) return null
  let fd
  let raw
  try {
    const buf = Buffer.alloc(HEAD_SCAN_BYTES)
    fd = openSync(path, 'r')
    const len = readSync(fd, buf, 0, buf.length, 0)
    raw = buf.toString('utf8', 0, len)
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  if (raw.trimStart().startsWith('<!--')) return extractTaskHeaderRole(raw.slice(0, 8 * 1024))
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      if (/(?:"user_message"|"USER_INPUT"|"USER"|"role"\s*:\s*"user")/.test(line)) {
        const m = line.match(ESCAPED_TASK_META_RE)
        if (m) return m[1].toLowerCase()
      }
      continue
    }
    if (record?.type === 'USER_INPUT' || record?.type === 'USER') {
      return extractTaskHeaderRole(record.content ?? record.text)
    }
    if (record?.type === 'event_msg' && record.payload?.type === 'user_message') {
      return extractTaskHeaderRole(record.payload.message)
    }
    if (record?.type === 'response_item' && record.payload?.type === 'message' && record.payload?.role === 'user') {
      const items = Array.isArray(record.payload.content) ? record.payload.content : []
      const texts = items
        .map(i => (typeof i === 'string' ? i : i?.text || '').trimStart())
        .filter(t => t && !CODEX_INJECTED_USER_RE.test(t))
      if (!texts.length) continue
      return extractTaskHeaderRole(texts.join('\n'))
    }
  }
  return null
}

function resolveRole(meta, transcriptPath) {
  if (isCoordinatorSession(meta)) return 'coordinator'
  const explicit = normRole(meta?.role) || normRole(process.env.JSK_ROLE)
  if (explicit) return explicit
  return readTranscriptRole(transcriptPath)
}

function watermarkLimits(roleKind, agy) {
  const defaults = DEFAULT_WATERMARKS[roleKind][agy ? 'agy' : 'codex']
  return {
    soft: threshold('JSK_SOFT_WARN_TOKENS', defaults.soft),
    hard: defaults.hard > 0 ? threshold('JSK_HARD_HANDOFF_TOKENS', defaults.hard) : 0
  }
}

function handoffTrigger({ tokens, window, bytes }, agy, hardLimit) {
  if (tokens === undefined) {
    const limit = threshold('JSK_HARD_HANDOFF_BYTES', agy ? 500_000 : 1_500_000)
    return limit > 0 && bytes >= limit ? `transcript=${bytes}B >= ${limit}B` : null
  }
  if (hardLimit === 0) return null
  if (tokens >= hardLimit) return `tokens=${tokens} >= ${hardLimit}`
  if (Number.isSafeInteger(window) && window > 0 && tokens * 100 >= window * 55) return `tokens=${tokens}/${window} >= 55%`
  return null
}

function softTrigger({ tokens, bytes }, agy, softLimit) {
  if (tokens !== undefined) {
    return softLimit > 0 && tokens >= softLimit ? `tokens=${tokens} >= ${softLimit}` : null
  }
  if (!agy) return null
  const limit = threshold('JSK_SOFT_WARN_BYTES', 250_000)
  return limit > 0 && bytes >= limit ? `transcript=${bytes}B >= ${limit}B` : null
}

function evaluateWorkerWatermark(usage, agy, roleKind, meta, { cwd, sessionId, dryRun }) {
  const { soft: softLimit, hard: hardLimit } = watermarkLimits(roleKind, agy)
  if (roleKind === 'readonly') {
    if (usage.tokens === undefined || softLimit === 0 || usage.tokens < softLimit) return null
    if (!dryRun && hasClaimed(cwd, sessionId, 'softWarned', meta)) return null
    if (!claimOnce(cwd, sessionId, 'softWarned', dryRun)) return null
    return { mode: 'readonly-soft', trigger: `tokens=${usage.tokens} >= ${softLimit}` }
  }
  const wrap = handoffTrigger(usage, agy, hardLimit)
  if (wrap) {
    if (!dryRun && hasClaimed(cwd, sessionId, 'wrapWarned', meta)) return null
    if (!claimOnce(cwd, sessionId, 'wrapWarned', dryRun)) return null
    claimOnce(cwd, sessionId, 'softWarned', dryRun)
    return { mode: 'worker-wrap', trigger: wrap }
  }
  if (!dryRun && hasClaimed(cwd, sessionId, 'softWarned', meta)) return null
  const soft = softTrigger(usage, agy, softLimit)
  if (!soft) return null
  if (!claimOnce(cwd, sessionId, 'softWarned', dryRun)) return null
  return { mode: 'worker-soft', trigger: soft }
}

function buildMessage(mode, bound, branch, trigger = null) {
  const scope = [bound && `任务 ${bound}`, branch && `(${branch})`].filter(Boolean).join(' ')
  if (mode === 'pre') {
    const banner = 'jsk · 会话即将压缩' + (scope ? ` · ${scope}` : '')
    const text = bound
      ? `压缩前请尽快：1) 用 checkpoint.mjs 同步 ${bound} 执行快照与当前 Wave 行；2) 核对未决约束、停止点与在途任务 ID；3) 如接近上限且当前波次已收口，建议主动执行 hook.mjs handoff 自动交接新会话。`
      : '压缩前请记录当前任务的进度、未决约束、验证结果与停止点。'
    return { banner, text }
  }
  if (mode === 'softwarn') {
    const banner = 'jsk · 上下文接近压缩水位' + (scope ? ` · ${scope}` : '')
    const triggerNote = trigger ? `（${trigger}）` : ''
    const targetScope = bound ? `${bound} ` : ''
    const text = `上下文已达软水位阈值${triggerNote}。若本波仅剩收尾/关 PR（≤20 请求）可直接热会话完成；仅在新 Wave / 新轮返修等自然边界交接：1) 用 checkpoint.mjs 同步 ${targetScope}执行快照与当前 Wave 行；2) 用 hook.mjs handoff 自动交接新会话（单会话仅提醒一次，设 JSK_SOFT_WARN_TOKENS=0 / JSK_SOFT_WARN_BYTES=0 可关闭）。`
    return { banner, text }
  }
  if (mode === 'worker-wrap') {
    const banner = `jsk · 上下文逼近压缩区（${trigger}）`
    const text = '请停止扩面改动。候选已通过且只剩回执、收日志或交接，可在约 10–15 请求内直接收尾。否则或遇新红灯，保留现场并记录已验/未验命令与卡点，受托子任务在回执首行标注 HANDOFF_NEEDED 交回，普通会话整理后换新会话（单会话仅提醒一次，设 JSK_HARD_HANDOFF_TOKENS=0 可关闭）。'
    return { banner, text }
  }
  if (mode === 'readonly-soft') {
    const banner = `jsk · 只读会话上下文已达收敛水位（${trigger}）`
    const text = '请停止扩面读取无关文件，基于已收集证据收敛结论并尽快输出结构化报告（单会话仅提醒一次，设 JSK_SOFT_WARN_TOKENS=0 可关闭）。'
    return { banner, text }
  }
  if (mode === 'worker-soft') {
    const banner = `jsk · 上下文已达软水位（${trigger}）`
    const text = '请停止宽范围探索与大文件整读，优先收敛当前改动并完成定向验证（单会话仅提醒一次，设 JSK_SOFT_WARN_TOKENS=0 可关闭）。'
    return { banner, text }
  }
  const banner = 'jsk · 会话已压缩或续接' + (scope ? ` · ${scope}` : '')
  const text = bound
    ? `当前会话绑定任务 ${bound}。继续改动前先核对：1) AGENTS.md 与 ${bound} 执行快照/当前 Wave 行；2) 用户约束、暂停状态与停止点；3) git status 与工作树实际现场；4) 派工后结束回合等唤醒（禁轮询，可单次查收），查编排用法走 orca skills get orchestration。`
    : '继续改动前先核对 AGENTS.md、当前任务与用户约束、暂停状态与停止点、git status 与工作树实际现场。'
  return { banner, text }
}

const SHELL_TOOLS = new Set(['Bash', 'exec', 'exec_command', 'shell_command', 'run_command', 'mcp_agy-fast_fast_run_checks'])
const WRITE_TOOLS = new Set(['edit_file', 'write_file', 'apply_patch', 'Edit', 'Write', 'mcp_agy-fast_fast_apply_edits'])
const CMD_PREFIX = String.raw`(?:^|[\r\n;&|(\x60]|(?:ba|z)?sh\s+-\w*c\s+['"]?)\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+|env|rtk|command|time|then|else|do|\{)\s+)*`
const CMD_SUFFIX = String.raw`(?=$|[\s;&|)'"])`
const HEAVY_BUILD_RE = new RegExp(
  `${CMD_PREFIX}(?:` +
    String.raw`(?:just|make)\s+(?:verify|test|check|build|lint|ci)(?:[-_:][A-Za-z0-9_.:-]+)?${CMD_SUFFIX}|` +
    String.raw`cargo\s+(?:test|nextest|clippy|check|build|doc|bench)\b|` +
    String.raw`(?:npm|pnpm|yarn|bun)\s+(?:(?:--prefix|-C|--filter|--dir)\s+\S+\s+)*(?:run\s+)?(?:test|build|check|lint|typecheck|verify)(?:[-_:][A-Za-z0-9_.:-]+)?${CMD_SUFFIX}|` +
    String.raw`go\s+(?:test|vet|build)\b|` +
    String.raw`node\s+--test\b|` +
    String.raw`(?:pytest|vitest|jest)\b|` +
    String.raw`(?:gradle|\.?\/?gradlew|mvn)\s+(?:test|check|build|verify)\b` +
  `)`
)
// Scope --help to this command. Other commands still pass through every guard.
const NOT_HELP = String.raw`(?![^\r\n;&|()]*[ \t]--help${CMD_SUFFIX})`
const STATUS_QUERY = String.raw`orca\s+orchestration\s+(?:worker-show|inbox)${CMD_SUFFIX}${NOT_HELP}`
const POLL_LOOP_RE = new RegExp(
  `${CMD_PREFIX}(?:` +
    String.raw`sleep\s+(?![1-5]s?[ \t]*(?:$|[\r\n;&|)]))\d+|` +
    String.raw`orca\s+orchestration\s+worker-read${CMD_SUFFIX}${NOT_HELP}|` +
    String.raw`while\s+(?:true|:)${CMD_SUFFIX}|` +
    String.raw`(?:while|until|for|watch)\s+(?:(?!\bdone\b)[\s\S])*?\b(?:${STATUS_QUERY}|sleep\s+\d|gh\s+(?:run|pr)\b)|` +
    String.raw`(?<query>${STATUS_QUERY})[\s\S]*?${CMD_PREFIX}\k<query>${CMD_SUFFIX}${NOT_HELP}` +
  `)`
)
const PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm

function isCoordinatorSession(meta) {
  return normRole(meta?.role) === 'coordinator' || normRole(process.env.JSK_ROLE) === 'coordinator'
}

// Keep shell -c payloads executable while masking quoted arguments such as rg patterns.
function maskLiterals(command) {
  return command.replace(/(\b(?:ba|z)?sh\s+-\w*c\s+)?('[^']*'|"(?:\\.|[^"\\])*")/g, (_, shell, quoted) => {
    if (!shell) return '_'
    const payload = quoted.slice(1, -1)
    return shell + maskLiterals(quoted.startsWith('"') ? payload.replace(/\\"/g, '"') : payload)
  })
}

function extractCommandText(toolArgs) {
  if (typeof toolArgs === 'string') return toolArgs
  if (!toolArgs || typeof toolArgs !== 'object') return ''
  const parts = [toolArgs.CommandLine, toolArgs.command, toolArgs.cmd, toolArgs.input].filter(v => typeof v === 'string' && v)
  if (Array.isArray(toolArgs.commands)) {
    for (const entry of toolArgs.commands) {
      if (typeof entry === 'string') parts.push(entry)
      else if (entry && typeof entry.command === 'string') parts.push(entry.command)
    }
  }
  return parts.join('\n')
}

function extractWriteTargets(toolArgs) {
  if (typeof toolArgs === 'string') {
    return [...toolArgs.matchAll(PATCH_FILE_RE)].map(m => m[1].trim())
  }
  if (!toolArgs || typeof toolArgs !== 'object') return []
  const targets = []
  for (const key of ['Path', 'path', 'file_path']) {
    if (typeof toolArgs[key] === 'string' && toolArgs[key].trim()) targets.push(toolArgs[key].trim())
  }
  if (Array.isArray(toolArgs.edits)) {
    for (const edit of toolArgs.edits) {
      if (edit && typeof edit.path === 'string' && edit.path.trim()) targets.push(edit.path.trim())
    }
  }
  for (const key of ['patch', 'input', 'CommandLine', 'command']) {
    if (typeof toolArgs[key] === 'string' && toolArgs[key].includes('*** ')) {
      targets.push(...[...toolArgs[key].matchAll(PATCH_FILE_RE)].map(m => m[1].trim()))
    }
  }
  return targets
}

function realPathNearest(p) {
  let cur = resolve(p)
  const tail = []
  while (true) {
    try {
      return tail.length ? join(realpathSync(cur), ...tail.reverse()) : realpathSync(cur)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolve(p)
      tail.push(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)))
      cur = parent
    }
  }
}

function isInsideDir(target, root) {
  if (!root) return false
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isBlockedWritePath(rawPath, baseDir, worktreeRoot) {
  const trimmed = String(rawPath || '').trim()
  if (!trimmed) return false
  const resolved = realPathNearest(resolve(baseDir, trimmed))
  if (worktreeRoot && isInsideDir(resolved, worktreeRoot)) return true
  const norm = resolved.replace(/\\/g, '/')
  if (norm.startsWith('/tmp/') || norm.startsWith('/private/tmp/') || norm.includes('/chat-scratch/')) {
    return false
  }
  return true
}

function preToolDeny(agy, reason) {
  if (agy) return { decision: 'deny', reason }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason
    }
  }
}

export function evaluateCoordinatorPreToolUse(event, { cwd, sessionId, bound, meta, dryRun = false } = {}) {
  const agy = Boolean(event?.hookEventName)
  const eventName = agy ? event.hookEventName : event?.hook_event_name
  if (eventName !== 'PreToolUse') return null
  if (!isCoordinatorSession(meta)) {
    if (agy || !event.transcript_path) return {}
    if (!dryRun && hasClaimed(cwd, sessionId, 'softWarned', meta) && hasClaimed(cwd, sessionId, 'wrapWarned', meta)) return {}
    const role = resolveRole(meta, event.transcript_path)
    const roleKind = READ_ONLY_ROLES.has(role) ? 'readonly' : 'worker'
    if (!dryRun && roleKind === 'readonly' && hasClaimed(cwd, sessionId, 'softWarned', meta)) return {}
    const usage = transcriptUsage(event.transcript_path, false)
    if (usage.tokens === undefined) return {}
    const hit = evaluateWorkerWatermark(usage, false, roleKind, meta, { cwd, sessionId, dryRun })
    if (!hit) return {}
    const toolName = String(event?.tool_name || event?.toolName || '')
    if (!dryRun) {
      const targetCwd = cwd || process.cwd()
      recordLastFire(targetCwd, {
        client: 'codex',
        event: 'PreToolUse',
        tool: toolName,
        bound: bound || null,
        injected: true
      })
      appendJskEvent(targetCwd, {
        kind: 'watermark',
        client: 'codex',
        mode: hit.mode,
        role: roleKind,
        trigger: hit.trigger,
        sessionKey: sessionId ? sessionKey(sessionId) : null,
        bound: bound || null
      })
    }
    const { banner, text } = buildMessage(hit.mode, bound, null, hit.trigger)
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `${banner}\n${text}` } }
  }
  if (process.env.JSK_COORDINATOR_GUARD === '0') return {}

  const toolName = String(agy ? (event?.toolCall?.name || '') : (event?.tool_name || event?.toolName || ''))
  const toolArgs = agy ? (event?.toolCall?.args || {}) : (event?.tool_input || event?.toolInput || {})
  const rawCommand = extractCommandText(toolArgs)
  const cmdText = maskLiterals(rawCommand)
  const scope = bound ? `（当前绑定 ${bound}）` : ''
  let reason = null
  let guardRule = null

  if (toolName === 'write_stdin' || POLL_LOOP_RE.test(cmdText)) {
    guardRule = 'poll_loop'
    reason = `Coordinator 硬护栏${scope}：禁止轮询、长等待、write_stdin 和 worker-read。可单次查 inbox 或 worker-show，短重试限 1–5 秒。派工后结束回合等待 Orca 唤醒，CI 用 merge-gate.mjs --watch。`
  } else if (SHELL_TOOLS.has(toolName) && HEAVY_BUILD_RE.test(cmdText)) {
    guardRule = 'heavy_build'
    reason = `Coordinator 硬护栏${scope}：纯调度器禁止亲自执行重型构建/验证命令。请派给 Implementer 或验证 Worker 执行并回传 ≤20 行回执。`
  } else if (WRITE_TOOLS.has(toolName) || /\*\*\* (?:Update|Add|Delete) File:/.test(rawCommand)) {
    const targetBase = resolve((typeof toolArgs?.cwd === 'string' && toolArgs.cwd.trim()) || cwd || process.cwd())
    const gitRoot = git(targetBase, 'rev-parse', '--show-toplevel')
    const worktreeRoot = gitRoot ? realPathNearest(gitRoot) : null
    const blockedHit = extractWriteTargets(toolArgs).find(p => isBlockedWritePath(p, targetBase, worktreeRoot))
    if (blockedHit) {
      guardRule = 'repo_write'
      reason = `Coordinator 硬护栏${scope}：禁止直接改写当前 worktree 或仓内文件（${blockedHit}）；仅放行 /tmp/ 与 /chat-scratch/ 临时草稿，请派发 Implementer / Fixer 在独立 worktree 中修改。`
    }
  }

  const dispatch = SHELL_TOOLS.has(toolName) && /\borca\s+orchestration\s+worker-start\b/.test(cmdText)
  const coordLimits = watermarkLimits('coordinator', agy)
  const wantSoft = !agy && coordLimits.soft > 0 && (dryRun || !hasClaimed(cwd, sessionId, 'softWarned', meta))
  let additionalContext
  let coordSoftTrigger = null
  if (!reason && (dispatch || wantSoft)) {
    const usage = transcriptUsage(agy ? event.transcriptPath : event.transcript_path, agy)
    const compactions = Number(meta?.compactionCount) || 0
    const trigger = compactions >= 1 ? `compactionCount=${compactions}` : handoffTrigger(usage, agy, coordLimits.hard)
    if (dispatch && trigger) {
      guardRule = 'hard_dispatch'
      reason = `Coordinator 硬护栏${scope}：已命中硬交接阈值（${trigger}），禁止继续派发新 Worker。请先用 checkpoint.mjs 同步快照，再执行 node "${HOOK_PATH}" handoff 自动交接新会话。`
    } else if (wantSoft && usage.tokens >= coordLimits.soft && claimOnce(cwd, sessionId, 'softWarned', dryRun)) {
      coordSoftTrigger = `tokens=${usage.tokens} >= ${coordLimits.soft}`
      const { banner, text } = buildMessage('softwarn', bound, null, coordSoftTrigger)
      additionalContext = `${banner}\n${text}`
    }
  }

  if (!dryRun) {
    const targetCwd = cwd || process.cwd()
    recordLastFire(targetCwd, {
      client: agy ? 'agy' : 'codex',
      event: 'PreToolUse',
      tool: toolName,
      bound: bound || null,
      injected: Boolean(reason || additionalContext)
    })
    if (reason) {
      appendJskEvent(targetCwd, {
        kind: 'guard_denied',
        client: agy ? 'agy' : 'codex',
        rule: guardRule,
        tool: toolName,
        sessionKey: sessionId ? sessionKey(sessionId) : null,
        bound: bound || null
      })
    } else if (coordSoftTrigger) {
      appendJskEvent(targetCwd, {
        kind: 'watermark',
        client: 'codex',
        mode: 'coord_soft',
        role: 'coordinator',
        trigger: coordSoftTrigger,
        sessionKey: sessionId ? sessionKey(sessionId) : null,
        bound: bound || null
      })
    }
  }
  if (reason) return preToolDeny(agy, reason)
  return additionalContext ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } } : {}
}

export function reminder(event, { dryRun = false } = {}) {
  const agy = Boolean(event?.hookEventName)
  const pi = event?.client === 'pi' && !agy
  const client = agy ? 'agy' : pi ? 'pi' : 'codex'
  const eventName = agy ? event.hookEventName : (event?.hook_event_name || (pi ? 'SessionStart' : null))
  const source = event?.source || null
  const cwd = typeof event?.cwd === 'string' && event.cwd ? event.cwd : null
  const sessionId = agy ? event.conversationId : event.session_id
  const validSessionId = typeof sessionId === 'string' && sessionId ? sessionId : null
  const bound = cwd && validSessionId ? readBound(cwd, validSessionId) : null
  const meta = cwd && validSessionId ? readMeta(cwd, validSessionId) : {}

  if (eventName === 'PreToolUse') {
    return evaluateCoordinatorPreToolUse(event, { cwd, sessionId: validSessionId, bound, meta, dryRun }) || {}
  }

  let mode = null
  let watermarkTrigger = null
  let isCompaction = false
  if (agy) {
    if (eventName === 'SessionStart') {
      const maxStep = latestCheckpointStep(event.transcriptPath)
      if (maxStep !== null) {
        if (!dryRun && cwd && validSessionId) {
          writeMeta(cwd, validSessionId, { ...meta, lastCheckpointStep: maxStep, compactionCount: (Number(meta.compactionCount) || 0) + 1 })
        }
        mode = 'post'
        isCompaction = true
      }
    } else if (eventName === 'PostCompact') {
      mode = 'post'
      isCompaction = true
    } else if (eventName === 'PreCompact') {
      mode = 'pre'
    } else if (eventName === 'PreInvocation') {
      const lastStep = Number.isInteger(meta.lastCheckpointStep) ? meta.lastCheckpointStep : -1
      const maxStep = latestCheckpointStep(event.transcriptPath)
      if (maxStep !== null && maxStep > lastStep) {
        if (!dryRun && cwd && validSessionId) {
          writeMeta(cwd, validSessionId, { ...meta, lastCheckpointStep: maxStep, compactionCount: (Number(meta.compactionCount) || 0) + 1 })
        }
        mode = 'post'
        isCompaction = true
      } else if (event.transcriptPath) {
        const role = resolveRole(meta, event.transcriptPath)
        const isCoord = role === 'coordinator' || (Boolean(bound) && !role)
        if (isCoord) {
          if (dryRun || !hasClaimed(cwd, validSessionId, 'softWarned', meta)) {
            const usage = transcriptUsage(event.transcriptPath, true)
            const { soft: softLimit } = watermarkLimits('coordinator', true)
            const soft = softTrigger(usage, true, softLimit)
            if (soft && claimOnce(cwd, validSessionId, 'softWarned', dryRun)) {
              mode = 'softwarn'
              watermarkTrigger = soft
            }
          }
        } else {
          const roleKind = READ_ONLY_ROLES.has(role) ? 'readonly' : 'worker'
          const done = !dryRun && hasClaimed(cwd, validSessionId, 'softWarned', meta) &&
            (roleKind === 'readonly' || hasClaimed(cwd, validSessionId, 'wrapWarned', meta))
          if (!done) {
            const usage = transcriptUsage(event.transcriptPath, true)
            const hit = evaluateWorkerWatermark(usage, true, roleKind, meta, { cwd, sessionId: validSessionId, dryRun })
            if (hit) {
              mode = hit.mode
              watermarkTrigger = hit.trigger
            }
          }
        }
      }
    }
  } else if (eventName === 'PreCompact') {
    mode = 'pre'
  } else if (eventName === 'PostCompact') {
    mode = 'post'
    isCompaction = true
  } else if ((pi || event?.hook_event_name === 'SessionStart') && ['compact', 'resume'].includes(source)) {
    mode = 'post'
    if (source === 'compact') isCompaction = true
  }

  if (!agy && isCompaction && !dryRun && cwd && validSessionId) {
    writeMeta(cwd, validSessionId, { ...meta, compactionCount: (Number(meta.compactionCount) || 0) + 1 })
  }

  const isSessionStart = agy ? eventName === 'SessionStart' : (pi || event?.hook_event_name === 'SessionStart')
  const { drift, actual } = isSessionStart && cwd ? inspectSkills(cwd) : {}
  const injected = Boolean(mode || drift)
  if (!dryRun) {
    const targetCwd = cwd || process.cwd()
    const sKey = validSessionId ? sessionKey(validSessionId) : null
    recordLastFire(targetCwd, { client, event: eventName, source, bound, injected, skillHash: actual })
    if (isCompaction) {
      appendJskEvent(targetCwd, {
        kind: 'compaction',
        client,
        mode: 'post',
        role: resolveRole(meta, agy ? event.transcriptPath : event.transcript_path) || null,
        sessionKey: sKey,
        bound: bound || null,
        ...(actual !== undefined ? { skillHash: actual } : {})
      })
    } else if (mode === 'pre') {
      appendJskEvent(targetCwd, {
        kind: 'compaction',
        client,
        mode: 'pre',
        sessionKey: sKey,
        bound: bound || null,
        ...(actual !== undefined ? { skillHash: actual } : {})
      })
    }
    if (mode === 'softwarn' || mode === 'worker-soft' || mode === 'worker-wrap' || mode === 'readonly-soft') {
      appendJskEvent(targetCwd, {
        kind: 'watermark',
        client,
        mode: mode === 'softwarn' ? 'coord_soft' : mode,
        trigger: watermarkTrigger,
        sessionKey: sKey,
        bound: bound || null,
        ...(actual !== undefined ? { skillHash: actual } : {})
      })
    }
    if (drift) {
      appendJskEvent(targetCwd, {
        kind: 'skill_drift',
        client,
        sessionKey: sKey,
        bound: bound || null,
        ...(actual !== undefined ? { skillHash: actual } : {})
      })
    }
  }
  if (!injected) return {}

  let banner
  let text
  if (mode) {
    const branch = cwd && mode !== 'worker-soft' && mode !== 'worker-wrap' && mode !== 'readonly-soft' ? git(cwd, 'branch', '--show-current') : null
    ;({ banner, text } = buildMessage(mode, bound, branch, watermarkTrigger))
    if (drift) text = `${text}\n${drift}`
  } else {
    banner = 'jsk · 技能漂移提醒'
    text = drift
  }
  if (agy) return { injectSteps: [{ systemMessage: { systemMessage: `${banner}\n${text}` } }] }
  if (pi) return { ...(bound && { issue: bound }), systemMessage: banner, additionalContext: text }
  return {
    systemMessage: banner,
    hookSpecificOutput: { hookEventName: event?.hook_event_name || 'SessionStart', additionalContext: `${banner}\n${text}` }
  }
}

const CODEX_EVENT_STATE_KEY = {
  SessionStart: 'session_start',
  PreToolUse: 'pre_tool_use'
}

function checkMatcher(missing, matcher) {
  try {
    const pattern = new RegExp(!matcher || matcher === '*' ? '.*' : matcher)
    for (const tool of missing) {
      if (pattern.test(tool)) missing.delete(tool)
    }
  } catch {} // Invalid matchers cover no tools.
}

export function codexHookTrust(configPath, hooksFile, eventName = 'SessionStart', missing) {
  const stateKey = CODEX_EVENT_STATE_KEY[eventName]
  if (!stateKey) return null
  let hooksCfg
  try {
    hooksCfg = JSON.parse(readFileSync(hooksFile, 'utf8'))
  } catch {
    return null
  }
  const groups = hooksCfg?.hooks?.[eventName]
  if (!Array.isArray(groups)) return null
  const targets = new Map()
  for (let mIdx = 0; mIdx < groups.length; mIdx++) {
    const group = groups[mIdx]
    if (group?.enabled === false || group?.disabled === true) continue
    const hooks = group?.hooks
    if (!Array.isArray(hooks)) continue
    for (let hIdx = 0; hIdx < hooks.length; hIdx++) {
      if (hooks[hIdx]?.enabled === false || hooks[hIdx]?.disabled === true) continue
      if (typeof hooks[hIdx]?.command === 'string' && hooks[hIdx].command.includes('hook.mjs')) {
        targets.set(`[hooks.state."${hooksFile}:${stateKey}:${mIdx}:${hIdx}"]`, group.matcher)
      }
    }
  }
  if (!targets.size) return null
  if (!existsSync(configPath)) return 'unknown'
  let toml
  try {
    toml = readFileSync(configPath, 'utf8')
  } catch {
    return 'unknown'
  }
  let current = null
  const states = new Map()
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      current = targets.has(line) ? line : null
      if (current && !states.has(current)) states.set(current, null)
      continue
    }
    if (!current) continue
    const m = line.match(/^enabled\s*=\s*(true|false)\b/)
    if (m) states.set(current, m[1] === 'true')
  }
  if (!states.size) return 'untrusted'
  if (missing) {
    for (const [key, enabled] of states) {
      if (enabled) checkMatcher(missing, targets.get(key))
    }
  }
  const vals = [...states.values()]
  if (vals.some(v => v === true)) return 'enabled'
  if (vals.every(v => v === false)) return 'disabled'
  return 'untrusted'
}

function hasHookCommand(entries) {
  if (!Array.isArray(entries)) return false
  return entries.some(item => {
    if (!item || typeof item !== 'object') return false
    if (item.enabled === false || item.disabled === true) return false
    if (typeof item.command === 'string' && item.command.includes('hook.mjs')) return true
    return hasHookCommand(item.hooks)
  })
}

function checkHookConfig(file, missing) {
  if (!file || !existsSync(file)) return { exists: false, configured: false, events: [], hasPreToolUse: false }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { exists: true, configured: false, events: [], hasPreToolUse: false }
  }
  if (!parsed || typeof parsed !== 'object') return { exists: true, configured: false, events: [], hasPreToolUse: false }
  const containers = [parsed, ...Object.values(parsed).filter(v => v && typeof v === 'object' && !Array.isArray(v))]
  const events = ['SessionStart', 'PreInvocation', 'PreToolUse'].filter(ev =>
    containers.some(box => hasHookCommand(box[ev]))
  )
  if (missing) {
    for (const { PreToolUse } of containers) {
      if (!Array.isArray(PreToolUse)) continue
      for (const group of PreToolUse) {
        if (hasHookCommand([group])) checkMatcher(missing, group.matcher)
      }
    }
  }
  return { exists: true, configured: events.length > 0, events, hasPreToolUse: events.includes('PreToolUse') }
}

function runDoctor(cwd) {
  const baseDir = resolve(cwd || process.cwd())
  const gitRoot = git(baseDir, 'rev-parse', '--show-toplevel')
  const gitDirRaw = git(baseDir, 'rev-parse', '--git-dir')
  const commonDirRaw = git(baseDir, 'rev-parse', '--git-common-dir')
  const isLinkedWorktree = Boolean(gitDirRaw && commonDirRaw && resolve(baseDir, gitDirRaw) !== resolve(baseDir, commonDirRaw))
  const sessionsDir = pointerDir(baseDir)
  const sessionId = envSessionId(process.env, { doctor: true })
  const { role } = readMeta(baseDir, sessionId)
  const bound = sessionId ? readBound(baseDir, sessionId) : null
  const softTokens = parseThresholdEnv('JSK_SOFT_WARN_TOKENS')
  const warnBytes = threshold('JSK_SOFT_WARN_BYTES', 250_000)
  const hardTokens = parseThresholdEnv('JSK_HARD_HANDOFF_TOKENS')

  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
  const globalCodexFile = join(codexHome, 'hooks.json')
  const codexConfigFile = join(codexHome, 'config.toml')
  const repoCodexFile = gitRoot ? join(gitRoot, '.codex', 'hooks.json') : null
  const repoAgyFile = gitRoot ? join(gitRoot, '.agents', 'hooks.json') : null
  const globalAgyFile = join(homedir(), '.gemini', 'config', 'hooks.json')
  const missingCodex = new Set(['Bash', 'exec', 'exec_command', 'shell_command', 'write_stdin', 'apply_patch'])
  const missingAgy = new Set(['run_command', 'edit_file', 'write_file', 'mcp_agy-fast_fast_run_checks', 'mcp_agy-fast_fast_apply_edits'])
  const globalCodexSession = codexHookTrust(codexConfigFile, globalCodexFile, 'SessionStart')
  const globalCodexPreTool = codexHookTrust(codexConfigFile, globalCodexFile, 'PreToolUse', missingCodex)
  const repoCodexSession = repoCodexFile && codexHookTrust(codexConfigFile, repoCodexFile, 'SessionStart')
  const repoCodexPreTool = repoCodexFile && codexHookTrust(codexConfigFile, repoCodexFile, 'PreToolUse', missingCodex)
  const repoAgy = checkHookConfig(repoAgyFile, missingAgy)
  const globalAgy = checkHookConfig(globalAgyFile)
  const { drift, actual, checked } = inspectSkills(baseDir)
  const lockStatus = checked ? drift || '一致' : '未检测到 v2 skills-lock.json 中的 jsk-workflow-orca 哈希'

  const fmtCfg = cfg => {
    if (!cfg.exists) return '不存在'
    if (!cfg.configured) return '存在但未引用 hook.mjs'
    return `已挂载 hook.mjs (${cfg.events.join(', ')}${cfg.hasPreToolUse ? '' : '；缺失 PreToolUse'})`
  }
  const fmtCodexCfg = (file, sessionTrust, preToolTrust) => {
    if (!existsSync(file)) return '不存在'
    if (!sessionTrust && !preToolTrust) return '未识别到有效的 SessionStart / PreToolUse hook.mjs'
    return [
      `SessionStart: ${sessionTrust ? `已挂载 (config.toml: ${sessionTrust})` : '缺失'}`,
      `PreToolUse: ${preToolTrust ? `已挂载 (config.toml: ${preToolTrust})` : '缺失'}`
    ].join('; ')
  }
  const preToolIssues = []
  const codexPreToolTrust = [globalCodexPreTool, repoCodexPreTool].includes('enabled') ? 'enabled' : globalCodexPreTool || repoCodexPreTool
  if (!codexPreToolTrust) preToolIssues.push('Codex 未挂载 PreToolUse')
  else if (codexPreToolTrust !== 'enabled') preToolIssues.push(`Codex PreToolUse 状态为 ${codexPreToolTrust}`)
  else if (missingCodex.size) preToolIssues.push(`Codex matcher 缺少 ${[...missingCodex].join(', ')}`)
  if (gitRoot && !repoAgy.hasPreToolUse) preToolIssues.push('仓内 .agents/hooks.json 未挂载或未启用 PreToolUse')
  else if (repoAgy.hasPreToolUse && missingAgy.size) preToolIssues.push(`AGY matcher 缺少 ${[...missingAgy].join(', ')}`)

  const lines = [
    `Git root: ${gitRoot || '(非 Git 仓库)'}`,
    `共享会话目录: ${sessionsDir}`,
    `清理已交接残留指针: ${cleanHandedOffPointers(sessionsDir, sessionId)}`,
    `Worktree 类型: ${isLinkedWorktree ? 'linked worktree' : (gitRoot ? 'main worktree' : 'non-git')}`,
    `当前会话 ID: ${sessionId || '(未检测到环境变量)'}`,
    `绑定票号: ${bound || '(未绑定)'}`,
    `绑定角色 (role): ${role || '(未绑定)'}${process.env.JSK_ROLE ? ` · JSK_ROLE=${process.env.JSK_ROLE}` : ''}`,
    `软水位 (JSK_SOFT_WARN_TOKENS): ${softTokens === null ? '默认 Coordinator Codex 140k/Agy 160k · Worker Codex 190k/Agy 260k · 只读 180k' : (softTokens > 0 ? `${softTokens} tokens` : '已关闭 (0)')}（缺 token 时 AGY 字节兜底 JSK_SOFT_WARN_BYTES=${warnBytes > 0 ? `${warnBytes} bytes` : '0'}）`,
    `高水位 / 硬交接 (JSK_HARD_HANDOFF_TOKENS): ${hardTokens === null ? '默认 Coordinator Codex 190k/Agy 240k · Worker Codex 230k/Agy 360k / 55%（只读不触发）' : (hardTokens > 0 ? `${hardTokens} tokens / 55%` : '已关闭 (0)')}`,
    `技能锁一致性 (skills-lock.json): ${lockStatus}`,
    `实际执行: ${HOOK_PATH}${actual ? ' · ' + actual : ''}`,
    'Hook 挂载检查:',
    `  - ${globalCodexFile}: ${fmtCodexCfg(globalCodexFile, globalCodexSession, globalCodexPreTool)}`,
    `  - ${repoCodexFile || '<root>/.codex/hooks.json'}: ${repoCodexFile ? fmtCodexCfg(repoCodexFile, repoCodexSession, repoCodexPreTool) : '不适用（非 Git 仓）'}`,
    `  - ${repoAgyFile || '<root>/.agents/hooks.json'}: ${repoAgyFile ? fmtCfg(repoAgy) : '不适用（非 Git 仓）'}`,
    `  - ${globalAgyFile}: ${fmtCfg(globalAgy)}`,
    `  - PreToolUse 挂载核验: ${preToolIssues.length ? `WARN (${preToolIssues.join('；')})` : 'OK'}`
  ]
  if (repoCodexSession || repoCodexPreTool) {
    lines.push(`  [WARN] 仓内 Codex Hook 按绝对 worktree 路径记录 /hooks 授权。可在 ${globalCodexFile} 配置带守卫的 Hook，验证后移除仓内重复的 jsk 条目。`)
  }
  if (globalCodexSession && globalCodexSession !== 'enabled') {
    lines.push(`  [WARN] 全局 ${globalCodexFile} 的 SessionStart 当前状态为 ${globalCodexSession}；请在 Codex 中执行 /hooks 核准启用。`)
  }
  if (!codexPreToolTrust) {
    lines.push(`  [WARN] Codex 未挂载 PreToolUse hook.mjs（${globalCodexFile} 缺失）；Coordinator 硬护栏在 Codex 中不会生效。`)
  } else if (globalCodexPreTool && globalCodexPreTool !== 'enabled') {
    lines.push(`  [WARN] 全局 ${globalCodexFile} 的 PreToolUse 当前状态为 ${globalCodexPreTool}；请在 Codex 中执行 /hooks 核准启用。`)
  } else if (!globalCodexPreTool && repoCodexPreTool && repoCodexPreTool !== 'enabled') {
    lines.push(`  [WARN] 仓内 ${repoCodexFile} 的 PreToolUse 当前状态为 ${repoCodexPreTool}；请在 Codex 中执行 /hooks 核准启用。`)
  }
  if (gitRoot && !repoAgy.hasPreToolUse) {
    lines.push(
      repoAgy.exists
        ? `  [WARN] 仓内 ${repoAgyFile} 缺失或未启用 PreToolUse hook.mjs；Coordinator 硬护栏在 AGY 中不会生效。`
        : `  [WARN] 仓内 ${repoAgyFile} 不存在；AGY 恢复与 Coordinator PreToolUse 硬护栏未挂载。`
    )
  }
  if (globalAgy.configured) {
    lines.push(`  [WARN] 检测到全局 ${globalAgyFile} 仍挂载 hook.mjs；推荐仅保留仓内 .agents/hooks.json，避免重复触发。`)
  }

  const lfEntries = ['codex', 'agy', 'pi', 'unknown'].flatMap(client => {
    const p = lastFirePath(baseDir, client)
    if (!existsSync(p)) return []
    try {
      return [`  - ${client}: ${readFileSync(p, 'utf8').trim()}`]
    } catch (err) {
      return [`  - ${client}: 读取失败 (${err.message})`]
    }
  })
  if (lfEntries.length) {
    lines.push('最近触发 (last-fire-<client>.json):', ...lfEntries)
  } else {
    lines.push('最近触发: 尚无触发记录')
  }

  const codexRes = reminder({ hook_event_name: 'SessionStart', source: 'compact', session_id: 'doctor-codex', cwd: baseDir }, { dryRun: true })
  const codexOk = Boolean(codexRes?.hookSpecificOutput?.additionalContext)

  const tmpTranscript = join(tmpdir(), `jsk-hook-doctor-${process.pid}-${randomBytes(4).toString('hex')}.jsonl`)
  let agyOk = false
  try {
    writeFileSync(tmpTranscript, [
      JSON.stringify({ type: 'CHECKPOINT', step_index: 1 }),
      ...Array.from({ length: 5 }, (_, i) => JSON.stringify({ type: 'GENERIC', step_index: i + 2 }))
    ].join('\n') + '\n')
    const agyRes = reminder({ hookEventName: 'PreInvocation', conversationId: 'doctor-agy', cwd: baseDir, transcriptPath: tmpTranscript }, { dryRun: true })
    agyOk = Boolean(agyRes?.injectSteps?.[0]?.systemMessage?.systemMessage)
  } finally {
    rmSync(tmpTranscript, { force: true })
  }

  const piRes = reminder({ client: 'pi', source: 'resume', session_id: 'doctor-pi', cwd: baseDir }, { dryRun: true })
  const piOk = Boolean(piRes?.additionalContext)

  const coordHeavy = evaluateCoordinatorPreToolUse(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'just verify' } },
    { cwd: baseDir, sessionId: 'doctor-coord', meta: { role: 'coordinator' }, dryRun: true }
  )
  const coordCompact = evaluateCoordinatorPreToolUse(
    { hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'orca orchestration worker-start --task t1' } } },
    { cwd: baseDir, sessionId: 'doctor-coord', meta: { role: 'coordinator', compactionCount: 1 }, dryRun: true }
  )
  const coordWriteRepo = evaluateCoordinatorPreToolUse(
    { hookEventName: 'PreToolUse', toolCall: { name: 'write_file', args: { Path: join(baseDir, 'README.md') } } },
    { cwd: baseDir, sessionId: 'doctor-coord', meta: { role: 'coordinator' }, dryRun: true }
  )
  const coordWriteTmp = evaluateCoordinatorPreToolUse(
    { hookEventName: 'PreToolUse', toolCall: { name: 'write_file', args: { Path: '/tmp/jsk-doctor-draft.md' } } },
    { cwd: baseDir, sessionId: 'doctor-coord', meta: { role: 'coordinator' }, dryRun: true }
  )
  const nonCoordPass = evaluateCoordinatorPreToolUse(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cargo test' } },
    { cwd: baseDir, sessionId: 'doctor-impl', meta: {}, dryRun: true }
  )
  const coordOk = Boolean(
    coordHeavy?.hookSpecificOutput?.permissionDecision === 'deny' &&
    coordCompact?.decision === 'deny' &&
    coordWriteRepo?.decision === 'deny' &&
    Object.keys(coordWriteTmp || {}).length === 0 &&
    Object.keys(nonCoordPass || {}).length === 0
  )

  lines.push(
    '四路内存自测:',
    `  - Codex SessionStart(compact): ${codexOk ? 'PASS' : 'FAIL'}`,
    `  - Agy PreInvocation(CHECKPOINT+5): ${agyOk ? 'PASS' : 'FAIL'}`,
    `  - Pi resume: ${piOk ? 'PASS' : 'FAIL'}`,
    `  - Coordinator PreToolUse(deny heavy build & post-compact dispatch): ${coordOk ? 'PASS' : 'FAIL'}`
  )
  console.log(lines.join('\n'))
  return codexOk && agyOk && piOk && coordOk
}

function runOrca(args, { cwd, env = process.env, timeout = 15_000 } = {}) {
  const bin = env.ORCA_CLI_COMMAND || 'orca'
  const res = spawnSync(bin, args, { cwd, env, encoding: 'utf8', timeout })
  const stdout = res.stdout || ''
  const stderr = res.stderr || ''
  let json = null
  if (stdout.trim()) {
    try {
      json = JSON.parse(stdout)
    } catch {}
  }
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout,
    stderr,
    json,
    error: res.error?.message || null
  }
}

function matchesCurrentCoordinator(coordHandle, env = process.env) {
  if (typeof coordHandle !== 'string' || !coordHandle) return false
  const candidates = [
    env.ORCA_TERMINAL_HANDLE,
    env.ORCA_AGENT_SESSION_ID,
    env.ORCA_AGENT_SESSION_ID ? `orca_session_id:${env.ORCA_AGENT_SESSION_ID}` : null
  ].filter(Boolean)
  return candidates.includes(coordHandle)
}

function cleanSingleLine(value, fieldName) {
  if (value === undefined || value === null) return ''
  const str = String(value).trim()
  if (/[\r\n]/.test(str)) throw new Error(`--${fieldName} 不能包含换行符`)
  return str
}

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled'])
const TERMINAL_WORKER_STATES = new Set(['succeeded', 'failed', 'stopped', 'abandoned', 'cancelled', 'canceled'])

function isSettledRun(runId, { cwd, env }) {
  const taskRes = runOrca(['orchestration', 'task-list', '--run', runId, '--json'], { cwd, env })
  const tasks = taskRes.ok && taskRes.json?.ok !== false ? taskRes.json?.result?.tasks : null
  if (!Array.isArray(tasks) || tasks.length === 0) return false
  if (!tasks.every(t => TERMINAL_TASK_STATUSES.has(t?.status))) return false
  const workerRes = runOrca(['orchestration', 'worker-list', '--run', runId, '--json'], { cwd, env })
  const workers = workerRes.ok && workerRes.json?.ok !== false ? workerRes.json?.result?.workers : null
  if (!Array.isArray(workers)) return false
  return workers.every(w => w?.liveness === 'exited' && TERMINAL_WORKER_STATES.has(w?.state))
}

export function handoffCoordinator(cwd, options = {}, env = process.env) {
  const baseDir = resolve(cwd || process.cwd())
  const explicitTarget = cleanSingleLine(options.target, 'target')
  const label = cleanSingleLine(options.label, 'label')
  const explicitRun = cleanSingleLine(options.run, 'run')
  const rev = cleanSingleLine(options.rev, 'rev')
  const explicitAgent = cleanSingleLine(options.agent, 'agent')
  const model = cleanSingleLine(options.model, 'model')
  const effort = cleanSingleLine(options.effort, 'effort')
  const retryLaunch = cleanSingleLine(options.retryLaunch, 'retry-launch')
  const cleanNote = options.note === undefined || options.note === null ? '' : String(options.note).replace(/\s+/g, ' ').trim()

  if (effort && !model) throw new Error('--effort 需要配合 --model 使用')

  const sessionId = envSessionId(env)
  const meta = sessionId ? readMeta(baseDir, sessionId) : {}
  if (meta.handedOffTo && !options.force && !options.dryRun && !retryLaunch) {
    throw new Error(`当前会话已交接至 ${meta.handedOffTo}（如需强行重开请加 --force）`)
  }

  const target = (explicitTarget || (sessionId ? readBound(baseDir, sessionId) : '') || '').trim()

  let detectedAgent = null
  let detectedWorktreeId = null
  if (env.ORCA_AGENT_SESSION_ID) {
    const showRes = runOrca(['agent', 'show', `orca_session_id:${env.ORCA_AGENT_SESSION_ID}`, '--json'], { cwd: baseDir, env })
    const place = showRes.ok ? showRes.json?.result?.places?.[0] : null
    detectedAgent = place?.agent || null
    detectedWorktreeId = place?.worktreeId || null
  }

  const envAgent =
    env.ANTIGRAVITY_CONVERSATION_ID ? 'antigravity' :
      (env.CODEX_SESSION_ID || env.CODEX_THREAD_ID) ? 'codex' :
        env.PI_SESSION_ID ? 'pi' :
          (env.CLAUDE_SESSION_ID || env.CLAUDECODE) ? 'claude' : null
  const agent = explicitAgent || detectedAgent || envAgent
  if (!agent) {
    throw new Error('无法识别当前执行端，请显式传入 --agent <id>（如 antigravity / codex）')
  }

  let runId = null
  if (!options.noRun) {
    if (explicitRun) {
      runId = explicitRun
    } else {
      const runRes = runOrca(['orchestration', 'run-current', '--full', '--json'], { cwd: baseDir, env })
      const runOk = runRes.ok && runRes.json?.ok !== false
      const run = runOk ? runRes.json?.result?.run : null
      const candidateRunId = run?.id || (runOk ? runRes.json?.result?.runId : null)
      if (candidateRunId && (!run?.coordinator_handle || matchesCurrentCoordinator(run.coordinator_handle, env))) {
        if (!isSettledRun(candidateRunId, { cwd: baseDir, env })) {
          runId = candidateRunId
        }
      }
    }
  }

  let worktreeSelector = null
  if (detectedWorktreeId) {
    worktreeSelector = detectedWorktreeId.startsWith('folder:') ? detectedWorktreeId : `id:${detectedWorktreeId}`
  } else {
    const wtRes = runOrca(['worktree', 'current', '--json'], { cwd: baseDir, env })
    worktreeSelector = wtRes.ok ? wtRes.json?.result?.worktree?.address?.worktree || null : null
    if (!worktreeSelector) {
      worktreeSelector = `path:${git(baseDir, 'rev-parse', '--show-toplevel') || baseDir}`
    }
  }

  const shortScope = [label, target].filter(Boolean).join(' ') || 'Coordinator'
  const newTitle = `▶ ${shortScope}`
  const oldTitle = target ? `✓ ${target} 已交接` : '✓ Coordinator 已交接'
  const skillPrefix = agent === 'codex' ? '$jsk-workflow-orca' : '/jsk-workflow-orca'

  const clauses = []
  const issueNum = target.replace(/^#/, '')
  if (/^\d+$/.test(issueNum)) {
    clauses.push(`先运行 node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs summary ${issueNum}${rev ? `（预期 rev ${rev}）` : ''}`)
  }
  if (runId) {
    clauses.push(`执行 orca orchestration run-use --id ${runId} 接管原 Run`)
  }
  if (target) {
    clauses.push(`执行 node .agents/skills/jsk-workflow-orca/scripts/hook.mjs bind '${target}' --role coordinator`)
  }
  clauses.push(cleanNote || '按最新快照与当前 Wave 行继续推进')
  const prompt = `${skillPrefix} 续接 ${shortScope}：${clauses.join('；')}`

  const launchArgs = ['agent', 'launch', '--agent', agent, '--focus', '--prompt', prompt, '--json']
  if (model) launchArgs.push('--model', model)
  if (effort) launchArgs.push('--effort', effort)
  if (retryLaunch) launchArgs.push('--retry-launch', retryLaunch)

  if (options.dryRun) {
    return { dryRun: true, agent, target: target || null, runId, newTitle, oldTitle, worktreeSelector, prompt, launchArgs }
  }

  const launchRes = runOrca(launchArgs, { cwd: baseDir, env, timeout: 30_000 })
  const launch = launchRes.json?.result?.launch || launchRes.json?.result
  const outcomeKind = launch?.outcome?.kind || (launchRes.json?.result?.agentTerminalHandle ? 'terminal' : null)
  const newSessionId = launch?.outcome?.sessionId || null
  const newHandle = launch?.outcome?.handle || newSessionId || launchRes.json?.result?.agentTerminalHandle || null
  const promptOutcome = launch?.prompt?.outcome || (launchRes.json?.result?.agentTerminalHandle ? 'unconfirmed' : null)
  if (!launchRes.ok || launchRes.json?.ok === false || !newHandle) {
    const opId = launchRes.json?.error?.operationId || launchRes.json?.result?.operationId || launchRes.json?.operationId || launch?.operationId || null
    const msg = launchRes.json?.error?.message || launchRes.stderr.trim() || launchRes.stdout.trim() || launchRes.error || 'orca agent launch 失败'
    appendJskEvent(baseDir, {
      kind: 'handoff',
      ok: false,
      agent,
      target: target || null,
      runId,
      sessionKey: sessionId ? sessionKey(sessionId) : null,
      error: String(msg).slice(0, 160)
    })
    throw new Error(`交接拉起新会话失败：${msg}${opId ? `；请用 --retry-launch ${opId} 重试，切勿裸重开` : ''}`)
  }

  const warnings = []
  const newRenameArgs = outcomeKind === 'terminal'
    ? ['terminal', 'rename', '--terminal', newHandle, '--title', newTitle, '--json']
    : ['chat', 'rename', '--session', newSessionId || newHandle, '--name', newTitle, '--json']
  const newRenameRes = runOrca(newRenameArgs, { cwd: baseDir, env })
  if (!newRenameRes.ok || newRenameRes.json?.ok === false) {
    warnings.push(`新标签改名失败：${newRenameRes.json?.error?.message || newRenameRes.stderr.trim() || newRenameRes.error || 'unknown'}`)
  }

  let selfRenameArgs = null
  if (env.ORCA_AGENT_SESSION_ID || env.ORCA_STRUCTURED_SESSION === '1') {
    selfRenameArgs = ['chat', 'rename', '--name', oldTitle, '--json']
  } else if (env.ORCA_TERMINAL_HANDLE) {
    selfRenameArgs = ['terminal', 'rename', '--terminal', env.ORCA_TERMINAL_HANDLE, '--title', oldTitle, '--json']
  }
  if (selfRenameArgs) {
    const selfRenameRes = runOrca(selfRenameArgs, { cwd: baseDir, env })
    if (!selfRenameRes.ok || selfRenameRes.json?.ok === false) {
      warnings.push(`旧标签改名失败：${selfRenameRes.json?.error?.message || selfRenameRes.stderr.trim() || selfRenameRes.error || 'unknown'}`)
    }
  }

  const comment = `活跃: ${shortScope}${runId ? ` · ${runId}` : ''}`
  const cardRes = runOrca(['worktree', 'set', '--worktree', worktreeSelector, '--comment', comment, '--json'], { cwd: baseDir, env })
  if (!cardRes.ok || cardRes.json?.ok === false) {
    warnings.push(`Worktree 卡片更新失败：${cardRes.json?.error?.message || cardRes.stderr.trim() || cardRes.error || 'unknown'}`)
  }

  if (sessionId) {
    writeMeta(baseDir, sessionId, { ...readMeta(baseDir, sessionId), handedOffTo: newHandle, handedOffAt: new Date().toISOString() })
    unbindTarget(baseDir, sessionId)
    cleanHandedOffPointers(pointerDir(baseDir), sessionId)
  }
  appendJskEvent(baseDir, {
    kind: 'handoff',
    ok: true,
    agent,
    target: target || null,
    runId,
    sessionKey: sessionId ? sessionKey(sessionId) : null,
    warningsCount: warnings.length
  })

  return { dryRun: false, agent, target: target || null, runId, newHandle, outcomeKind, promptOutcome, newTitle, oldTitle, worktreeSelector, warnings }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === '--help' || cmd === '-h') {
    console.log([
      'hook.mjs [bind <target> [--role <role>] | unbind | handoff [options] | doctor] [--root DIR]',
      '  (no args)        作为 stdin Hook 运行（支持 Codex / agy / Pi，fail-open）',
      '  bind <target>    绑定当前会话到票号（如 #1238，加 --role coordinator 开启 PreToolUse 硬护栏）',
      '  unbind           解除当前会话绑定并清理 role / compactionCount',
      '  handoff          自动拉起并聚焦新 Coordinator 会话、双改名标签、刷新卡片并解绑当前会话',
      '  doctor           检查挂载与实际入口、最近触发和四路自测，清理已交接超过 7 天的残留票号指针'
    ].join('\n'))
  } else if (cmd === 'handoff' && (rest.includes('--help') || rest.includes('-h'))) {
    console.log([
      'hook.mjs handoff [--label <wave>] [--note <text>] [--target <#issue>] [--rev <rev>]',
      '                 [--run <run_id> | --no-run] [--agent <id>] [--model <m> [--effort <e>]]',
      '                 [--retry-launch <opId>] [--dry-run] [--force] [--root DIR]',
      '  先用 checkpoint.mjs 同步快照，再调用本命令自动交接；成功后立即结束当前回合。'
    ].join('\n'))
  } else if (cmd === 'handoff') {
    try {
      const { values } = parseArgs({
        args: rest,
        allowPositionals: false,
        options: {
          root: { type: 'string' },
          target: { type: 'string' },
          label: { type: 'string' },
          note: { type: 'string' },
          rev: { type: 'string' },
          run: { type: 'string' },
          'no-run': { type: 'boolean' },
          agent: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
          'retry-launch': { type: 'string' },
          'dry-run': { type: 'boolean' },
          force: { type: 'boolean' }
        }
      })
      const cwd = values.root || process.cwd()
      const res = handoffCoordinator(cwd, {
        target: values.target,
        label: values.label,
        note: values.note,
        rev: values.rev,
        run: values.run,
        noRun: values['no-run'],
        agent: values.agent,
        model: values.model,
        effort: values.effort,
        retryLaunch: values['retry-launch'],
        dryRun: values['dry-run'],
        force: values.force
      })
      if (res.dryRun) {
        console.log([
          `[dry-run] agent=${res.agent} target=${res.target || '(未绑定)'} run=${res.runId || '(无活跃 Run)'}`,
          `新标签: ${res.newTitle} | 旧标签: ${res.oldTitle}`,
          `Worktree: ${res.worktreeSelector}`,
          `Prompt: ${res.prompt}`,
          `Args: ${JSON.stringify(res.launchArgs)}`
        ].join('\n'))
      } else {
        const lines = [
          `已交接至新会话: ${res.newHandle} (${res.outcomeKind || 'unknown'}, prompt=${res.promptOutcome || 'unknown'})`,
          `新标签: ${res.newTitle} | 旧标签: ${res.oldTitle}${res.runId ? ` | Run: ${res.runId}` : ''}`,
          `Worktree: ${res.worktreeSelector}`
        ]
        if (res.warnings.length) lines.push(...res.warnings.map(w => `[WARN] ${w}`))
        lines.push('旧会话已解绑，请立即结束本回合，不再派工或操作。')
        console.log(lines.join('\n'))
      }
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  } else if (cmd === 'bind' || cmd === 'unbind' || cmd === 'doctor') {
    try {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { root: { type: 'string' }, role: { type: 'string' } }
      })
      const cwd = values.root || process.cwd()
      if (cmd === 'bind') {
        const res = bindTarget(cwd, positionals[0], envSessionId(), { role: values.role })
        console.log(res.bound ? `已绑定 ${res.target}${res.role ? ` (role=${res.role})` : ''}` : res.reason)
      } else if (cmd === 'unbind') {
        unbindTarget(cwd)
        console.log('已解除会话绑定')
      } else {
        const ok = runDoctor(cwd)
        if (!ok) process.exitCode = 1
      }
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  } else {
    try {
      const event = JSON.parse(readFileSync(0, 'utf8'))
      console.log(JSON.stringify(reminder(event)))
    } catch (error) {
      recordLastFire(process.cwd(), {
        client: 'unknown',
        event: null,
        source: null,
        bound: null,
        injected: false,
        error: error.message
      })
      console.log('{}')
    }
  }
}
