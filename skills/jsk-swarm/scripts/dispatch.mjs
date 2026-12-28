import { randomUUID } from 'node:crypto'
import { check, projectAt } from './project.mjs'
import { claims, occupancy, writeScope } from './claims.mjs'
import { checkPosition, requireFields } from './recovery.mjs'
import { checkQuestions, question, revise, waitFor } from './coordination.mjs'
import { findings } from './findings.mjs'
import { showLink } from './insighter.mjs'
import { prepare } from './orca.mjs'
import { findRun } from './store.mjs'

export function prepareDispatch(project, args) {
  requireFields(args, 'step', 'tree', 'worker', 'goal', 'through')
  check(args.write?.length, 'MISSING_FIELD', '请指定 --write 授权路径')
  const worker = projectAt(args.tree)
  check(worker.gitDir && worker.project === project.project, 'WRONG_PROJECT', '请选择同库工作树')
  return {worker, write: writeScope(worker, args.write), host: args.orca && prepare(args.orca, worker.root)}
}

function openSteps(run) {
  return run.dispatches.filter(item => !['closed', 'cancelled'].includes(item.state))
}

export function dispatch(db, run, args, prepared, command) {
  check(run.dispatches && run.held && args.binding === run.binding, 'STALE_BINDING', '请核对当前协调权')
  check(!run.recovering, 'RECOVERY_REQUIRED', '请先确认恢复轮次')
  if (command === 'ask' || command === 'answer') {
    check(run.state === 'active', 'NOT_READY', '请核对控制状态')
    return question(run, 'coordinator', args, command)
  }
  if (command === 'wait' || command === 'revise') {
    check(run.state === 'active' && !run.stopped && !run.blocked && !run.pending, 'NOT_READY', '请核对控制状态')
    return command === 'wait' ? waitFor(run, args) : revise(run, args, prepared)
  }
  if (command === 'reassign') {
    requireFields(args, 'dispatch', 'worker', 'through', 'source', 'evidence')
    checkPosition(run, args.through)
    const item = run.dispatches.find(d => d.id === args.dispatch)
    check(item?.state === 'active' && run.state === 'active' && !run.stopped && !run.blocked && !run.pending,
      'NOT_READY', '请核对派工与控制状态')
    check(args.isolated || args.stopped, 'WRITER_UNKNOWN', '须核实原执行者已停写或可靠隔离')
    check(!item.pending, 'OPERATION_PENDING', '先核实原步骤的在途操作')
    if (item.repair) {
      check(args.worker !== run.owner && !run.reviews.some(r => r.reviewer === args.worker),
        'WRONG_RECIPIENT', '请核实修复者身份')
    }
    item.transfers ??= []
    item.transfers.push({owner: item.owner, generation: item.generation, host: item.host,
      source: args.source, evidence: args.evidence, isolated: Boolean(args.isolated), through: run.through + 1})
    item.generation++
    item.owner = args.worker
    item.state = 'reserved'
    item.stopped = true
    item.through = run.through + 1
    delete item.bindingHash
    delete item.host
    return item.id
  }
  if (command === 'close') {
    requireFields(args, 'dispatch', 'candidate', 'evidence')
    const item = run.dispatches.find(d => d.id === args.dispatch)
    check(run.state === 'active' && !run.stopped && !run.blocked && !run.pending, 'NOT_READY', '请核对控制与阻塞')
    check(item?.state === 'reported' && item.candidate === args.candidate, 'VERIFY_RESULT', '请核对派工和原候选')
    item.review = {owner: run.owner, evidence: args.evidence, through: run.through + 1}
    item.through = run.through + 1
    item.state = 'closed'
    return item.id
  }
  if (command === 'withdraw') {
    requireFields(args, 'dispatch', 'source')
    const item = run.dispatches.find(d => d.id === args.dispatch)
    if (run.state === 'stopping' && item?.state === 'active') {
      requireFields(args, 'through', 'evidence')
      checkPosition(run, args.through)
      check(args.stopped || args.isolated, 'WRITER_UNKNOWN', '请核实失联成员停写或可靠隔离')
      check(!item.pending, 'OPERATION_PENDING', '请先核实失联成员的未决操作')
      item.exit = {evidence: args.evidence, isolated: Boolean(args.isolated), owner: run.owner}
    } else {
      check(item?.state === 'reserved', 'NOT_RESERVED', '只能撤回尚未接手的预留')
      check(!item.host || item.host.state === 'cleared', 'OPERATION_PENDING', '请先核实原启动与停写')
    }
    item.through = run.through + 1
    item.state = 'cancelled'
    item.reason = args.source
    const waiting = run.waits?.find(w => w.consumedBy === item.id)
    if (waiting) delete waiting.consumedBy
    return item.id
  }
  check(run.state === 'active', run.state.toUpperCase(), '请核对控制指令')
  check(!run.stopped && !run.blocked && !run.pending, 'NOT_READY', '请核对停写、阻塞和未决事项')
  checkPosition(run, args.through)
  const wait = run.waits?.find(w => w.step === args.step)
  check(!wait || (wait.readyAt && !wait.consumedBy), 'WAITING', '请核对等待条件', {wait})
  check(!run.dispatches.some(item => item.step === args.step && item.review), 'STEP_BUSY', '已采纳的步骤必须使用新步骤名')
  const open = openSteps(run)
  check(!open.some(item => item.step === args.step), 'STEP_BUSY', '步骤已有派工 ' + args.step)
  check(open.length < run.write.limit, 'LIMIT_REACHED', '已达到并发上限')
  const {worker, write} = prepared
  const busy = occupancy(worker, prepared.ticket?.file, claims(db), run.task.github, write)
  check(!busy, 'OCCUPIED', '请核对占用 ' + busy?.resource + ' ' + (busy?.occupied || ''), busy)
  const item = {id: randomUUID(), step: args.step, goal: args.goal, owner: args.worker,
    root: worker.root, write, ticket: prepared.ticket, host: prepared.host, state: 'reserved', through: run.through + 1}
  const previous = run.dispatches.findLast(d => d.step === item.step)
  if (previous?.state === 'cancelled' && previous.previous) {
    item.previous = previous.id
    if (previous.repair) {
      check(item.root === previous.root && item.ticket?.file === previous.ticket?.file &&
        JSON.stringify(item.write) === JSON.stringify(previous.write) && item.owner === previous.owner,
        'INVALID_SCOPE', '请沿用原修复者、票与返修范围')
      item.repair = previous.repair
      item.goal = previous.goal
    }
  }
  if (wait) wait.consumedBy = item.id
  run.dispatches.push(item)
  return item.id
}

