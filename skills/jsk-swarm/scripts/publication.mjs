import { spawnSync } from 'node:child_process'
import { check, digest } from './project.mjs'
import { findRun, saveRun, withStore } from './store.mjs'
import { originalTask, verifyOriginal } from './runtime.mjs'
import { describeRules, rulesAt } from './rules.mjs'
import { claimVersion } from './frontier.mjs'
import { writeScope } from './claims.mjs'
import { materials } from './kit.mjs'
import { checkSnapshot, githubSource } from './github.mjs'
import { requireFields } from './recovery.mjs'
import { observeDelivery, prPlan, verifyDelivery } from './pr.mjs'
import { reviewInputs } from './review.mjs'
import { publicationTask, specPlan, observeSpec } from './spec.mjs'

function permit(run, args) {
  check(run.held && run.binding === args.binding, 'STALE_BINDING', '请核实当前绑定')
  check(run.state === 'active' && !run.handoff && !run.recovering && !run.stopped && !run.blocked,
    'NOT_READY', '请先核对控制、交接和恢复状态')
}

function save(db, run) {
  run.through++
  if (run.dispatches) run.revision = run.through
  saveRun(db, run)
}

function lookup(project, args) {
  const id = args.run || args.binding?.split('.')[0]
  check(id, 'MISSING_FIELD', '请回到原会话')
  return withStore(project, 'status', db => {
    const run = findRun(db, id)
    check(run.root === project.root, 'WRONG_ROOT', run.root)
    return {run}
  }).run
}

function reconcile(project, args) {
  requireFields(args, 'operation')
  check(args.refresh, 'REFRESH_REQUIRED', '请用 --refresh 回查原操作')
  const {operation: id} = args
  const before = lookup(project, args)
  const prior = before.publications?.find(op => op.id === id)
  if (prior) return {receipt: prior}
  const op = before.publishingNow
  check(op?.id === id, 'OPERATION_UNKNOWN', '请核对原操作')
  const observation = op.delivery ? observeDelivery(op) : observeSpec(op)
  check(observation || (args.stopped && args.evidence), 'UNCERTAIN',
    '保留占用，核实原尝试、远端结果和并发变更', {operation: id})
  return withStore(project, 'receipt', db => {
    const run = findRun(db, before.id)
    const transfer = run.handoff
    const recipient = args.claim && transfer?.state === 'claimed' && transfer.evidence &&
      transfer.claimHash === digest(args.claim)
    check(run.held && (recipient || run.binding === args.binding), 'STALE_BINDING', '请核实接收者或原绑定')
    check(run.publishingNow?.id === id, 'STALE_VIEW', '请核对原操作回执')
    const receipt = {...op, state: observation ? 'applied' : 'manually_resolved', observation, evidence: args.evidence}
    run.publications ??= []
    run.publications.push(receipt)
    delete run.publishingNow
    run.pending = null
    save(db, run)
    return {receipt}
  })
}

