import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { kit, materials } from './kit.mjs'
import { check, digest } from './project.mjs'
import { claimVersion, loadTasks } from './frontier.mjs'
import { claims, occupancy, verifyScope, writeScope } from './claims.mjs'
import { describeRules, rulesAt } from './rules.mjs'
import { checkSnapshot } from './github.mjs'
import { findRun, saveRun, withStore } from './store.mjs'
import { changes, control, requireFields, response, resume } from './recovery.mjs'
import { checkpoint, unresolved } from './checkpoint.mjs'

function accept(db, project, args, selection, versions, cli) {
  const {task, tickets, spec, write} = selection
  check(task.file !== spec, 'SELECT_TICKET', '请从 frontier 选择一张已授权的票')
  requireFields(args, 'version', 'owner', 'source', 'stop')
  check(claimVersion(task.version, selection.rules, write) === args.version, 'TASK_CHANGED', '请重新核对任务、规约、分支及修改路径',
    {changes: selection.snapshot?.changes})
  check(!selection.rules.pending.length || args.verified, 'VERIFY_RULES', '请用 --verified 记录项目规约核对依据',
    {rules: selection.rules})
  if (tickets) {
    const [ticket] = tickets
    check(!ticket.accepted && !ticket.reasons.length, 'NOT_READY', '请核对票据状态、依赖及授权范围', {ticket})
    check(!ticket.verify?.length || args.verified?.trim(), 'VERIFY_TASK',
      '请用 --verified 记录前置票关闭与合并依据 ' + ticket.verify?.join(', '), {ticket})
  } else {
    const known = task.status === 'ready-for-agent' && /^None(?: \(can start immediately\))?$/i.test(task.blockedBy)
    check((known && !task.pending.length) || args.verified?.trim(), 'VERIFY_TASK',
      '请核实状态、缺失字段和直接阻塞，用 --verified 记录依据', {task})
  }
  const busy = occupancy(project, task.file, claims(db), task.github, write)
  if (busy) check(false, busy.code, '已占用 ' + busy.resource + ' ' + (busy.occupied || busy.target || '') +
    '，请查 status --run ' + busy.run, {id: busy.run, resource: busy.resource, target: busy.target, occupied: busy.occupied})
  const goal = args.goal || task.goal || task.title
  check(goal, 'MISSING_FIELD', '请补充 --goal')
  const id = randomUUID()
  return {
    id, root: project.root, task, goal, write, verified: args.verified, claimVersion: args.version,
    rules: selection.rules.documents.map(({path, source, hash}) => ({path, source, hash})),
    source: args.source, stop: args.stop, scope: args.scope || task.file,
    constraint: args.constraint, role: 'Implementer', skill: 'jsk-swarm',
    cli, phase: 'implementation', round: 0, recovering: false,
    controlRev: 0, controls: [], transfers: [],
    materials: versions, owner: args.owner, binding: id + '.' + randomUUID(), generation: 1,
    decisions: [], reports: [], pending: null, stopped: false,
    held: true, state: 'active', through: 0, contextRev: 1
  }
}

function report(run, command, args) {
  requireFields(args, 'binding', 'message')
  check(!(args.pending && args.settled), 'CONFLICT', '请核对在途操作和处置依据')
  const { binding, request, json, root, ...details } = args
  const entry = { command, through: run.through + 1, owner: run.owner, ...details }
  if (args.fact) {
    requireFields(args, 'source')
    check(run.binding === binding || run.transfers.some(t => t.bindingHash === digest(binding)),
      'STALE_BINDING', '无法核实事实来源')
    run.reports.push({ command: 'fact', through: entry.through, source: args.source,
      message: args.message, evidence: args.evidence, pendingReview: true })
    return
  }
  check(run.held && run.binding === binding, 'STALE_BINDING', '旧绑定仅可通过 progress --fact 追加待核实事实')
  const op = unresolved(run)
  if (op) {
    check(command === 'progress' && args.stopped && !args.settled && !args.pending, 'OPERATION_PENDING',
      '先核实原评论操作 ' + op.id)
  }
  if (command === 'progress' && args.stopped) {
    check(!args.resolved && !args.decision && !args.constraint && !args.reject,
      'CONFLICT', '停写确认与约束修改请分别报告')
    if (args.settled) run.pending = null
    else if (args.pending) run.pending = args.pending
    run.stopped = true
    run.reports.push(entry)
    if (run.state === 'stopping' && args.settled && !args.pending) {
      run.state = 'cancelled'
      run.held = false
    }
    return
  }
  check(!run.recovering, 'RECOVERY_REQUIRED', '请重读工作包并确认恢复轮次')
  check(run.state === 'active', run.state.toUpperCase(), '请先核对用户控制指令')
  if (command === 'block') {
    requireFields(args, 'responsible', 'until')
    check(!run.blocked, 'BLOCKED', '已有未解除的阻塞')
    run.blocked = entry
  } else if (run.blocked) {
    check(args.resolved, 'BLOCKED', '请用 progress --resolved 记录解除依据', {blocked: run.blocked})
    run.blocked = null
  }
  if (args.decision || args.reject || args.constraint) {
    requireFields(args, 'source')
    run.decisions.push({ through: entry.through, source: args.source, decision: args.decision,
      reject: args.reject, constraint: args.constraint })
    run.contextRev++
  }
  if (args.pending) run.pending = args.pending
  if (args.settled) run.pending = null
  run.summary = args.message
  if (args.todo) run.todo = args.todo
  if (args.candidate) run.candidate = args.candidate
  run.stopped = Boolean(args.stopped)
  run.reports.push(entry)
  if (command === 'complete') {
    requireFields(args, 'candidate')
    if (run.stopped && args.settled && !run.pending) {
      run.held = false
      run.state = 'succeeded'
    }
  }
}

