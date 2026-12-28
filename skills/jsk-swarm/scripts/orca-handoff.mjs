import { check, digest } from './project.mjs'
import { inspect, invoke } from './orca.mjs'

export function orcaSession() {
  const key = process.env.ORCA_AGENT_SESSION_ID || process.env.ORCA_TERMINAL_HANDLE
  return key && digest(key)
}

function query(runtime, ...args) {
  const reply = invoke(['orchestration', ...args, '--full'])
  check(reply.ok && reply.result && reply._meta?.runtimeId && (!runtime || runtime === reply._meta.runtimeId),
    'ORCA_UNKNOWN', '请回到原 Orca 实例核实 ' + args[0])
  return reply
}

export function inspectHandoff(run, requested) {
  const previous = run.handoff?.host || run.orca
  const refs = run.dispatches?.filter(d => d.host?.runId && d.host.state !== 'cleared') || []
  const history = run.dispatches?.flatMap(d => d.transfers || []).findLast(t => t.host?.runId)?.host
  const expected = previous || refs[0]?.host || history
  const runId = requested || expected?.runId
  if (!runId) return
  check((!expected || runId === expected.runId) && refs.every(d => d.host.runId === runId),
    'ORCA_MISMATCH', '请核实原 Orca Run 和派工归属')
  const show = query(expected?.runtime, 'run-show', '--id', runId)
  const runtime = show._meta.runtimeId
  const generation = show.result.run?.consumer_generation
  check(show.result.run?.id === runId && Number.isSafeInteger(generation) && !show.result.run.legacy,
    'ORCA_MISMATCH', '请核实原 Run 及协调代次')
  const {tasks} = query(runtime, 'task-list', '--run', runId).result
  check(Array.isArray(tasks) && tasks.every(t => t.id && t.run_id === runId),
    'ORCA_MISMATCH', '请核实 Task 所属 Run')
  const workers = refs.filter(d => !['closed', 'cancelled'].includes(d.state)).map(({id, host}) => {
    check(host.runtime === runtime && tasks.some(t => t.id === host.taskId),
      'ORCA_MISMATCH', '找不到原 Task ' + host.taskId)
    const worker = inspect(host)
    check(worker.exact, 'ORCA_MISMATCH', '请核对 Dispatch、Worker 和工作树 ' + id)
    return {id, task: host.taskId, dispatch: host.dispatchId, state: worker.state, stage: worker.stage}
  })
  const {messages} = query(runtime, 'inbox', '--terminal', 'run:' + runId, '--limit', '100').result
  check(Array.isArray(messages) && messages.every(m => m.id && m.run_id === runId &&
    m.to_handle === 'run:' + runId && Number.isSafeInteger(m.sequence) && [0, 1, true, false].includes(m.read)),
    'ORCA_MISMATCH', '请核对原收件箱')
  messages.sort((a, b) => a.sequence - b.sequence)
  const sequence = messages.at(-1)?.sequence ?? 0
  const after = previous?.sequence
  const gap = after !== undefined && (sequence < after || (messages.length >= 100 && messages[0].sequence > after))
  const unread = messages.filter(m => !m.read).map(m => m.id)
  const current = query(runtime, 'run-current').result.run
  check(current === null || current?.id, 'ORCA_UNKNOWN', '无法确认接收会话是否空闲')
  const bound = current?.id === runId && current.consumer_generation === generation
  return {runId, runtime, generation, bound, idle: current === null, sequence, gap, unread, workers,
    changes: messages.filter(m => !m.read || m.sequence > after).map(({id, sequence, type}) => ({id, sequence, type})),
    tasks: tasks.map(({id, status}) => ({id, status}))}
}

export function verifyHost(run, command, args, host) {
  const prior = run.handoff?.host || run.orca
  if (!host) {
    check(!prior && args.sequence === undefined, 'ORCA_UNKNOWN', '缺少原宿主引用')
    return
  }
  const {runId, runtime, generation, sequence, gap, bound, idle} = host
  const session = orcaSession()
  check(session, 'ORCA_SESSION', '请从 Orca 接收会话执行')
  check(!gap, 'ORCA_GAP', '消息位置回退或超出窗口，保持冻结并核对原收件箱')
  if (command === 'handoff prepare') {
    check(!args.binding || bound, 'ORCA_MISMATCH', '请由原 Orca 协调者准备交接')
    check(!prior || generation === prior.generation ||
      (run.handoff?.state === 'claimed' && generation === prior.generation + 1),
      'ORCA_MISMATCH', '请核对原宿主代次')
    return {runId, runtime, generation, sequence}
  }
  check(run.handoff?.host, 'ORCA_MISMATCH', '请按最新宿主归属重新准备交接')
  if (command === 'handoff cancel') {
    check(bound && generation === prior.generation, 'ORCA_MISMATCH', '仅原宿主协调者可撤回')
    return
  }
  check(run.state === 'active', 'PAUSED', '请先核对暂停和用户授权')
  check(args.sequence === String(sequence), 'ORCA_CURSOR', '请用 handoff inspect 核对最新 sequence')
  if (command === 'handoff claim') {
    check(idle && generation === prior.generation, 'ORCA_BUSY', '请核对原协调代次并使用空闲会话')
    return session
  }
  check(bound && generation === prior.generation + 1 && run.handoff.receiver === session,
    'ORCA_MISMATCH', '仅原接收会话可在宿主切换一次后确认')
  check(!host.unread.length, 'ORCA_UNREAD', '请先处理原 Run 的未读消息')
  return {runId, runtime, generation, sequence}
}

// Claim commits before the one external call. A replay can only recover the receipt.
export function useRun(run, args, latest) {
  const host = inspectHandoff(run)
  verifyHost(run, 'handoff claim', args, host)
  const current = latest()
  check(current.revision === run.revision && current.handoff?.id === run.handoff.id && current.state === 'active',
    'STALE_VIEW', '接手后现场已变化，保持冻结并回查')
  const reply = invoke(['orchestration', 'run-use', '--id', host.runId, '--full'])
  return {requestId: reply.result?.mutation?.requestId || reply.error?.requestId, next: 'handoff inspect'}
}

export function verifyDispatch(run) {
  const host = inspectHandoff(run)
  check(host.bound && host.generation === run.orca.generation && !host.gap,
    'ORCA_MISMATCH', '派工前请核对原协调者和消息位置')
  check(!host.unread.length, 'ORCA_UNREAD', '派工前请先处理最新消息')
  verifyInbox(host)
  return {...run.orca, sequence: host.sequence}
}

export function verifyInbox(host) {
  const {messages} = query(host.runtime, 'check', '--run', host.runId, '--peek').result
  check(Array.isArray(messages) && !messages.length, 'ORCA_UNREAD', '请先核对原 Run 的未读消息')
  const current = query(host.runtime, 'run-current').result.run
  check(current?.id === host.runId && current.consumer_generation === host.generation,
    'ORCA_MISMATCH', '确认期间 Orca 归属已变化')
}
