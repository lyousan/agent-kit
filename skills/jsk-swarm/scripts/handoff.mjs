import { checkRecipient, receiverKey } from './session.mjs'
import { verifyHost } from './orca-handoff.mjs'
import { unresolved } from './checkpoint.mjs'
import { randomUUID } from 'node:crypto'
import { check, digest } from './project.mjs'
import { checkPosition, invitation, requireFields } from './recovery.mjs'

function available(run, owner) {
  return !run.dispatches.some(d => d.owner === owner &&
    (d.state === 'active' || (d.repair && d.state === 'reserved')))
}

function verifiedExit(args) {
  requireFields(args, 'evidence', 'source')
  check(args.stopped || args.isolated, 'WRITER_UNKNOWN', '核实原会话停写或隔离后才可恢复交接')
}

function rotate(run, owner, args) {
  run.transfers.push({owner: run.owner, generation: run.generation, bindingHash: digest(run.binding),
    to: owner, source: args.source, handoff: run.handoff.id, through: run.through + 1})
  // A directed package may already be in transit when the coordinator changes.
  for (const item of run.dispatches) {
    if (item.state === 'reserved') item.inviteHash ??= digest(invitation(run, item.id, item.generation))
  }
  run.generation++
  run.binding = run.id + '.' + randomUUID()
  run.owner = owner
  run.handoffs ??= []
  run.handoffs.push(run.handoff)
  delete run.handoff
}

export function handoff(run, command, args, host) {
  check(run.held && run.dispatches && run.state !== 'stopping', 'NOT_READY', '请核对协调 Run 与控制状态')
  requireFields(args, 'through', 'source')
  checkPosition(run, args.through)
  const current = run.handoff
  if (command === 'handoff prepare') {
    check(!run.pending || (!args.binding && (unresolved(run)?.github || run.publishingNow)), 'OPERATION_PENDING', '请先核实协调者未决操作')
    if (args.binding) {
      check(!current && run.binding === args.binding && !run.recovering, 'STALE_BINDING', '请核对当前协调者和交接')
    } else {
      verifiedExit(args)
      // The verified exit supersedes the old session's unfinished recovery.
      run.recovering = false
      if (current) {
        check(current.id === args.handoff && current.state === 'claimed', 'HANDOFF_BUSY', '请核对在途交接')
        run.handoffs ??= []
        run.handoffs.push({...current, state: 'superseded', evidence: args.evidence})
      }
    }
    run.handoff = {id: randomUUID(), state: 'prepared', host: verifyHost(run, command, args, host), from: run.owner, target: args.to, recipient: args.recipient || args.actor,
      generation: run.generation, through: run.through + 1, source: args.source, evidence: args.evidence}
    return
  }
  requireFields(args, 'handoff')
  check(current?.id === args.handoff && current.generation === run.generation, 'STALE_HANDOFF', '交接已变化')
  if (command === 'handoff claim') {
    requireFields(args, 'owner', 'request')
    check(current.state === 'prepared' && (!current.target || current.target === args.owner) &&
      args.owner !== run.owner && available(run, args.owner),
      'HANDOFF_BUSY', '请核对接收者和现有绑定')
    if (args.actor) {
      check(current.recipient === args.actor, 'WRONG_RECIPIENT', '请核对交接接收会话')
      checkRecipient(run, args.actor)
    }
    current.receiver = verifyHost(run, command, args, host)
    current.state = 'claimed'
    current.owner = args.owner
    current.claimedAt = run.through + 1
    const token = args.actor ? receiverKey(run, args.actor) : digest(JSON.stringify([run.binding, current.id, args.request]))
    current.claimHash = digest(token)
    return token
  }
  if (command === 'handoff cancel') {
    check(run.binding === args.binding && current.state === 'prepared' && !current.evidence,
      'HANDOFF_BUSY', '仅原协调者可撤回无人认领的正常交接')
    verifyHost(run, command, args, host)
    current.state = 'cancelled'
    rotate(run, run.owner, args)
    return
  }
  requireFields(args, 'claim')
  check(current.state === 'claimed' && current.claimHash === digest(args.claim), 'STALE_HANDOFF', '核对认领回执')
  check(!run.pending && !run.dispatches.some(d => d.state === 'reserved' && d.host?.state === 'uncertain'),
    'OPERATION_PENDING', '先核实在途外部操作')
  check(available(run, current.owner), 'HANDOFF_BUSY', '接收者已承担实施或返修')
  run.orca = verifyHost(run, command, args, host)
  current.state = 'confirmed'
  run.recovering = false
  run.stopped = run.state === 'paused'
  rotate(run, current.owner, args)
}
