import { readFileSync } from 'node:fs'
import { digest, projectAt } from './project.mjs'
import { claims, verifyScope } from './claims.mjs'
import { findRun, withStore } from './store.mjs'

export function rememberSession(member) {
  const ids = [process.env.CODEX_SESSION_ID, process.env.CODEX_THREAD_ID,
    process.env.ANTIGRAVITY_CONVERSATION_ID, process.env.PI_SESSION_ID,
    process.env.ORCA_AGENT_SESSION_ID, process.env.ORCA_TERMINAL_HANDLE].filter(Boolean)
  if (member.session) member.pastSessions = [...new Set([...(member.pastSessions || []), ...member.session.keys])]
  member.session = ids.length ? {keys: [...new Set(ids.map(digest))], at: Date.now()} : undefined
}

function afterCompression(event, session) {
  if (!event.transcriptPath) return false
  const lines = readFileSync(event.transcriptPath, 'utf8').split('\n')
  for (const line of lines.reverse()) {
    if (!line.includes('"CHECKPOINT"')) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record.type === 'CHECKPOINT' && Number.isInteger(record.step_index)) {
      return Date.parse(record.created_at) > session.at
    }
  }
  return false
}

// A reminder can only locate an active binding. It never issues or confirms one.
export function sessionHint(event) {
  const agy = Boolean(event.hookEventName)
  const pi = event.client === 'pi' && !agy
  if (agy ? !['SessionStart', 'PreInvocation'].includes(event.hookEventName) :
    (!pi && event.hook_event_name !== 'SessionStart') || !['compact', 'resume'].includes(event.source)) return {}
  const id = agy ? event.conversationId : event.session_id
  if (typeof id !== 'string' || !id || !event.cwd) return {}
  const project = projectAt(event.cwd)
  const {member} = withStore(project, 'hook', db => {
    const local = claims(db).find(item => item.root === project.root)
    if (!local) return {}
    const run = findRun(db, local.id)
    const step = local.dispatch && run.dispatches.find(item => item.id === local.dispatch)
    if (step && step.state !== 'active') return {}
    const session = (step || run).session
    if (!session?.keys.includes(digest(id))) return {}
    return {member: {id: run.id, dispatch: local.dispatch, state: run.state, write: local.write, session}}
  })
  if (!member || (event.hookEventName === 'PreInvocation' && !afterCompression(event, member.session))) return {}
  verifyScope(project, member)
  const banner = 'jsk · ' + member.state + ' · Run ' + member.id + (member.dispatch ? ' · 派工 ' + member.dispatch : '')
  const text = '先用 /jsk-swarm 继续当前任务。重读 AGENTS.md、固定 Skill 和工作包，核对控制、未决、角色与停止点。以当前工作树最新 status 为准，确认恢复后再工作，解除暂停需另行授权。'
  if (agy) return {injectSteps: [{systemMessage: {systemMessage: banner + '\n' + text}}]}
  if (pi) return {issue: member.id, systemMessage: banner, additionalContext: text}
  return {systemMessage: banner, hookSpecificOutput: {hookEventName: 'SessionStart', additionalContext: banner + '\n' + text}}
}
