import { randomUUID } from 'node:crypto'
import { check } from './project.mjs'
import { checkPosition, requireFields } from './recovery.mjs'
import { claimVersion, loadTasks } from './frontier.mjs'
import { describeRules } from './rules.mjs'

export function relatedTicket(project, run, args, rules, current) {
  const step = run.dispatches?.find(item => item.id === args.dispatch)
  const file = args.task || step?.ticket?.file
  if (!file) {
    if (run.task.github && args.step) {
      check(run.waits?.some(wait => wait.step === args.step && wait.readyAt),
        'INVALID_SCOPE', '请指定授权子票，整合步骤须先等待已采纳候选')
    }
    return
  }
  check(run.task.only && Boolean(run.task.github) === file.includes('#'), 'INVALID_SCOPE', '请核对任务来源及 --only 范围')
  const ticket = current.tickets && loadTasks(project, file, run.task.only, {rules})
  if (run.task.github) check(ticket?.snapshot?.issues.every(issue =>
    current.snapshot.issues.some(parent => parent.file === issue.file && parent.version === issue.version)),
    'STALE_REFRESH', '请重读父票和派工票')
  check(ticket?.spec && ticket.spec === current.spec && ticket.task.file !== ticket.spec &&
    ticket.task.file !== run.task.file, 'INVALID_SCOPE', '请选择同一任务图的其他授权票')
  const [entry] = ticket.tickets
  check(!entry.accepted && !entry.reasons.length, 'NOT_READY', '请核对前置票和授权范围', {ticket: entry})
  if (args.task) {
    const version = claimVersion(ticket.task.version, describeRules(project.root, rules), run.write)
    check(version === args.version, 'TASK_CHANGED', '按相同 --only 和 --coordinate 重读目标票')
  } else {
    check(step.ticket.version === ticket.task.version, 'TASK_CHANGED', '目标票已变化')
  }
  return {...ticket.task, wave: run.task.wave}
}

export function question(run, actor, args, command) {
  if (command === 'answer') requireFields(args, 'reply')
  requireFields(args, 'message')
  run.questions ??= []
  if (args.reply) {
    const item = run.questions.find(q => q.id === args.reply)
    check(item && item.to === actor && !item.answer, 'WRONG_RECIPIENT', '请核对待答事项')
    item.answer = args.message
    item.answeredAt = run.through + 1
    return
  }
  const to = args.to || 'coordinator'
  check(to !== actor && (to === 'coordinator' || run.dispatches.some(d => d.id === to && d.state === 'active')),
    'WRONG_RECIPIENT', '请指定在途接收者的派工号')
  run.questions.push({id: randomUUID(), from: actor, to, message: args.message, through: run.through + 1})
}

export function checkQuestions(run, actor) {
  check(!run.questions?.some(q => !q.answer && (q.to === actor || q.from === actor)),
    'ANSWER_PENDING', '先核实待答事项')
}

export function waitFor(run, args) {
  requireFields(args, 'step', 'after', 'through')
  checkPosition(run, args.through)
  const dependencies = [...new Set(args.after.split(',').map(value => value.trim()))]
  const waits = run.waits ??= []
  check(dependencies.every(Boolean) && !waits.some(w => w.step === args.step) &&
    !run.dispatches.some(d => d.step === args.step), 'STEP_BUSY', '请核对步骤名与等待条件')
  waits.push({step: args.step, dependencies, through: run.through + 1})
  const visited = new Set()
  function visit(name) {
    check(name !== args.step, 'CYCLE', '等待环路涉及 ' + name)
    if (visited.has(name)) return
    visited.add(name)
    waits.find(w => w.step === name)?.dependencies.forEach(visit)
  }
  dependencies.forEach(visit)
}

export function refreshWaits(run) {
  for (const wait of run.waits || []) {
    if (wait.readyAt) continue
    const results = []
    wait.missing = []
    for (const name of wait.dependencies) {
      const d = run.dispatches.findLast(item => item.step === name)
      if (d?.state === 'closed' && d.review) results.push({dispatch: d.id, candidate: d.candidate})
      else wait.missing.push(name)
    }
    if (!wait.missing.length) {
      wait.results = results
      wait.readyAt = run.through + 1
    }
  }
}

export function revise(run, args, repair) {
  requireFields(args, 'dispatch', 'candidate', 'evidence', 'through')
  checkPosition(run, args.through)
  const old = run.dispatches.find(d => d.id === args.dispatch)
  check(old?.state === 'reported' && old.candidate === args.candidate, 'VERIFY_RESULT', '核对原轮次和候选')
  old.state = 'closed'
  old.rework = args.evidence
  old.through = run.through + 1
  const {root, write, step, owner, goal, ticket} = old
  const next = {id: randomUUID(), root, write, step, owner, goal, ticket, previous: old.id,
    feedback: args.evidence, state: 'reserved', through: old.through}
  if (repair) {
    next.repair = repair
    next.owner = args.worker || owner
    next.goal = '只修复已裁决阻塞 ' + repair.fixes.map(f => f.id).join(', ')
    delete next.feedback
  }
  const wait = run.waits?.find(w => w.consumedBy === old.id)
  if (wait) wait.consumedBy = next.id
  run.dispatches.push(next)
  return next.id
}