export function checkRelease(run) {
  if (!run.dispatches) return
  if (run.state !== 'stopping') {
    checkQuestions(run, 'coordinator')
    const abandoned = run.dispatches.find(d => d.repair && d.state === 'cancelled' &&
      !run.dispatches.some(next => next.previous === d.id))
    check(!abandoned, 'REVIEW_REQUIRED', '请先核实撤回的返修 ' + abandoned?.step)
    check(!run.waits?.some(w => !w.consumedBy), 'WAITING', '请先完成等待中的步骤')
  }
  for (const item of openSteps(run)) {
    check(run.state === 'stopping' && ['reserved', 'reported'].includes(item.state), 'OPEN_DISPATCH', '请先核对派工 ' + item.id)
    check(!item.host || item.host.state === 'cleared' || item.state === 'reported', 'OPERATION_PENDING', '请先核实原启动与停写')
    item.through = run.through + 1
    item.state = 'cancelled'
    item.reason = 'Run 取消'
  }
}

function nextAction(run) {
  if (!run.held) return 'done'
  if (run.state === 'stopping') return 'verify_stop'
  if (run.state === 'paused') return 'paused'
  if (run.handoff) return 'handoff'
  if (run.recovering) return 'confirm_recovery'
  if (run.pending) return 'verify_pending'
  if (run.blocked) return 'resolve_block'
  if (run.stopped) return 'verify_stop'
  if (!run.dispatches) return 'continue'
  const open = openSteps(run)
  if (run.questions?.some(q => !q.answer)) return 'answer'
  if (open.some(item => item.host?.state === 'uncertain' && item.state === 'reserved')) return 'verify_launch'
  if (open.some(item => item.state === 'reported')) return 'review'
  if (open.some(item => item.pending || item.blocked)) return 'inspect'
  if (open.some(item => item.state === 'reserved')) return 'await_accept'
  if (open.some(item => item.stopped || item.recovering || item.seenControl !== run.controlRev || item.seenContext !== run.contextRev)) return 'recover'
  if (run.waits?.some(w => !w.readyAt)) return 'waiting'
  if (open.length) return 'monitor'
  return 'dispatch'
}

