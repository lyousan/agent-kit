import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { cliVersion, materials, roleGuide } from './kit.mjs'
import { check, digest, projectAt } from './project.mjs'
import { claimVersion, loadTasks } from './frontier.mjs'
import { claims, occupancy, verifyScope, writeScope } from './claims.mjs'
import { describeRules, rulesAt } from './rules.mjs'
import { checkSnapshot } from './github.mjs'
import { findRun, saveRun, withStore } from './store.mjs'
import { changes, control, requireFields, response, resume } from './recovery.mjs'
import { updateWorker, workerInputs, workerResponse, workerView } from './worker.mjs'
import { capabilities, inspect, launch, observe, reconcile } from './orca.mjs'
import { annotate } from './insighter.mjs'
import { inspectHandoff, orcaSession, useRun, verifyDispatch, verifyInbox } from './orca-handoff.mjs'
import { handoff } from './handoff.mjs'
import { relatedTicket, refreshWaits } from './coordination.mjs'
import { board, checkRelease, dispatch, prepareDispatch } from './dispatch.mjs'
import { checkpoint, unresolved } from './checkpoint.mjs'
import { readable, reviewAction, reviewInputs, reviewPackage, reviewedRepair, requireApproval } from './review.mjs'
import { checkRecipient, rememberSession } from './session.mjs'
import { publicationTask, publicationTargets } from './spec.mjs'

