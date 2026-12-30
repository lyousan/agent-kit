#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const DEFAULT_SOFT_WARN_BYTES = 250_000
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

function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, content, { mode: 0o600 })
  renameSync(tmp, file)
}

function envSessionId() {
  const env = process.env
  return env.CODEX_SESSION_ID || env.CODEX_THREAD_ID || env.ANTIGRAVITY_CONVERSATION_ID ||
    env.PI_SESSION_ID || env.ORCA_AGENT_SESSION_ID || env.JSK_SESSION_ID || null
}

export function bindTarget(cwd, target, sessionId = envSessionId(), { role } = {}) {
  if (!sessionId) return { bound: false, reason: '缺少会话环境变量，压缩后可手动恢复' }
  const clean = String(target || '').trim()
  if (!clean || /[\r\n]/.test(clean)) throw new Error('绑定目标必须为非空单行标识（如 #1238）')
  const file = pointerPath(cwd, sessionId)
  writeAtomic(file, clean + '\n')
  const cleanRole = role ? String(role).trim().toLowerCase() : null
  if (cleanRole) {
    if (!/^[a-z][a-z0-9_-]*$/.test(cleanRole)) throw new Error(`无效角色标识：${role}`)
    const meta = readMeta(cwd, sessionId)
    writeMeta(cwd, sessionId, { ...meta, role: cleanRole })
  }
  return { bound: true, target: clean, ...(cleanRole ? { role: cleanRole } : {}), file }
}

export function unbindTarget(cwd, sessionId = envSessionId()) {
  if (!sessionId) return { unbound: false }
  const file = pointerPath(cwd, sessionId)
  rmSync(file, { force: true })
  const meta = readMeta(cwd, sessionId)
  if ('role' in meta || 'compactionCount' in meta) {
    const { role: _role, compactionCount: _compactionCount, ...rest } = meta
    if (Object.keys(rest).length) writeMeta(cwd, sessionId, rest)
    else rmSync(metaPath(cwd, sessionId), { force: true })
  }
  return { unbound: true, file }
}

function readBound(cwd, sessionId) {
  if (!cwd || !sessionId) return null
  const file = pointerPath(cwd, sessionId)
  if (!existsSync(file)) return null
  return readFileSync(file, 'utf8').trim() || null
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
  if (!cwd || !sessionId) return
  try {
    writeAtomic(metaPath(cwd, sessionId), JSON.stringify(meta) + '\n')
  } catch {}
}

