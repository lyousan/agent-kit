#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 500 })
  return res.status === 0 ? res.stdout.trim() || null : null
}

function pointerPath(cwd, sessionId) {
  const gitDir = git(cwd, 'rev-parse', '--absolute-git-dir')
  const base = gitDir ? join(gitDir, 'jsk-sessions') : join(cwd, '.jsk', 'sessions')
  const key = createHash('sha256').update(sessionId).digest('hex')
  return join(base, key)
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
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomBytes(4).toString('hex')
  writeFileSync(tmp, clean + '\n', { mode: 0o600 })
  renameSync(tmp, file)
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

// shortcut: checks the last 3 transcript lines for a fresh CHECKPOINT without storing state; upgrade to tracking step_index if agy appends more metadata lines before PreInvocation.
function hasRecentCheckpoint(transcriptPath) {
  if (!transcriptPath) return false
  const lines = readFileSync(transcriptPath, 'utf8').trimEnd().split('\n').slice(-3)
  return lines.some(line => {
    if (!line.includes('"CHECKPOINT"')) return false
    try {
      const record = JSON.parse(line)
      return record.type === 'CHECKPOINT' && Number.isInteger(record.step_index)
    } catch {
      return false
    }
  })
}

export function reminder(event) {
  const agy = Boolean(event?.hookEventName)
  const pi = event?.client === 'pi' && !agy
  if (agy) {
    if (event.hookEventName === 'PreInvocation' && !hasRecentCheckpoint(event.transcriptPath)) return {}
    if (!['SessionStart', 'PreInvocation'].includes(event.hookEventName)) return {}
  } else if ((!pi && event?.hook_event_name !== 'SessionStart') || !['compact', 'resume'].includes(event?.source)) {
    return {}
  }

  const sessionId = agy ? event.conversationId : event.session_id
  const bound = typeof sessionId === 'string' ? readBound(event.cwd, sessionId) : null
  const branch = event.cwd ? git(event.cwd, 'branch', '--show-current') : null
  const scope = [bound && `任务 ${bound}`, branch && `(${branch})`].filter(Boolean).join(' ')
  const banner = 'jsk · 会话已压缩或续接' + (scope ? ` · ${scope}` : '')
  const text = bound
    ? `当前会话绑定任务 ${bound}。继续改动前先核对：1) AGENTS.md 与 ${bound} 执行快照/当前 Wave 行；2) 用户约束、暂停状态与停止点；3) git status 与工作树实际现场；4) 派工后结束回合等唤醒（禁 sleep/轮询），查编排用法走 orca skills get orchestration。`
    : '继续改动前先核对：1) AGENTS.md 与当前任务/Issue 最新评论；2) 用户约束、暂停状态与停止点；3) git status 与工作树实际现场；4) 派工后结束回合等唤醒（禁 sleep/轮询），查编排用法走 orca skills get orchestration。'
  if (agy) return { injectSteps: [{ systemMessage: { systemMessage: `${banner}\n${text}` } }] }
  if (pi) return { ...(bound && { issue: bound }), systemMessage: banner, additionalContext: text }
  return { systemMessage: banner, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${banner}\n${text}` } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'bind' || cmd === 'unbind') {
    try {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { root: { type: 'string' } } })
      const cwd = values.root || process.cwd()
      if (cmd === 'bind') {
        const res = bindTarget(cwd, positionals[0])
        console.log(res.bound ? `已绑定 ${res.target}` : res.reason)
      } else {
        unbindTarget(cwd)
        console.log('已解除会话绑定')
      }
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  } else {
    try {
      console.log(JSON.stringify(reminder(JSON.parse(readFileSync(0, 'utf8')))))
    } catch {
      console.log('{}')
    }
  }
}