function accept(db, project, args, selection, versions, cli) {
  const {task, tickets, spec, write} = selection
  const parent = task.github && write?.limit
  if (args.delivery) {
    check(['push', 'pr', 'merge'].includes(args.delivery) && !args.publish, 'INVALID_SCOPE', '交付上限为 push、pr 或 merge')
  }
  if (args.publish) {
    check(!task.github && task.file === spec && !args.only && !write?.limit && !args.dispatch && !args.write,
      'INVALID_SCOPE', '请单独用 --report 或本地 spec.md 接手发布')
  } else if (parent) {
    requireFields(args, 'wave', 'only', 'verified')
    check(task.file === spec && !task.pending.length && selection.snapshot.issues[0].state === 'open',
      'VERIFY_PARENT', '请核实父票、计划和授权范围')
  } else check(task.file !== spec, 'SELECT_TICKET', '请从 frontier 选择一张已授权的票')
  requireFields(args, 'version', 'owner', 'source', 'stop')
  check(claimVersion(task.version, selection.rules, write) === args.version, 'TASK_CHANGED', '请重新核对任务、规约、分支及修改路径',
    {changes: selection.snapshot?.changes})
  check(!selection.rules.pending.length || args.verified, 'VERIFY_RULES', '请用 --verified 记录项目规约核对依据',
    {rules: selection.rules})
  if (args.publish) {
    requireFields(args, 'verified')
  } else if (parent) {
    check(tickets.some(ticket => !ticket.accepted && !ticket.reasons.length),
      'NOT_READY', '本波没有可派工的子票', {tickets})
  } else if (tickets) {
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
    id, root: project.root, task, publishing: args.publish, delivery: args.delivery, goal, write, verified: args.verified, claimVersion: args.version,
    source: args.source, stop: args.stop, scope: args.scope || task.file,
    constraint: args.constraint, role: write?.limit ? 'Coordinator' : 'Implementer', skill: 'jsk-swarm',
    claimFormat: 2, ...(write?.limit && {dispatches: []}),
    cli, phase: write?.limit ? 'coordination' : 'implementation', round: 0, recovering: false,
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
  const op = unresolved(run) || run.publishingNow
  if (op) {
    check(command === 'progress' && args.stopped && !args.settled && !args.pending, 'OPERATION_PENDING',
      '先核实原操作 ' + op.id)
  }
  if (command === 'progress' && args.stopped) {
    check(!args.resolved && !args.decision && !args.constraint && !args.reject,
      'CONFLICT', '停写确认与约束修改请分别报告')
    if (args.settled) run.pending = null
    else if (args.pending) run.pending = args.pending
    run.stopped = true
    run.reports.push(entry)
    if (run.state === 'stopping' && args.settled && !args.pending) {
      checkRelease(run)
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
      checkRelease(run)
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
  if (args.run) {
    const run = findRun(db, args.run)
    if (run.questions && project.root !== run.root) {
      const local = run.dispatches.findLast(step => step.root === project.root && step.state === 'active')
      run.questions = local ? run.questions.filter(q => q.from === local.id || q.to === local.id) : []
    }
    return view(run)
  }
  const held = claims(db)
  const local = held.find(row => row.root === project.root)
  if (!local) return {candidates: [], claims: held}
  const run = findRun(db, local.id)
  if (!local.dispatch) return {...view(run), claims: held}
  if (local.phase === 'reserved') return {reservation: local, candidates: [], claims: held}
  return {run: workerView(run, run.dispatches.find(item => item.id === local.dispatch)), claims: held}
}

export function runtime(command, project, args) {
  if (command === 'review show') {
    requireFields(args, 'run', 'review')
    const readOnly = {...project, reviewOnly: true}
    try {
      const {run} = runtime('status', readOnly, {run: args.run})
      readable(run, args.review)
      const rules = rulesAt(project.root)
      const original = originalTask(command, readOnly, run, args, rules)
      verifyOriginal(run, original, materials(project, rules), rules, project, command)
      const observed = reviewInputs(readOnly, run, command, args, original, rules)
      return withStore(readOnly, 'status', db => {
        const current = findRun(db, run.id)
        checkSnapshot(db, original.snapshot?.guard)
        return reviewPackage(current, readable(current, args.review), observed)
      })
    } catch (error) {
      check(false, error.code || 'VERIFY_REVIEW', '请主持人核对控制、审查轮次与材料')
    }
  }
  if (command === 'hosts') return capabilities()
  if (command === 'handoff inspect') {
    requireFields(args, 'run')
    const {run} = runtime('status', project, args)
    const host = inspectHandoff(run, args['orca-run'])
    check(host, 'NO_REFERENCE', '请核对原 Orca Run')
    return {through: run.through, ...host}
  }
  if (command === 'inspect') {
    requireFields(args, 'run', 'dispatch')
    const {run} = runtime('status', project, {run: args.run})
    const item = run.dispatches?.find(step => step.id === args.dispatch)
    return item?.host?.dispatchId ? inspect(item.host) : observe(item?.host)
  }
  if (command === 'board') {
    const result = withStore(project, 'status', db => board(db, args.run))
    check(!args.run || result.runs, 'STORE_MISSING', result.database)
    const runs = result.runs || []
    if (args.insighter) annotate(runs, args.insighter)
    return {boardVersion: 1, instance: result.instance, runs}
  }
  if (command === 'status') {
    const result = withStore(project, command, db => status(db, project, args))
    check(!args.run || result.run, 'STORE_MISSING', result.database)
    if (args.since !== undefined) {
      const {run} = result
      const position = Number(args.since)
      check(args.json && !args.run && run && Number.isSafeInteger(position) && position >= 0 && position <= run.through,
        'INVALID_CURSOR', '请从本工作树使用 status --since N --json 核对有效位置')
      const newer = event => event.through > position
      return {id: run.id, role: run.role, roleGuide: run.roleGuide, dispatch: run.dispatch, through: run.through, state: run.state,
        held: run.held, stopped: run.stopped, pending: run.pending, stop: run.stop, controlRev: run.controlRev,
        needsRecovery: Boolean(run.needsRecovery || run.recovering), blocked: run.blocked,
        questions: run.questions?.filter(q => !q.answer || q.answeredAt > position), waits: run.waits,
        controls: run.controls.filter(newer), reports: run.reports.filter(newer),
        decisions: [...(run.sharedDecisions || []), ...run.decisions].filter(newer),
        steps: run.dispatches?.filter(newer).map(({id, owner, state, through}) => ({id, owner, state, through}))}
    }
    return args.run ? result : {claims: [], ...result}
  }
  const checkpointCommand = command.startsWith('checkpoint ')
  if (checkpointCommand && !['checkpoint comment', 'checkpoint github'].includes(command)) return checkpoint(command, project, args)
  // Identify the request before opening the store, including during read-only preflight.
  const payload = command === 'checkpoint github'
    ? digest(JSON.stringify([command, args.binding?.split('.')[0], args.source, args.kind, args.revision, args.set]))
    : command === 'checkpoint comment'
    ? digest(JSON.stringify([command, args.binding?.split('.')[0], args.source, args.message]))
    : digest(JSON.stringify([command, project.root,
      ...(['handoff claim', 'handoff confirm'].includes(command) && orcaSession() ? [orcaSession()] : []),
      Object.entries(args).filter(([key]) => !['json', 'request'].includes(key)).sort()]))
  const request = args.request || payload
  try {
    if (checkpointCommand) return checkpoint(command, project, args, request, payload)
    const result = update(command, project, args, request, payload)
    if (result.execute === false) return result
    if (command === 'handoff claim' && result.run.handoff?.host) {
      result.switch = useRun(result.run, args, () => runtime('status', project, {run: result.run.id}).run)
      return result
    }
    if (!args.orca) return result
    const step = result.run.dispatches.find(item => item.id === result.receipt.dispatch)
    // The reservation and unique launch claim have committed. Never replay the external call.
    const outcome = launch(result.run, step)
    return withStore(project, 'receipt', db => {
      const run = findRun(db, result.run.id)
      const current = run.dispatches.find(item => item.id === step.id)
      const host = current.host || current.transfers?.find(t => t.host)?.host
      if (host?.state === 'uncertain') Object.assign(host, outcome)
      run.revision = ++run.through
      saveRun(db, run)
      return {...view(run), receipt: result.receipt, request}
    })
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
  const [boundRun, step, token] = args.binding?.split('.') || []
  const id = args.run || boundRun
  const joining = command === 'accept' && args.dispatch
  const worker = joining || (token && step)
  if (command === 'accept' && (args.dispatch || args.run || args.invite)) {
    check(joining && !args.task && !args.write && !args.coordinate && !args.only && !args.repo && !args.wave,
      'CONFLICT', '请按工作包指定 --run、--dispatch 和 --owner')
  }
  const safety = command === 'control pause' || command === 'control cancel' || args.fact || (command === 'progress' && args.stopped)
  const rules = safety ? null : rulesAt(project.root)
  let selection
  if (command === 'accept') {
    check(args.report || (!args.parent && !args.map), 'INVALID_SCOPE', '发布映射需指定 --report')
    if (args.report) {
      check(args.publish && !worker && !args.refresh, 'INVALID_SCOPE', '请用 accept --publish --report -')
      const task = publicationTask(project, args, rules)
      selection = {task, spec: task.file}
    } else if (!worker) selection = loadTasks(project, args.task, args.only, {...args, rules})
  }
  if (selection) {
    selection.rules = describeRules(project.root, rules)
    const targets = selection.task.publication && publicationTargets(selection.task)
    selection.write = writeScope(project, args.write, args.coordinate, targets)
  }
  check(!selection?.snapshot || args.refresh, 'REFRESH_REQUIRED', '认领 GitHub 任务需要 --refresh')
  const versions = safety || worker ? null : materials(project, rules)
  const cli = selection ? cliVersion : null
  let prepared
  let dispatchDocuments
  const reviewing = command.startsWith('review ')
  const transfer = command.startsWith('handoff ')
  const replayFirst = transfer || reviewing || command === 'revise' || command === 'close'
  if (args.orca || replayFirst) {
    // Retrieve a prior claim before contacting a potentially unavailable host.
    const previous = withStore(project, 'status', db => {
      const prior = db.prepare('SELECT * FROM requests WHERE key=?').get(request)
      if (!prior) return {}
      check(prior.payload === payload, 'REQUEST_CONFLICT', '同一请求键的内容不同')
      const run = findRun(db, prior.run)
      const receipt = JSON.parse(prior.receipt)
      if (replayFirst) return response(run, receipt, request, true)
      return {...view(run), receipt, request, execute: false}
    })
    if (previous.receipt) return previous
  }
  if (command === 'dispatch') prepared = prepareDispatch(project, args)
  let original
  if (!selection) {
    check(id, 'MISSING_FIELD', '请核对当前会话或 --run')
    if (!safety) {
      const observed = withStore(project, 'status', db => status(db, project, {run: id}))
      check(observed.run, 'STORE_MISSING', observed.database)
      if (transfer) {
        prepared = inspectHandoff(observed.run, args['orca-run'])
        if (command === 'handoff confirm' && prepared?.bound) verifyInbox(prepared)
      }
      if (command === 'reconcile') {
        check((args.binding || args.claim) && !worker, 'STALE_BINDING', '请核对协调权')
        const item = observed.run.dispatches?.find(d => d.id === args.dispatch)
        prepared = observe(item?.host)
      }
      if (worker) original = workerInputs(project, observed.run, worker, rules, joining, args.refresh)
      else {
        original = command === 'withdraw' && observed.run.state === 'stopping'
          ? {cancelling: true} : originalTask(command, project, observed.run, args, rules)
        if (reviewing || (observed.run.reviews && ['close', 'complete', 'revise'].includes(command))) {
          original.review = reviewInputs(project, observed.run, command, args, original, rules)
        }
        if (command === 'dispatch') {
          prepared.ticket = relatedTicket(project, observed.run, args, rules, original)
          dispatchDocuments = rulesAt(prepared.worker.root).documents
        }
        if (observed.run.orca && ['dispatch', 'revise', 'reassign'].includes(command)) {
          original.orca = verifyDispatch(observed.run)
        }
        if (['close', 'revise', 'reassign'].includes(command)) {
          const step = observed.run.dispatches?.find(d => d.id === args.dispatch)
          if (step && ['active', 'reported'].includes(step.state)) {
            let tree
            try {
              tree = projectAt(step.root)
            } catch {
              check(false, 'WORKTREE_MISSING', '请找回原工作树并核实候选和占用 ' + step.root)
            }
            check(tree.root === step.root && tree.project === project.project, 'WRONG_PROJECT', step.root)
            verifyScope(tree, step)
            if (command !== 'close') dispatchDocuments = rulesAt(tree.root).documents
          }
          relatedTicket(project, observed.run, args, rules, original)
        }
      }
    }
  }
  return withStore(project, command, db => {
    const prior = db.prepare('SELECT * FROM requests WHERE key=?').get(request)
    if (prior) {
      check(prior.payload === payload, 'REQUEST_CONFLICT', '同一请求键的内容不同')
      const run = findRun(db, prior.run)
      const receipt = JSON.parse(prior.receipt)
      if (receipt.worker) return workerResponse(run, project, args, receipt, request, true)
      if (selection && run.held && run.generation === receipt.generation) verifyScope(project, run, selection.write)
      return response(run, receipt, request, true)
    }
    const run = selection ? accept(db, project, args, selection, versions, cli) : findRun(db, id)
    checkSnapshot(db, (selection || original)?.snapshot?.guard)
    let receipt
    if (worker) {
      receipt = updateWorker(run, project, command, args, request, worker, original, report)
    } else {
      let review
      let dispatchId
      let claim
      if (!selection) {
        const memberStop = isControl && safety && run.dispatches?.some(item =>
          item.root === project.root && item.state === 'active')
        check(run.root === project.root || memberStop, 'WRONG_ROOT', run.root)
        if (!safety && !(original.cancelling && run.state === 'stopping')) {
          verifyOriginal(run, original, versions, rules, project, command)
        }
        const cancelling = run.state === 'stopping' && command === 'progress' && args.stopped
        check(!run.handoff || transfer || isControl || cancelling || args.fact || command === 'reconcile',
          'HANDOFF_FROZEN', '交接期间暂停协调操作')
        check(command !== 'resume' || !run.dispatches || args.binding, 'HANDOFF_REQUIRED', '协调者换人请使用 handoff')
        if (['close', 'complete'].includes(command)) requireApproval(run, args, original.review)
        if (reviewing) review = reviewAction(run, command, args, original.review)
        else if (transfer) claim = handoff(run, command, args, prepared)
        else if (isControl) {
          const member = memberStop ? run.dispatches.find(d => d.root === project.root && d.state === 'active') : run
          check(!args.actor || member.session?.actor === args.actor, 'STALE_BINDING', '请由当前参与者登记控制')
          control(run, command, args)
        }
        else if (command === 'reconcile') dispatchId = reconcile(run, args, prepared)
        else if (command === 'resume') resume(run, args, versions)
        else if (['dispatch', 'withdraw', 'close', 'reassign', 'ask', 'answer', 'wait', 'revise'].includes(command)) {
          if (command === 'revise') prepared = reviewedRepair(run, args, original.review)
          if (args.recipient && run.dispatches) checkRecipient(run, args.recipient)
          dispatchId = dispatch(db, run, args, prepared, command)
          if (args.recipient || dispatchDocuments) {
            const item = run.dispatches.find(d => d.id === dispatchId)
            if (args.recipient) item.recipient = args.recipient
            if (dispatchDocuments) item.roleGuide = roleGuide(item.repair ? 'Fixer' : 'Implementer', dispatchDocuments)
          }
          if (original.orca) run.orca = original.orca
        } else report(run, command, args)
      }
      if (selection || command === 'resume' || reviewing) {
        run.rules = rules.documents.map(({type, path, source, hash}) => ({type, path, source, hash}))
        const fixing = run.role === 'Implementer' && run.reviews?.at(-1)?.rulings?.some(r => r.decision === 'accept')
        run.roleGuide = roleGuide(fixing ? 'Fixer' : run.role, run.rules)
      }
      if (run.dispatches && !args.fact) run.revision = run.through + 1
      receipt = {command, claim, review, dispatch: dispatchId, grant: run.dispatches?.find(d => d.id === dispatchId)?.generation, through: run.through + 1, revision: run.revision,
        generation: run.generation, issued: !isControl && !args.fact && !run.handoff && run.held}
    }
    if (command === 'accept' || (command === 'resume' && (args.confirm || args.takeover)) ||
        command === 'handoff confirm' || command === 'handoff cancel') {
      rememberSession(worker ? run.dispatches.find(item => item.id === worker) : run)
    }
    refreshWaits(run)
    run.through++
    saveRun(db, run)
    db.prepare('INSERT INTO requests VALUES (?, ?, ?, ?)').run(request, payload, run.id, JSON.stringify(receipt))
    if (worker) return workerResponse(run, project, args, receipt, request, false)
    return response(run, receipt, request, false)
  })
}

export function originalTask(command, project, run, args, rules) {
  check(run.root === project.root, 'WRONG_ROOT', run.root)
  verifyScope(project, run)
  const task = run.task
  if (task.publication) return {task}
  if (task.github && ((command === 'resume' && !args.binding) ||
      ['dispatch', 'revise', 'reassign', 'handoff confirm'].includes(command))) {
    check(args.refresh, 'REFRESH_REQUIRED', '派工或接管 GitHub 任务需要 --refresh')
  }
  // A landed comment can change the ticket before its receipt. Allow recovery
  // of the binding for reconciliation while keeping ordinary work frozen.
  if ((command === 'resume' || command === 'handoff prepare' || command === 'handoff claim') && (unresolved(run) || run.publishingNow)) return {pendingAt: run.through}
  return loadTasks(project, task.file, task.only, {refresh: args.refresh, wave: task.wave, continuing: true, rules})
}

export function verifyOriginal(run, original, versions, rules, project, command) {
  const pendingRecovery = original.pendingAt === run.through && (unresolved(run) || run.publishingNow)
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