function recordLastFire(cwd, entry) {
  try {
    writeAtomic(lastFirePath(cwd || process.cwd(), entry.client || 'unknown'), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n')
  } catch {}
}

// shortcut: validates skills-lock.json v2 (skills@1.12.2) hash only; degrades to no-op on other lock versions.
function readSkillLockEntry(cwd) {
  if (!cwd) return null
  const root = git(cwd, 'rev-parse', '--show-toplevel') || resolve(cwd)
  const lockPath = join(root, 'skills-lock.json')
  if (!existsSync(lockPath)) return null
  let lock
  try {
    lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  } catch {
    return null
  }
  const expectedHash = lock?.version === 2 ? lock?.skills?.['jsk-workflow-orca']?.computedHash : null
  if (typeof expectedHash !== 'string' || !expectedHash) return null
  return { root, expectedHash }
}

export function checkSkillDrift(cwd, entry = readSkillLockEntry(cwd)) {
  if (!entry) return null
  const skillDir = join(entry.root, '.agents', 'skills', 'jsk-workflow-orca')
  if (!existsSync(skillDir)) {
    return '本地 .agents/skills/jsk-workflow-orca 缺失（与 skills-lock.json 不一致），请先同步仓内技能'
  }
  const files = []
  try {
    for (const item of readdirSync(skillDir, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) continue
      const rel = relative(skillDir, join(item.parentPath, item.name)).split(sep).join('/')
      if (SKILL_LOCK_IGNORED_RE.test(rel)) continue
      if (!item.isFile()) {
        return '⚠️ 本地 .agents/skills/jsk-workflow-orca 含非普通文件，与 skills-lock.json 不一致，请先同步技能'
      }
      files.push(rel)
    }
  } catch {
    return null
  }
  if (!files.includes('SKILL.md')) {
    return '本地 .agents/skills/jsk-workflow-orca 缺失 SKILL.md（与 skills-lock.json 不一致），请先同步技能'
  }
  const hash = createHash('sha256')
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  try {
    for (const rel of files) {
      let data = readFileSync(join(skillDir, rel))
      if (!data.includes(0) && data.includes('\r\n')) {
        data = Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
      }
      hash.update(`${rel}\0${data.length}\0`).update(data)
    }
  } catch {
    return null
  }
  return hash.digest('hex') === entry.expectedHash
    ? null
    : '⚠️ 本地 .agents/skills/jsk-workflow-orca 落后于 skills-lock.json，继续前请先同步技能（如 just skills-install 或从主 worktree 同步）'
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

function softWarnThreshold() {
  const raw = process.env.JSK_SOFT_WARN_BYTES
  if (raw === undefined || raw.trim() === '') return DEFAULT_SOFT_WARN_BYTES
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_SOFT_WARN_BYTES
  return n <= 0 ? 0 : Math.floor(n)
}

function buildMessage(mode, bound, branch) {
  const scope = [bound && `任务 ${bound}`, branch && `(${branch})`].filter(Boolean).join(' ')
  if (mode === 'pre') {
    const banner = 'jsk · 会话即将压缩' + (scope ? ` · ${scope}` : '')
    const text = bound
      ? `压缩前请尽快：1) 用 checkpoint.mjs 同步 ${bound} 执行快照与当前 Wave 行；2) 核对未决约束、停止点与在途任务 ID；3) 如接近上限且当前波次已收口，建议主动交接新会话。`
      : '压缩前请记录当前任务的进度、未决约束、验证结果与停止点。'
    return { banner, text }
  }
  if (mode === 'softwarn') {
    const banner = 'jsk · 上下文接近压缩水位' + (scope ? ` · ${scope}` : '')
    const text = `transcript 已达软水位阈值。建议立即：1) 用 checkpoint.mjs 同步 ${bound} 执行快照与当前 Wave 行；2) 在自动压缩前于当前收口点主动交接新会话（单会话仅提醒一次，设 JSK_SOFT_WARN_BYTES=0 可关闭）。`
    return { banner, text }
  }
  const banner = 'jsk · 会话已压缩或续接' + (scope ? ` · ${scope}` : '')
  const text = bound
    ? `当前会话绑定任务 ${bound}。继续改动前先核对：1) AGENTS.md 与 ${bound} 执行快照/当前 Wave 行；2) 用户约束、暂停状态与停止点；3) git status 与工作树实际现场；4) 派工后结束回合等唤醒（禁 sleep/轮询），查编排用法走 orca skills get orchestration。`
    : '继续改动前先核对 AGENTS.md、当前任务与用户约束、暂停状态与停止点、git status 与工作树实际现场。'
  return { banner, text }
}

const SHELL_TOOLS = new Set(['Bash', 'exec', 'exec_command', 'shell_command', 'run_command', 'mcp_agy-fast_fast_run_checks'])
const WRITE_TOOLS = new Set(['edit_file', 'write_file', 'apply_patch', 'Edit', 'Write', 'mcp_agy-fast_fast_apply_edits'])
const CMD_PREFIX = String.raw`(?:^|[\r\n;&|(\x60]|(?:ba|z)?sh\s+-\w*c\s+['"]?)\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+|env|rtk|command|time)\s+)*`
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
const POLL_LOOP_RE = new RegExp(
  `${CMD_PREFIX}(?:sleep\\s+\\d+|while\\s+true\\b[\\s\\S]*\\b(?:orca|gh\\s+(?:run|pr))\\b)`
)
const PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm
const DEFAULT_HARD_HANDOFF_BYTES = 500_000

function isCoordinatorSession(meta) {
  return meta?.role === 'coordinator' || process.env.JSK_ROLE === 'coordinator'
}

function hardHandoffThreshold() {
  const raw = process.env.JSK_HARD_HANDOFF_BYTES
  if (raw === undefined || raw.trim() === '') return DEFAULT_HARD_HANDOFF_BYTES
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_HARD_HANDOFF_BYTES
  return n <= 0 ? 0 : Math.floor(n)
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
  if (process.env.JSK_COORDINATOR_GUARD === '0') return {}
  if (!isCoordinatorSession(meta)) return {}

  const toolName = String(agy ? (event?.toolCall?.name || '') : (event?.tool_name || event?.toolName || ''))
  const toolArgs = agy ? (event?.toolCall?.args || {}) : (event?.tool_input || event?.toolInput || {})
  const cmdText = extractCommandText(toolArgs)
  const scope = bound ? `（当前绑定 ${bound}）` : ''
  let reason = null

  if (toolName === 'write_stdin' || ((SHELL_TOOLS.has(toolName) || cmdText) && POLL_LOOP_RE.test(cmdText))) {
    reason = `Coordinator 硬护栏${scope}：禁止 sleep / write_stdin / 循环轮询 Worker 或 CI。请结束回合等待 Orca 唤醒，或改用 merge-gate.mjs --watch。`
  } else if (SHELL_TOOLS.has(toolName) && HEAVY_BUILD_RE.test(cmdText)) {
    reason = `Coordinator 硬护栏${scope}：纯调度器禁止亲自执行重型构建/验证命令。请派给 Implementer 或验证 Worker 执行并回传 ≤20 行回执。`
  } else if (WRITE_TOOLS.has(toolName) || cmdText.includes('*** Update File:') || cmdText.includes('*** Add File:') || cmdText.includes('*** Delete File:')) {
    const targetBase = resolve((typeof toolArgs?.cwd === 'string' && toolArgs.cwd.trim()) || cwd || process.cwd())
    const gitRoot = git(targetBase, 'rev-parse', '--show-toplevel')
    const worktreeRoot = gitRoot ? realPathNearest(gitRoot) : null
    const blockedHit = extractWriteTargets(toolArgs).find(p => isBlockedWritePath(p, targetBase, worktreeRoot))
    if (blockedHit) {
      reason = `Coordinator 硬护栏${scope}：禁止直接改写当前 worktree 或仓内文件（${blockedHit}）；仅放行 /tmp/ 与 /chat-scratch/ 临时草稿，请派发 Implementer / Fixer 在独立 worktree 中修改。`
    }
  }

  if (!reason && SHELL_TOOLS.has(toolName) && /\borca\s+orchestration\s+worker-start\b/.test(cmdText)) {
    const compactions = Number(meta?.compactionCount) || 0
    const hardBytes = hardHandoffThreshold()
    let transcriptSize = 0
    const transcriptPath = agy ? event?.transcriptPath : event?.transcript_path
    if (hardBytes > 0 && transcriptPath) {
      try {
        transcriptSize = statSync(transcriptPath).size
      } catch {}
    }
    if (compactions >= 1 || (hardBytes > 0 && transcriptSize >= hardBytes)) {
      const trigger = compactions >= 1 ? `compactionCount=${compactions}` : `transcript=${transcriptSize}B >= ${hardBytes}B`
      reason = `Coordinator 硬护栏${scope}：已命中硬交接阈值（${trigger}），禁止继续派发新 Worker。请先用 checkpoint.mjs 同步快照，再换新会话接力。`
    }
  }

  if (!dryRun) {
    recordLastFire(cwd || process.cwd(), {
      client: agy ? 'agy' : 'codex',
      event: 'PreToolUse',
      tool: toolName,
      bound: bound || null,
      injected: Boolean(reason)
    })
  }
  return reason ? preToolDeny(agy, reason) : {}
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
      } else if (bound && event.transcriptPath) {
        const warnBytes = softWarnThreshold()
        if (warnBytes > 0 && (dryRun || meta.softWarned !== true)) {
          let size = 0
          try {
            size = statSync(event.transcriptPath).size
          } catch {}
          if (size >= warnBytes) {
            if (!dryRun && cwd && validSessionId) writeMeta(cwd, validSessionId, { ...meta, softWarned: true })
            mode = 'softwarn'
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
  const drift = isSessionStart && cwd ? checkSkillDrift(cwd) : null
  const injected = Boolean(mode || drift)
  if (!dryRun) {
    recordLastFire(cwd || process.cwd(), { client, event: eventName, source, bound, injected })
  }
  if (!injected) return {}

  let banner
  let text
  if (mode) {
    const branch = cwd ? git(cwd, 'branch', '--show-current') : null
    ;({ banner, text } = buildMessage(mode, bound, branch))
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

export function codexHookTrust(configPath, hooksFile, eventName = 'SessionStart') {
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
  const targets = []
  for (let mIdx = 0; mIdx < groups.length; mIdx++) {
    const hooks = groups[mIdx]?.hooks
    if (!Array.isArray(hooks)) continue
    for (let hIdx = 0; hIdx < hooks.length; hIdx++) {
      if (typeof hooks[hIdx]?.command === 'string' && hooks[hIdx].command.includes('hook.mjs')) {
        targets.push(`[hooks.state."${hooksFile}:${stateKey}:${mIdx}:${hIdx}"]`)
      }
    }
  }
  if (!targets.length) return null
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
      current = targets.includes(line) ? line : null
      if (current && !states.has(current)) states.set(current, null)
      continue
    }
    if (!current) continue
    const m = line.match(/^enabled\s*=\s*(true|false)\b/)
    if (m) states.set(current, m[1] === 'true')
  }
  if (!states.size) return 'untrusted'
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

function checkHookConfig(file) {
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
  return { exists: true, configured: events.length > 0, events, hasPreToolUse: events.includes('PreToolUse') }
}

function runDoctor(cwd) {
  const baseDir = resolve(cwd || process.cwd())
  const gitRoot = git(baseDir, 'rev-parse', '--show-toplevel')
  const gitDirRaw = git(baseDir, 'rev-parse', '--git-dir')
  const commonDirRaw = git(baseDir, 'rev-parse', '--git-common-dir')
  const isLinkedWorktree = Boolean(gitDirRaw && commonDirRaw && resolve(baseDir, gitDirRaw) !== resolve(baseDir, commonDirRaw))
  const sessionsDir = pointerDir(baseDir)
  const sessionId = envSessionId()
  const bound = sessionId ? readBound(baseDir, sessionId) : null
  const warnBytes = softWarnThreshold()

  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
  const globalCodexFile = join(codexHome, 'hooks.json')
  const codexConfigFile = join(codexHome, 'config.toml')
  const repoCodexFile = gitRoot ? join(gitRoot, '.codex', 'hooks.json') : null
  const repoAgyFile = gitRoot ? join(gitRoot, '.agents', 'hooks.json') : null
  const globalAgyFile = join(homedir(), '.gemini', 'config', 'hooks.json')
  const globalCodexSession = codexHookTrust(codexConfigFile, globalCodexFile, 'SessionStart')
  const globalCodexPreTool = codexHookTrust(codexConfigFile, globalCodexFile, 'PreToolUse')
  const repoCodexSession = repoCodexFile && codexHookTrust(codexConfigFile, repoCodexFile, 'SessionStart')
  const repoCodexPreTool = repoCodexFile && codexHookTrust(codexConfigFile, repoCodexFile, 'PreToolUse')
  const repoAgy = checkHookConfig(repoAgyFile)
  const globalAgy = checkHookConfig(globalAgyFile)
  const lockEntry = readSkillLockEntry(baseDir)
  const drift = checkSkillDrift(baseDir, lockEntry)
  const lockStatus = !lockEntry ? '未检测到 v2 skills-lock.json 中的 jsk-workflow-orca 哈希' : (drift || '一致')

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
  const codexPreToolTrust = globalCodexPreTool || repoCodexPreTool
  if (!codexPreToolTrust) preToolIssues.push('Codex 未挂载 PreToolUse')
  else if (codexPreToolTrust !== 'enabled') preToolIssues.push(`Codex PreToolUse 状态为 ${codexPreToolTrust}`)
  if (gitRoot && !repoAgy.hasPreToolUse) preToolIssues.push('仓内 .agents/hooks.json 未挂载或未启用 PreToolUse')

  const lines = [
    `Git root: ${gitRoot || '(非 Git 仓库)'}`,
    `共享会话目录: ${sessionsDir}`,
    `Worktree 类型: ${isLinkedWorktree ? 'linked worktree' : (gitRoot ? 'main worktree' : 'non-git')}`,
    `当前会话 ID: ${sessionId || '(未检测到环境变量)'}`,
    `绑定票号: ${bound || '(未绑定)'}`,
    `软水位阈值 (JSK_SOFT_WARN_BYTES): ${warnBytes > 0 ? `${warnBytes} bytes` : '已关闭 (0)'}`,
    `技能锁一致性 (skills-lock.json): ${lockStatus}`,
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === '--help' || cmd === '-h') {
    console.log([
      'hook.mjs [bind <target> [--role <role>] | unbind | doctor] [--root DIR]',
      '  (no args)        作为 stdin Hook 运行（支持 Codex / agy / Pi，fail-open）',
      '  bind <target>    绑定当前会话到票号（如 #1238，加 --role coordinator 开启 PreToolUse 硬护栏）',
      '  unbind           解除当前会话绑定并清理 role / compactionCount',
      '  doctor           检查共享目录、挂载配置、last-fire-<client>.json 与四路内存自测'
    ].join('\n'))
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
