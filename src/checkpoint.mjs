import { check, digest } from './project.mjs'
import { findRun, saveRun, withStore } from './store.mjs'
import { changes, requireFields } from './recovery.mjs'
import { materials } from './kit.mjs'
import { verifyScope } from './claims.mjs'
import { loadTasks } from './frontier.mjs'
import { observeComment, planComment, replaceComment } from './comment.mjs'

export function unresolved(run) {
  const op = run.operations?.at(-1)
  if (op && !op.receipt) return op
}

function guidance(op, observation) {
  if (op.receipt) return '已有回执，禁止重复执行'
  if (observation?.state === 'conflict') return '保留现场并核对 ' + observation.reason
  if (op.state === 'prepared') return '尚未领取，核对当前授权和来源后用原请求领取'
  if (observation?.state === 'applied') return '回读匹配，用 checkpoint reconcile 补原回执'
  if (observation?.state === 'unchanged') return '核实原进程已停止及未生效依据，再核对授权和尝试号'
  return '跟踪领取者，结果不明用 checkpoint inspect 核对原票'
}

function view(run, operation, observation, execute = false) {
  const {binding, operations, ...visible} = run
  if (!operation) {
    const summary = (operations || []).map(({message, ...op}) => ({...op, next: guidance(op)}))
    return {run: visible, operations: summary}
  }
  return {run: visible, operation, observation, execute, receipt: operation.receipt, next: guidance(operation, observation)}
}

function current(db, project, id) {
  const run = findRun(db, id)
  check(run.root === project.root, 'WRONG_ROOT', run.root)
  return run
}

function lookup(run, id) {
  const op = run.operations?.find(item => item.id === id)
  check(op, 'OPERATION_UNKNOWN', '请核对原操作 ' + id)
  return op
}

function persist(db, run) {
  run.through++
  saveRun(db, run)
}

function writer(run, binding) {
  check(run.held && run.binding === binding, 'STALE_BINDING', '请核实原写者及当前绑定')
}

function permit(run, binding) {
  writer(run, binding)
  check(!run.dispatches, 'COORDINATOR_ONLY', '协调席没有票据修改权')
  check(run.state === 'active', run.state.toUpperCase(), '请核对当前控制状态')
  check(!run.recovering, 'RECOVERY_REQUIRED', '请确认恢复轮次')
  check(!run.stopped && !run.blocked && (!run.pending || unresolved(run)),
    'NOT_READY', '请核实停写、阻塞和未决事项')
  check(!run.task.github, 'LOCAL_ONLY', '当前操作只支持本地票据')
}

// Read the graph and kit outside the transaction. The write compares the Run position again.
function verifyInputs(project, run) {
  verifyScope(project, run)
  check(!changes(run, materials(project)).length, 'RECOVERY_REQUIRED', '工具或规约发生变化')
  const actual = loadTasks(project, run.task.file, run.task.only).task
  check(actual.ref === run.task.ref && actual.version === run.task.version, 'TASK_CHANGED', run.task.file)
}

function prior(db, run, request, payload) {
  const row = db.prepare('SELECT * FROM requests WHERE key=?').get(request)
  if (!row) return
  check(row.run === run.id && row.payload === payload, 'REQUEST_CONFLICT', '同一请求键的内容不同')
  return lookup(run, JSON.parse(row.receipt).operation)
}

function prepare(project, before, args, request, payload) {
  verifyInputs(project, before)
  const id = digest(JSON.stringify([before.id, request]))
  const plan = planComment(project, before.task, id, args.message)
  return withStore(project, 'checkpoint comment', db => {
    const run = current(db, project, before.id)
    const existing = prior(db, run, request, payload)
    if (existing) return view(run, existing)
    permit(run, args.binding)
    check(!unresolved(run), 'OPERATION_PENDING', '请核实在途评论')
    check(run.through === before.through, 'STALE_VIEW', '请核对最新现场')
    const op = {
      id, request, ...plan, message: args.message, source: args.source,
      preparedBy: run.owner, through: run.through + 1, state: 'prepared', attempts: []
    }
    run.operations ??= []
    run.operations.push(op)
    run.pending = 'checkpoint ' + id
    persist(db, run)
    db.prepare('INSERT INTO requests VALUES (?, ?, ?, ?)').run(request, payload, run.id, JSON.stringify({operation: id}))
    return view(run, op)
  })
}

function claim(project, before, operation, args) {
  return withStore(project, 'checkpoint claim', db => {
    const run = current(db, project, before.id)
    const op = lookup(run, operation.id)
    if (op.receipt || op.attempts.length !== operation.attempts.length) return view(run, op)
    permit(run, args.binding)
    check(run.through === before.through, 'STALE_VIEW', '请核对最新现场')
    const attempt = {
      number: op.attempts.length + 1, owner: run.owner, generation: run.generation,
      pid: process.pid, through: run.through + 1, evidence: args.evidence
    }
    op.attempts.push(attempt)
    // After this commit a dead process may have reached either side of rename.
    op.state = 'uncertain'
    persist(db, run)
    return view(run, op, undefined, true)
  })
}

