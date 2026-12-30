#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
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

export function bindTarget(cwd, target, sessionId = envSessionId()) {
  if (!sessionId) return { bound: false, reason: '缺少会话环境变量，压缩后可手动恢复' }
  const clean = String(target || '').trim()
  if (!clean || /[\r\n]/.test(clean)) throw new Error('绑定目标必须为非空单行标识（如 #1238）')
  const file = pointerPath(cwd, sessionId)
  writeAtomic(file, clean + '\n')
  return { bound: true, target: clean, file }
}

export function unbindTarget(cwd, sessionId = envSessionId()) {
  if (!sessionId) return { unbound: false }
  const file = pointerPath(cwd, sessionId)
  rmSync(file, { force: true })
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

  let mode = null
  if (agy) {
    if (eventName === 'SessionStart') {
      const maxStep = latestCheckpointStep(event.transcriptPath)
      if (maxStep !== null) {
        if (!dryRun && cwd && validSessionId) {
          const meta = readMeta(cwd, validSessionId)
          writeMeta(cwd, validSessionId, { ...meta, lastCheckpointStep: maxStep })
        }
        mode = 'post'
      }
    } else if (eventName === 'PostCompact') {
      mode = 'post'
    } else if (eventName === 'PreCompact') {
      mode = 'pre'
    } else if (eventName === 'PreInvocation') {
      const meta = !dryRun && cwd && validSessionId ? readMeta(cwd, validSessionId) : {}
      const lastStep = Number.isInteger(meta.lastCheckpointStep) ? meta.lastCheckpointStep : -1
      const maxStep = latestCheckpointStep(event.transcriptPath)
      if (maxStep !== null && maxStep > lastStep) {
        if (!dryRun && cwd && validSessionId) writeMeta(cwd, validSessionId, { ...meta, lastCheckpointStep: maxStep })
        mode = 'post'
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
  } else if ((pi || event?.hook_event_name === 'SessionStart') && ['compact', 'resume'].includes(source)) {
    mode = 'post'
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

export function codexHookTrust(configPath, hooksFile) {
  let hooksCfg
  try {
    hooksCfg = JSON.parse(readFileSync(hooksFile, 'utf8'))
  } catch {
    return null
  }
  const groups = hooksCfg?.hooks?.SessionStart
  if (!Array.isArray(groups)) return null
  const targets = []
  for (let mIdx = 0; mIdx < groups.length; mIdx++) {
    const hooks = groups[mIdx]?.hooks
    if (!Array.isArray(hooks)) continue
    for (let hIdx = 0; hIdx < hooks.length; hIdx++) {
      if (typeof hooks[hIdx]?.command === 'string' && hooks[hIdx].command.includes('hook.mjs')) {
        targets.push(`[hooks.state."${hooksFile}:session_start:${mIdx}:${hIdx}"]`)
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

function checkHookConfig(file) {
  if (!file || !existsSync(file)) return { exists: false, configured: false }
  try {
    const content = readFileSync(file, 'utf8')
    return { exists: true, configured: content.includes('hook.mjs') }
  } catch {
    return { exists: true, configured: false }
  }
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
  const globalCodexTrust = codexHookTrust(codexConfigFile, globalCodexFile)
  const repoCodexTrust = repoCodexFile && codexHookTrust(codexConfigFile, repoCodexFile)
  const repoAgy = checkHookConfig(repoAgyFile)
  const globalAgy = checkHookConfig(globalAgyFile)
  const lockEntry = readSkillLockEntry(baseDir)
  const drift = checkSkillDrift(baseDir, lockEntry)
  const lockStatus = !lockEntry ? '未检测到 v2 skills-lock.json 中的 jsk-workflow-orca 哈希' : (drift || '一致')

  const fmtCfg = cfg => cfg.configured ? '已挂载 hook.mjs' : (cfg.exists ? '存在但未引用 hook.mjs' : '不存在')
  const fmtCodexCfg = (file, trust) => {
    if (trust) return `已配置 SessionStart hook.mjs (config.toml: ${trust})`
    return existsSync(file) ? '未识别到有效的 SessionStart hook.mjs' : '不存在'
  }
  const lines = [
    `Git root: ${gitRoot || '(非 Git 仓库)'}`,
    `共享会话目录: ${sessionsDir}`,
    `Worktree 类型: ${isLinkedWorktree ? 'linked worktree' : (gitRoot ? 'main worktree' : 'non-git')}`,
    `当前会话 ID: ${sessionId || '(未检测到环境变量)'}`,
    `绑定票号: ${bound || '(未绑定)'}`,
    `软水位阈值 (JSK_SOFT_WARN_BYTES): ${warnBytes > 0 ? `${warnBytes} bytes` : '已关闭 (0)'}`,
    `技能锁一致性 (skills-lock.json): ${lockStatus}`,
    'Hook 挂载检查:',
    `  - ${globalCodexFile}: ${fmtCodexCfg(globalCodexFile, globalCodexTrust)}`,
    `  - ${repoCodexFile || '<root>/.codex/hooks.json'}: ${repoCodexFile ? fmtCodexCfg(repoCodexFile, repoCodexTrust) : '不适用（非 Git 仓）'}`,
    `  - ${repoAgyFile || '<root>/.agents/hooks.json'}: ${repoAgyFile ? fmtCfg(repoAgy) : '不适用（非 Git 仓）'}`,
    `  - ${globalAgyFile}: ${fmtCfg(globalAgy)}`
  ]
  if (repoCodexTrust) {
    lines.push(`  [WARN] 仓内 Codex Hook 按绝对 worktree 路径记录 /hooks 授权。可在 ${globalCodexFile} 配置带守卫的 Hook，验证后移除仓内重复的 jsk 条目。`)
  }
  if (globalCodexTrust && globalCodexTrust !== 'enabled') {
    lines.push(`  [WARN] 全局 ${globalCodexFile} 当前状态为 ${globalCodexTrust}；请在 Codex 中执行 /hooks 核准启用。`)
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

  lines.push(
    '三路内存自测:',
    `  - Codex SessionStart(compact): ${codexOk ? 'PASS' : 'FAIL'}`,
    `  - Agy PreInvocation(CHECKPOINT+5): ${agyOk ? 'PASS' : 'FAIL'}`,
    `  - Pi resume: ${piOk ? 'PASS' : 'FAIL'}`
  )
  console.log(lines.join('\n'))
  return codexOk && agyOk && piOk
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === '--help' || cmd === '-h') {
    console.log([
      'hook.mjs [bind <target> | unbind | doctor] [--root DIR]',
      '  (no args)        作为 stdin Hook 运行（支持 Codex / agy / Pi，fail-open）',
      '  bind <target>    绑定当前会话到票号（如 #1238，写入共享 git-common-dir/jsk-sessions）',
      '  unbind           解除当前会话绑定',
      '  doctor           检查共享目录、挂载配置、last-fire-<client>.json 与三路内存自测'
    ].join('\n'))
  } else if (cmd === 'bind' || cmd === 'unbind' || cmd === 'doctor') {
    try {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { root: { type: 'string' } } })
      const cwd = values.root || process.cwd()
      if (cmd === 'bind') {
        const res = bindTarget(cwd, positionals[0])
        console.log(res.bound ? `已绑定 ${res.target}` : res.reason)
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