function hostView(host) {
  if (!host) return
  const {adapter, environment, runtime, agent, state, launched, delivered, requestId, runId, taskId, dispatchId, sessionId} = host
  return {adapter, environment, runtime, agent, state, launched, delivered, requestId, runId, taskId, dispatchId, sessionId}
}

function stepView(run, item) {
  const {id, step, goal, owner, root, write, state, stopped, recovering, candidate, blocked, pending, through} = item
  let next = state
  if (state === 'reserved' && item.host?.state === 'uncertain') next = 'verify_launch'
  if (state === 'reserved' && item.host?.state === 'cleared') next = 'withdraw'
  if (state === 'active') {
    if (run.state !== 'active') next = stopped ? 'stopped' : 'stop'
    else if (pending) next = 'verify_pending'
    else if (recovering || item.seenControl !== run.controlRev || item.seenContext !== run.contextRev) next = 'recover'
    else if (blocked) next = 'resolve_block'
    else if (stopped) next = 'stopped'
  }
  const stopReport = stopped && item.reports?.findLast(report => report.stopped)
  return {id, step, goal, owner, root, branch: write.branch, paths: write.targets.map(t => t.path), state,
    fixes: item.repair?.fixes.map(f => f.id), ticket: item.ticket?.file, generation: item.generation, host: hostView(item.host), summary: stopReport?.message || item.summary, todo: item.todo,
    stopped, recovering, candidate, blocked: blocked?.message, pending: Boolean(pending), through, next}
}

function snapshot(run) {
  const {id, task, owner, state, stopped, recovering, through, generation, controlRev, contextRev, stop, blocked, pending} = run
  const steps = (run.dispatches || []).map(item => stepView(run, item))
  const awaitingStop = steps.filter(step => step.next === 'stop').map(step => step.id)
  const next = awaitingStop.length ? 'verify_stop' : nextAction(run)
  return {id, title: task.title || task.file, wave: task.wave, only: task.only, owner, role: run.role, state, through, generation, controlRev,
    contextRev, stop, stopped, recovering, blocked: blocked?.message, pending: Boolean(pending),
    handoff: run.handoff && {id: run.handoff.id, state: run.handoff.state, receiver: run.handoff.owner || run.handoff.target},
    questions: run.questions?.filter(q => !q.answer).map(({id, to, from}) => ({id, to, from})),
    reviews: run.reviews?.map(r => ({id: r.id, dispatch: r.dispatch, candidate: r.candidate, mode: r.mode,
      reviewer: r.reviewer, verdict: r.report?.verdict, issues: findings(r).map(({id, state}) => ({id, state}))})),
    waits: run.waits, limit: run.write?.limit, steps, awaitingStop, next}
}

export function board(db, id) {
  const ids = id ? [id] : db.prepare('SELECT id FROM runs WHERE held=1 ORDER BY id').all().map(row => row.id)
  return {runs: ids.map(id => snapshot(findRun(db, id)))}
}

