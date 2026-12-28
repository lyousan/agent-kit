import { readFileSync } from 'node:fs'
import { check, digest, projectAt } from './project.mjs'
import { claims, verifyScope } from './claims.mjs'
import { findRun, withStore } from './store.mjs'

export function sessionId() {
  const env = process.env
  const native = env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.ANTIGRAVITY_CONVERSATION_ID || env.PI_SESSION_ID
  const host = env.ORCA_AGENT_SESSION_ID || env.ORCA_TERMINAL_HANDLE
  if (native || host) return digest(JSON.stringify([native, host]))
  if (env.JSK_SESSION_ID) return digest(env.JSK_SESSION_ID)
}

export function checkRecipient(run, actor) {
  const busy = run.dispatches.some(item => ['active', 'reserved'].includes(item.state) &&
    (item.session?.actor === actor || item.recipient === actor))
  check(actor !== run.session?.actor && !busy, 'WRONG_RECIPIENT', '请核对接收者与当前协调及实施会话')
}

export function workerKey(run, item, actor) {
  return run.id + '.' + item.id + '.' + digest(JSON.stringify([actor, item.generation || 1]))
}

export function receiverKey(run, actor) {
  return digest(JSON.stringify([run.binding, run.handoff.id, actor]))
}

// Resolve only the current worktree. The writer rechecks the resulting grant in its transaction.
export function bindSession(project, command, args) {
  const actor = sessionId()
  check(actor, 'SESSION_REQUIRED', '请使用有会话标识的宿主，或在独立终端一次设置并保留 JSK_SESSION_ID')
  if (command === 'accept' || command === 'handoff claim' || args.takeover ||
      (command === 'handoff prepare' && args.run) || command.startsWith('control ')) {
    args.actor = actor
    return
  }
  const {run, step} = withStore(project, 'status', db => {
    const local = claims(db).find(c => c.root === project.root)
    const prior = args.request && db.prepare('SELECT run FROM requests WHERE key=?').get(args.request)
    const id = args.run || prior?.run || local?.id
    if (!id) return {}
    const run = findRun(db, id)
    const step = run.dispatches?.findLast(d => d.root === project.root && d.session?.actor === actor)
    return {run, step}
  })
  check(run, 'NO_SESSION', '请查 status，核对原工作树与在途 Run')
  if (run.root === project.root && run.handoff?.recipient === actor &&
      (command === 'handoff confirm' || command.endsWith('reconcile'))) {
    args.claim = receiverKey(run, actor)
    args.run = run.id
    return
  }
  const member = run.root === project.root ? run : step
  check(member?.session?.actor === actor, 'STALE_BINDING', '请回到原会话，或核实停写并按接管规约恢复')
  args.binding = member === run ? run.binding : workerKey(run, member, actor)
}

export function rememberSession(member) {
  const ids = [process.env.CODEX_SESSION_ID, process.env.CODEX_THREAD_ID,
    process.env.ANTIGRAVITY_CONVERSATION_ID, process.env.PI_SESSION_ID,
    process.env.ORCA_AGENT_SESSION_ID, process.env.ORCA_TERMINAL_HANDLE].filter(Boolean)
  const actor = sessionId()
  if (actor) ids.push(actor)
  if (member.session) member.pastSessions = [...new Set([...(member.pastSessions || []), ...member.session.keys])]
  member.session = {actor, keys: [...new Set(ids.map(digest))], at: Date.now()}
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
