import { randomUUID } from 'node:crypto'
import { check, digest } from './project.mjs'

export function requireFields(input, ...names) {
  for (const name of names) check(input[name]?.trim(), 'MISSING_FIELD', '请补充 --' + name)
}

export function control(run, command, args) {
  requireFields(args, 'source')
  check(run.held && run.state !== 'stopping', 'STOPPED', '任务终止中或已结束')
  if (command === 'control resume') {
    check(!args.actor || (run.session?.actor === args.actor && !run.handoff), 'STALE_BINDING', '请由当前持权人解除暂停')
    check(!run.recovering, 'RECOVERY_REQUIRED', '请先确认当前恢复轮次，再解除暂停')
    check(run.state === 'paused' && String(run.controlRev) === args.pause,
      'STALE_CONTROL', '请核对最新暂停及继续授权')
    run.state = 'active'
    run.stopped = false
  } else {
    run.state = command === 'control pause' ? 'paused' : 'stopping'
  }
  run.controlRev++
  run.controls.push({ command, source: args.source, rev: run.controlRev, through: run.through + 1 })
}

export function changes(run, versions) {
  const files = new Set([...Object.keys(run.materials), ...Object.keys(versions)])
  return [...files].filter(file => run.materials[file] !== versions[file])
}

function confirmation(run) {
  const fields = [run.id, run.binding, run.round, run.contextRev, run.materials,
    run.revision ?? run.through, run.controlRev]
  if (run.sharedContextRev) fields.push(run.sharedContextRev)
  return digest(JSON.stringify(fields))
}

export function checkPosition(run, through) {
  // A sibling's ordinary progress advances the stream without invalidating this role's view.
  const position = Number(through)
  const minimum = run.revision ?? run.through
  check(Number.isSafeInteger(position) && String(position) === through && position >= minimum &&
    position <= run.through, 'STALE_VIEW', '请先用 status 核对最新现场')
}

function recoveryView(run) {
  return JSON.stringify([run.revision ?? run.through, run.controlRev, run.contextRev, run.sharedContextRev])
}

export function resume(run, args, versions) {
  check(run.held, 'STOPPED', '任务已结束')
  if (args.confirm) {
    check(run.binding === args.binding && run.recovering && !changes(run, versions).length &&
      (args.confirm === String(run.round) ? run.readView === recoveryView(run) : confirmation(run) === args.confirm), 'STALE_CONFIRMATION', '现场已变化，请重新读取并确认最新一轮')
    run.confirmed = { round: run.round, contextRev: run.contextRev,
      through: run.through, materials: run.materials, generation: run.generation }
    run.recovering = false
    return
  }
  requireFields(args, 'through')
  checkPosition(run, args.through)
  if (args.binding) {
    check(args.binding === run.binding, 'STALE_BINDING', '原绑定已失效')
  } else {
    requireFields(args, 'run', 'owner', 'takeover', 'source')
    check(args.stopped || args.isolated, 'WRITER_UNKNOWN', '先确认原写者已停或隔离')
    run.transfers.push({ owner: run.owner, generation: run.generation, bindingHash: digest(run.binding),
      to: args.owner, source: args.source, evidence: args.takeover, isolated: Boolean(args.isolated) })
    run.binding = run.id + '.' + randomUUID()
    run.owner = args.owner
    run.generation++
    run.stopped = run.state !== 'active'
  }
  if (changes(run, versions).length) {
    run.materials = versions
    run.contextRev++
  }
  run.readView = recoveryView({...run, revision: run.through + 1})
  run.round++
  run.recovering = true
}

export function response(run, receipt, request, replayed) {
  const { binding, ...visible } = run
  const {claim, ...record} = receipt
  const result = {run: visible, receipt: record, request}
  if (claim && run.handoff?.claimHash === digest(claim)) result.claim = claim
  if (replayed) result.execute = false
  if (run.held && !run.handoff && receipt.generation === run.generation && receipt.issued) {
    result.binding = binding
    if (receipt.command === 'resume' && run.recovering && (run.revision ?? run.through) === (receipt.revision ?? receipt.through)) {
      result.confirm = confirmation(run)
    }
  }
  if (['dispatch', 'reassign', 'revise'].includes(receipt.command) && result.binding && run.state === 'active' && !run.recovering &&
      run.dispatches.some(item => item.id === receipt.dispatch && item.state === 'reserved' && item.generation === receipt.grant && !item.host)) {
    result.invite = invitation(run, receipt.dispatch, receipt.grant)
  }
  return result
}

export function invitation(run, dispatch, grant) {
  const parts = [run.binding, dispatch]
  if (grant) parts.push(grant)
  return digest(JSON.stringify(parts))
}
