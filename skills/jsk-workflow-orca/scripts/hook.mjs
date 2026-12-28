#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

function gitBranch(cwd) {
  if (!cwd) return null
  const res = spawnSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8', timeout: 500 })
  return res.status === 0 ? res.stdout.trim() || null : null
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

  const branch = gitBranch(event.cwd)
  const banner = 'jsk · 会话已压缩或续接' + (branch ? ` (${branch})` : '')
  const text = '继续改动前先核对：1) AGENTS.md 与当前任务/Issue 最新评论；2) 用户约束、暂停状态与停止点；3) git status 与工作树实际现场。'
  if (agy) return { injectSteps: [{ systemMessage: { systemMessage: `${banner}\n${text}` } }] }
  if (pi) return { systemMessage: banner, additionalContext: text }
  return { systemMessage: banner, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${banner}\n${text}` } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(reminder(JSON.parse(readFileSync(0, 'utf8')))))
  } catch {
    console.log('{}')
  }
}