// Claim exactly one reviewed mutation. The only retry after a lost receipt is a read.
function apply(project, args, plan, rules) {
  requireFields(args, 'version', 'source', 'binding')
  check(args.refresh && plan.action && plan.version === args.version, 'STALE_PLAN', '请重新预览实际增量')
  const before = lookup(project, args)
  permit(before, args)
  const original = originalTask('publication', project, before, {refresh: before.task.github}, rules)
  if (before.task.github && plan.candidate) {
    // Parent refresh can span many requests. Recheck the selected PR before committing intent.
    check(digest(JSON.stringify(prPlan(project, args))) === plan.version, 'STALE_PLAN', '远端已变化，请重新核实')
  }
  const versions = materials(project, rules)
  const review = plan.candidate && reviewInputs(project, before, 'publication', {}, original, rules)
  const id = digest(JSON.stringify([before.id, args.request || args.version]))
  const op = {id, ...plan.action, repo: plan.repo, version: plan.version, source: args.source,
    owner: before.owner, generation: before.generation, pid: process.pid, state: 'uncertain'}
  withStore(project, 'publication', db => {
    const run = findRun(db, before.id)
    permit(run, args)
    check(!run.pending && run.through === before.through, 'NOT_READY', '请核对在途操作和现场')
    checkSnapshot(db, original.snapshot?.revision)
    verifyOriginal(run, original, versions, rules, project, 'publication')
    if (plan.candidate) {
      op.delivery = verifyDelivery(run, plan, args, review)
      op.head = plan.head
      op.main = plan.main
      op.mergeTree = plan.pull?.tree
    } else check(run.publishing && run.task.file === plan.file, 'INVALID_SCOPE', '请从原规格接手发布')
    check(!run.publications?.some(entry => entry.id === id), 'REQUEST_CONFLICT', '已核实原请求，重新核对授权')
    check(!db.prepare("SELECT 1 FROM runs WHERE held=1 AND json_extract(state, '$.publishingNow.repo')=?").get(op.repo),
      'OPERATION_PENDING', '同仓有待核实的发布')
    run.publishingNow = op
    run.pending = 'publication ' + id
    save(db, run)
  })
  const latest = lookup(project, args)
  permit(latest, args)
  check(latest.publishingNow?.id === id && latest.through === before.through + 1,
    'STALE_VIEW', '核对最新授权并核实原操作')
  if (op.kind === 'push') {
    return {operation: id, native: op.data, summary: '由持权人按项目规约推送 ' + op.head + ' 到 ' + op.repo + ' ' + op.path + '，随后回查 ' + id}
  }
  // The transport exit status alone cannot establish whether the write landed.
  spawnSync('gh', ['api', '--hostname', 'github.com', '--method', op.method, op.path, '--input', '-'],
    {input: JSON.stringify(op.data), encoding: 'utf8', timeout: 30000})
  return reconcile(project, {operation: id, binding: args.binding, refresh: true})
}

export function publication(project, command, args) {
  if (command === 'publication reconcile') return reconcile(project, args)
  const rules = rulesAt(project.root)
  let task
  if (command === 'spec' && args.report) {
    check(!args.binding && !args.yes, 'INVALID_SCOPE', '先预览并接手，发布时使用原绑定')
    task = publicationTask(project, args, rules)
  } else if (command === 'spec' && !args.task && args.binding) {
    const run = lookup(project, args)
    permit(run, args)
    check(run.publishing && run.task.publication && !args.repo && !args.map && !args.parent,
      'INVALID_SCOPE', '使用原发布目标，只需 --refresh')
    task = run.task
  }
  if (task) args = {...args, ...task.publication.target}
  if (args.refresh || args.yes) requireFields(args, 'repo')
  if (args.repo) args.repo = githubSource(rules, '#1', args.repo).mapping
  const plan = command === 'pr' ? prPlan(project, args) : specPlan(project, args, task?.publication)
  if (task) plan.claimVersion = claimVersion(task.version, describeRules(project.root, rules), writeScope(project))
  plan.version = digest(JSON.stringify(plan))
  if (!args.yes) return plan
  return apply(project, args, plan, rules)
}

export function showPublication(plan) {
  if (plan.native) return plan.summary
  if (plan.receipt) return [plan.receipt.kind, plan.receipt.state, plan.receipt.id,
    JSON.stringify(plan.receipt.observation)].join(' · ')
  const draft = plan.tickets && !plan.repo && [plan.parent.body, ...plan.tickets.map(t => t.body), plan.waves].join('\n\n')
  return [plan.repo || '本地草案', plan.summary, draft, plan.body, plan.claimVersion && '接手版本 ' + plan.claimVersion,
    plan.action && '下一项 ' + plan.action.kind + ' ' + plan.action.path,
    plan.action && JSON.stringify(plan.action.data), plan.version].filter(Boolean).join('\n')
}