function view(run) {
  const {binding, ...visible} = run
  return {run: visible}
}

function status(db, project, args) {
  if (args.run) return view(findRun(db, args.run))
  const held = claims(db)
  const local = held.find(row => row.root === project.root)
  const current = local ? view(findRun(db, local.id)) : {candidates: []}
  return {...current, claims: held}
}

export function runtime(command, project, args) {
  if (command === 'status') {
    const result = withStore(project, command, db => status(db, project, args))
    check(!args.run || result.run, 'STORE_MISSING', result.database)
    return args.run ? result : {claims: [], ...result}
  }
  const checkpointCommand = command.startsWith('checkpoint ')
  if (checkpointCommand && command !== 'checkpoint comment') return checkpoint(command, project, args)
  // Identify the request before opening the store, including during read-only preflight.
  const payload = command === 'checkpoint comment'
    ? digest(JSON.stringify([command, args.binding?.split('.')[0], args.source, args.message]))
    : digest(JSON.stringify([command, project.root,
      Object.entries(args).filter(([key]) => !['json', 'request'].includes(key)).sort()]))
  const request = args.request || payload
  try {
    if (checkpointCommand) return checkpoint(command, project, args, request, payload)
    return update(command, project, args, request, payload)
  } catch (error) {
    error.details = {...error.details, request, execute: false}
    if (command === 'control pause' || command === 'control cancel') {
      error.details.stopStatus = 'unknown'
      error.message += '。本会话立即停写，其他进程停写状态未知，请查原 Run 并核实控制回执'
    }
    throw error
  }
}

function update(command, project, args, request, payload) {
  const isControl = command.startsWith('control ')
  const id = args.run || args.binding?.split('.')[0]
  const safety = command === 'control pause' || command === 'control cancel' || args.fact || (command === 'progress' && args.stopped)
  const rules = safety ? null : rulesAt(project.root)
  const selection = command === 'accept' ? loadTasks(project, args.task, args.only, {...args, rules}) : undefined
  if (selection) {
    selection.rules = describeRules(project.root, rules)
    selection.write = writeScope(project, args.write)
  }
  check(!selection?.snapshot || args.refresh, 'REFRESH_REQUIRED', '认领 GitHub 任务需要 --refresh')
  const versions = safety ? null : materials(project, rules)
  const cli = selection ? JSON.parse(readFileSync(join(kit, 'package.json'))).version : null
  let original
  if (!selection) {
    check(id, 'MISSING_FIELD', '请指定 --binding 或 --run')
    if (!safety) {
      const observed = withStore(project, 'status', db => status(db, project, {run: id}))
      check(observed.run, 'STORE_MISSING', observed.database)
      check(observed.run.root === project.root, 'WRONG_ROOT', observed.run.root)
      verifyScope(project, observed.run)
      const task = observed.run.task
      if (task.github && command === 'resume' && !args.binding) {
        check(args.refresh, 'REFRESH_REQUIRED', '接管 GitHub 任务需要 --refresh')
      }
      // A landed comment can change the ticket before its receipt. Allow recovery
      // of the binding for reconciliation while keeping ordinary work frozen.
      if (command === 'resume' && unresolved(observed.run)) original = {pendingAt: observed.run.through}
      else original = loadTasks(project, task.file, task.only, {refresh: args.refresh, rules})
    }
  }
  return withStore(project, command, db => {
    const prior = db.prepare('SELECT * FROM requests WHERE key=?').get(request)
    if (prior) {
      check(prior.payload === payload, 'REQUEST_CONFLICT', '同一请求键的内容不同')
      const run = findRun(db, prior.run)
      const receipt = JSON.parse(prior.receipt)
      if (selection && run.held && run.generation === receipt.generation) verifyScope(project, run, selection.write)
      return response(run, receipt, request, true)
    }
    let run
    checkSnapshot(db, (selection || original)?.snapshot?.revision)
    if (command === 'accept') {
      run = accept(db, project, args, selection, versions, cli)
    } else {
      run = findRun(db, id)
      check(run.root === project.root, 'WRONG_ROOT', run.root)
      if (!safety) {
        const pendingRecovery = original.pendingAt === run.through && unresolved(run)
        check(pendingRecovery || (original.task?.ref === run.task.ref && original.task.version === run.task.version),
          'TASK_CHANGED', '任务来源变化，请核实原票及授权', original.snapshot ? {
            previous: {version: run.task.version, directives: run.task.directives, source: run.source, stop: run.stop},
            current: {version: original.task.version, directives: original.task.directives},
            changes: original.snapshot.changes
          } : {})
        const changed = changes(run, versions)
        const paths = rules.documents.map(doc => join(project.root, doc.path))
        check(changed.every(path => paths.includes(path) && versions[path]),
          'MATERIAL_MISMATCH', '请恢复原版工具和缺失规约 ' + changed.join(', '), {changed})
        check(!changed.length || command === 'resume', 'RECOVERY_REQUIRED', '规约已更新，请恢复', {changed})
      }
      if (isControl) control(run, command, args)
      else if (command === 'resume') resume(run, args, versions)
      else report(run, command, args)
    }
    run.through++
    saveRun(db, run)
    const receipt = { command, through: run.through, generation: run.generation,
      issued: !isControl && !args.fact && run.held }
    db.prepare('INSERT INTO requests VALUES (?, ?, ?, ?)').run(request, payload, run.id, JSON.stringify(receipt))
    return response(run, receipt, request, false)
  })
}
