import { workerKey } from './session.mjs'
import { join } from 'node:path'
import { check, digest, projectAt } from './project.mjs'
import { question, checkQuestions } from './coordination.mjs'
import { verifyScope } from './claims.mjs'
import { materials, roleGuide } from './kit.mjs'
import { loadTasks } from './frontier.mjs'
import { changes, invitation, requireFields, response, resume } from './recovery.mjs'

function member(run, id, project) {
  const item = run.dispatches?.find(d => d.id === id)
  check(item && item.root === project.root, 'WRONG_ROOT', '请核对派工和目标工作树')
  return item
}

export function workerInputs(project, run, id, rules, joining, refresh) {
  const item = member(run, id, project)
  verifyScope(project, item)
  const origin = projectAt(run.root)
  check(origin.project === project.project && origin.root === run.root, 'WRONG_PROJECT', '请核对原协调工作树')
  const shared = materials(origin)
  const ticket = item.ticket || run.task
  if (ticket.github && joining) check(refresh, 'REFRESH_REQUIRED', '接手 GitHub 派工须显式刷新')
  const parent = run.task.github && loadTasks(origin, run.task.file, run.task.only, {wave: run.task.wave, continuing: true, refresh})
  const graph = item.ticket || !parent ? loadTasks(origin, ticket.file, ticket.only) : parent
  if (parent) {
    check(graph.snapshot.issues.every(issue => parent.snapshot.issues.some(record =>
      record.file === issue.file && record.version === issue.version)), 'STALE_REFRESH', '请重新核对派工')
    check(parent.task.version === run.task.version, 'TASK_CHANGED', '请核对原 Wave')
  }
  return {shared, task: graph.task, snapshot: parent?.snapshot || graph.snapshot, versions: materials(project, rules),
    roleGuide: roleGuide(item.repair ? 'Fixer' : 'Implementer', rules.documents),
    documents: rules.documents.map(doc => join(project.root, doc.path))}
}

function verifyInputs(run, item, inputs, command) {
  const ticket = item.ticket || run.task
  check(inputs.task.ref === ticket.ref && inputs.task.version === ticket.version,
    'TASK_CHANGED', '请核对协调工作树原票')
  check(!changes(run, inputs.shared).length, 'MATERIAL_MISMATCH', '请核对固定版与协调工作树规约')
  if (item.materials) {
    const changed = changes(item, inputs.versions)
    check(changed.every(path => inputs.documents.includes(path) && inputs.versions[path]),
      'MATERIAL_MISMATCH', '请找回缺失材料', {changed})
    check(!changed.length || command === 'resume', 'RECOVERY_REQUIRED', '请重读工作树规约', {changed})
  }
}

// Return only this step's history plus the common instructions needed to recover it.
export function workerView(run, item) {
  const {bindingHash, ...step} = item
  const held = item.state === 'active'
  return {...step, id: run.id, dispatch: item.id, role: item.repair ? 'Fixer' : 'Worker', phase: item.state,
    state: held ? run.state : item.state, held, task: item.ticket || run.task, taskRoot: run.root,
    through: run.through, scope: item.write.targets.map(t => t.path).join(', '),
    skill: run.skill, cli: run.cli, source: run.source, stop: run.stop, constraint: run.constraint,
    wave: run.task.wave, verified: run.verified, sharedScope: run.scope,
    questions: run.questions?.filter(q => q.to === item.id || q.from === item.id),
    sharedContextRev: run.contextRev, sharedDecisions: run.decisions,
    controlRev: run.controlRev, controls: run.controls,
    needsRecovery: held && (item.recovering || item.seenControl !== run.controlRev || item.seenContext !== run.contextRev)}
}

function workerBinding(command, args, request, run, item) {
  if (command !== 'accept') return args.binding
  if (args.actor) return workerKey(run, item, args.actor)
  requireFields(args, 'owner', 'invite', 'request', 'run', 'dispatch')
  return args.run + '.' + args.dispatch + '.' + digest(JSON.stringify([args.invite, request]))
}