function settle(project, runId, operation, args, observation, executed = false) {
  return withStore(project, 'checkpoint receipt', db => {
    const run = current(db, project, runId)
    const op = lookup(run, operation.id)
    if (op.receipt) return view(run, op, observation)
    writer(run, args.binding)
    check(op.attempts.length === operation.attempts.length, 'STALE_ATTEMPT', '先核对新尝试')
    const applied = observation.state === 'applied'
    check(applied ? op.attempts.length > 0 : run.state === 'stopping' && observation.state === 'unchanged',
      'UNCONFIRMED', '缺少可核实的结果')
    if (applied) {
      // Advance only to the predicted version, never adopt unrelated edits.
      run.task.version = op.expectedVersion
      if (run.task.sourceVersion) run.task.sourceVersion = op.expectedHash
    }
    op.state = applied ? 'applied' : 'cancelled'
    run.pending = null
    op.receipt = {
      operation: op.id, attempt: op.attempts.length, state: op.state, through: run.through + 1,
      result: observation.hash, by: run.owner, reconciled: !executed, evidence: args.evidence
    }
    persist(db, run)
    return view(run, op, observation, executed)
  })
}

function apply(project, before, op, args) {
  try {
    verifyInputs(project, before)
  } catch (error) {
    // A competing claimant may have replaced the ticket during our graph read.
    const latest = withStore(project, 'status', db => {
      const run = current(db, project, before.id)
      return view(run, lookup(run, op.id))
    })
    if (latest.operation?.receipt || latest.operation?.attempts.length > op.attempts.length) return latest
    throw error
  }
  const claimed = claim(project, before, op, args)
  if (!claimed.execute) return claimed
  const active = claimed.operation
  try {
    replaceComment(project, active, () => {
      verifyInputs(project, claimed.run)
      const verified = withStore(project, 'status', db => {
        const run = current(db, project, before.id)
        permit(run, args.binding)
        check(run.through === claimed.run.through && unresolved(run)?.id === op.id,
          'STALE_VIEW', '领取后现场变化，请核实原操作')
        return {permitted: true}
      })
      check(verified.permitted && verified.instance === claimed.instance, 'STORE_IDENTITY', '请核对原库实例')
    })
  } catch (error) {
    check(false, error.code || 'WRITE_UNCERTAIN', '保留占用，请核实原操作 ' + op.id + ' ' + error.message,
      {operation: active, observation: observeComment(project, active)})
  }
  const observation = observeComment(project, active)
  check(observation.state === 'applied', 'WRITE_UNCERTAIN', '回读存在冲突，请保留现场',
    {operation: active, observation})
  return settle(project, before.id, active, args, observation, true)
}

function verifyStopped(op, args) {
  const attempt = op.attempts.at(-1)
  if (!attempt) return
  check(args.stopped && args.evidence && args.attempt === String(attempt.number),
    'WRITER_UNKNOWN', '请核对原尝试号，确认已停写并给出依据')
  try {
    process.kill(attempt.pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return
  }
  check(false, 'WRITER_UNKNOWN', '原进程仍在或状态未知 ' + attempt.pid)
}

export function checkpoint(command, project, args, request, payload) {
  const comment = command === 'checkpoint comment'
  const reconcile = command === 'checkpoint reconcile'
  if (comment) requireFields(args, 'binding', 'source', 'message')
  else if (reconcile) requireFields(args, 'binding', 'operation')
  else if (command === 'checkpoint inspect') requireFields(args, 'run', 'operation')
  else requireFields(args, 'run')
  const id = args.run || args.binding.split('.')[0]
  const snapshot = withStore(project, 'status', db => {
    const run = current(db, project, id)
    if (comment) return {run, op: prior(db, run, request, payload)}
    if (command === 'checkpoint summary') return view(run)
    return {run, op: lookup(run, args.operation)}
  })
  check(snapshot.run, 'STORE_MISSING', snapshot.database)
  if (command === 'checkpoint summary') return snapshot
  const {run, op} = snapshot
  if (command === 'checkpoint inspect') return view(run, op, observeComment(project, op))
  if (op?.receipt) return view(run, op)
  writer(run, args.binding)
  if (comment) {
    if (op && op.state !== 'prepared') return view(run, op)
    check(!unresolved(run) || op, 'OPERATION_PENDING', '请核实原操作 ' + unresolved(run)?.id)
    permit(run, args.binding)
    const planned = op ? view(run, op) : prepare(project, run, args, request, payload)
    if (planned.operation.state !== 'prepared') return planned
    return apply(project, planned.run, planned.operation, args)
  }

  const observation = observeComment(project, op)
  if (observation.state === 'applied' && op.attempts.length) return settle(project, id, op, args, observation)
  if (observation.state !== 'unchanged') return view(run, op, observation)
  if (run.state === 'stopping') {
    verifyStopped(op, args)
    // The original writer may have exited after our first read.
    const final = observeComment(project, op)
    if (final.state === 'conflict') return view(run, op, final)
    return settle(project, id, op, args, final)
  }
  if (!args.retry) return view(run, op, observation)
  permit(run, args.binding)
  check(args.attempt === String(op.attempts.length), 'STALE_ATTEMPT', '请核对当前尝试号')
  verifyStopped(op, args)
  return apply(project, run, op, args)
}