const actions = {
  done: '已结束', verify_stop: '核实停写和未决操作', paused: '暂停中，核对停写并等待用户授权',
  confirm_recovery: '重读工作包，确认本轮恢复', verify_pending: '核实在途操作',
  resolve_block: '核对阻塞解除条件', await_accept: '核对预留，等待接手或撤回',
  handoff: '协调交接中，冻结新调度', waiting: '核对尚缺的前置结果', answer: '核对待答问题', verify_launch: '核实原启动，保留占用', withdraw: '已核清，可撤回',
  review: '核对已交回的候选', inspect: '核对受阻或在途步骤', monitor: '跟进执行中的步骤',
  reserved: '预留中，尚未接手', active: '已接手', stopped: '已停写，保留占用', stop: '待确认停写',
  recover: '待恢复确认', reported: '已交回，待核对', closed: '已核对', cancelled: '已撤回',
  dispatch: '可安排步骤', continue: '继续当前任务'
}

const attention = new Set(['stop', 'verify_pending', 'resolve_block', 'recover', 'reported'])

export function showBoard({runs}) {
  if (!runs.length) return '当前项目没有在途任务'
  return runs.map(run => {
    const waiting = run.steps.filter(item => run.awaitingStop.includes(item.id))
    const control = {paused: '已暂停', stopping: '取消中', cancelled: '已取消', succeeded: '已完成'}[run.state]
    const lines = [[run.title, control, actions[run.next]].filter(Boolean).join(' · ')]
    if (waiting.length) lines.push('待确认停写 ' + waiting.map(item => item.owner).join('、'))
    lines.push(run.limit ? '协调 ' + run.owner + ' · 并发上限 ' + run.limit : '执行 ' + run.owner,
      '停止点 ' + run.stop)
    if (run.handoff) lines.push('交接 ' + (run.handoff.receiver || '待认领') +
      (run.handoff.state === 'claimed' ? ' · 已认领，待确认' : ' · 已准备'))
    if (run.blocked) lines.push('阻塞 ' + run.blocked)
    for (const review of run.reviews || []) {
      const states = {pending: '待裁决', accept: '成立', reject: '驳回', defer: '后置'}
      const issues = review.issues.map(f => f.id + ' ' + states[f.state])
      lines.push(['审查记录', review.candidate, review.reviewer, review.verdict || '待审', ...issues].join(' · '))
    }
    const steps = [...run.steps].sort((a, b) => Number(attention.has(b.next)) - Number(attention.has(a.next)))
    for (const item of steps) {
      lines.push([item.step, item.owner, actions[item.next]].join(' · '))
      if (item.fixes) lines.push('  返修 ' + item.fixes.join('、'))
      if (item.candidate) lines.push('  候选 ' + item.candidate)
      if (item.blocked) lines.push('  阻塞 ' + item.blocked)
      else if (item.summary) lines.push('  进展 ' + item.summary)
      const goal = item.goal.replace(/\s+/g, ' ')
      lines.push('  目标 ' + (goal.length > 80 ? goal.slice(0, 80) + '…' : goal),
        '  ' + item.root + ' · ' + (item.branch || '分离 HEAD') + ' · ' + item.paths.join(', '))
      if (item.host && item.host.state !== 'cleared') lines.push('  Orca · ' + (item.host.launched ? '已启动' : '启动待核实') +
        (item.host.delivered ? ' · 已投递' : ' · 投递待核实'))
      if (item.insighter) lines.push(showLink(item.insighter))
    }
    for (const q of run.questions || []) {
      lines.push('待答 ' + (run.steps.find(item => item.id === q.to)?.owner || run.owner))
    }
    for (const wait of run.waits || []) {
      if (wait.consumedBy) continue
      const accepted = wait.dependencies.filter(name => !wait.missing.includes(name))
      const progress = accepted.length ? ' · 已采纳 ' + accepted.join('、') : ''
      lines.push(wait.step + (wait.readyAt ? ' · 结果已齐，可安排' : ' · 等待 ' + wait.missing.join('、')) + progress)
    }
    lines.push('Run ' + run.id)
    return lines.join('\n')
  }).join('\n\n')
}