export function workerResponse(run, project, args, receipt, request, replayed) {
  const item = member(run, receipt.worker, project)
  const binding = workerBinding(receipt.command, args, request, run, item)
  check(item.bindingHash === digest(binding), 'STALE_BINDING', '请核对接手会话')
  return response({...workerView(run, item), binding}, receipt, request, replayed)
}

export function updateWorker(run, project, command, args, request, id, inputs, report) {
  const item = member(run, id, project)
  const binding = workerBinding(command, args, request, run, item)
  check(run.held, 'STOPPED', '任务已结束')
  if (inputs) verifyInputs(run, item, inputs, command)
  if (command === 'accept') {
    check(run.state === 'active' && !run.recovering && !run.stopped && !run.blocked && !run.pending,
      'NOT_READY', '请核对协调者和控制状态')
    check(item.state === 'reserved' && item.host?.state !== 'cleared', 'NOT_RESERVED', '请核对是否已接手或撤回')
    if (item.repair) {
      check(item.owner !== run.owner && item.owner !== run.handoff?.owner &&
        !run.reviews.some(r => r.reviewer === item.owner), 'WRONG_RECIPIENT', '请核对协调和修复角色')
    }
    const expected = item.inviteHash ?? digest(invitation(run, item.id, item.generation))
    const assigned = item.host
      ? item.host.state === 'delivered' && item.host.sessionId && item.host.sessionId === process.env.ORCA_AGENT_SESSION_ID
      : item.recipient === args.actor
    check(args.owner === item.owner && (args.actor ? assigned && args.actor !== run.session?.actor : digest(args.invite) === expected),
      'WRONG_RECIPIENT', '请核对接收会话指纹，Orca 启动未确认时先由协调者 reconcile')
    delete item.inviteHash
    if (!item.generation) {
      Object.assign(item, {generation: 1, round: 0, contextRev: 1, reports: [], decisions: [],
        stopped: false, pending: null, seenControl: run.controlRev, seenContext: run.contextRev})
    } else {
      item.recovering = true
    }
    Object.assign(item, {state: 'active', bindingHash: digest(binding), materials: inputs.versions})
  } else {
    check(item.bindingHash === digest(binding) && item.state === 'active', 'STALE_BINDING', '请核对当前派工绑定')
    const worker = {...workerView(run, item), binding}
    if (command === 'resume') {
      resume(worker, args, inputs.versions)
      if (args.confirm) {
        if (run.state === 'active') worker.stopped = false
        item.seenControl = run.controlRev
        item.seenContext = run.contextRev
      }
    } else {
      check(['progress', 'block', 'complete', 'ask', 'answer'].includes(command), 'WORKER_ONLY', 'Worker 仅可推进自己的步骤')
      if (inputs) check(!worker.needsRecovery, 'RECOVERY_REQUIRED', '控制或共同约束变化，请恢复')
      if (command === 'complete') {
        checkQuestions(run, item.id)
        requireFields(args, 'settled', 'evidence')
        check(args.stopped, 'WRITER_UNKNOWN', '交回候选需确认已停写')
      }
      if (command === 'ask' || command === 'answer') {
        check(run.state === 'active', 'NOT_READY', '请先核对控制状态')
        question(run, item.id, args, command)
      } else report(worker, command, args)
      if (!worker.held) item.state = worker.state === 'cancelled' ? 'cancelled' : 'reported'
    }
    for (const key of ['round', 'readView', 'recovering', 'confirmed', 'contextRev', 'materials', 'stopped', 'pending',
      'blocked', 'summary', 'todo', 'candidate']) item[key] = worker[key]
  }
  if (command === 'accept' || command === 'resume') item.roleGuide = inputs.roleGuide
  item.through = run.through + 1
  item.revision = item.through
  if (command !== 'progress' || args.stopped || args.pending || args.settled || args.resolved) {
    run.revision = item.through
  }
  return {command, worker: id, through: item.through, revision: item.revision,
    generation: item.generation, issued: item.state === 'active' && !args.fact}
}
