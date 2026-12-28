import { spawnSync } from 'node:child_process'
import { check, digest } from './project.mjs'
import { findRun, saveRun, withStore } from './store.mjs'
import { originalTask, verifyOriginal } from './runtime.mjs'
import { describeRules, rulesAt } from './rules.mjs'
import { claimVersion } from './frontier.mjs'
import { claims, publicationConflict, writeScope } from './claims.mjs'
import { materials } from './kit.mjs'
import { checkSnapshot, githubSource } from './github.mjs'
import { requireFields } from './recovery.mjs'
import { observeDelivery, prPlan, verifyDelivery } from './pr.mjs'
import { reviewInputs } from './review.mjs'
import { publicationTask, publicationTargets, specPlan, observeSpec } from './spec.mjs'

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

// Persist only identifiers and diagnostics. GitHub may echo private input in either stream.
function transportResult(result) {
  const http = result.status ? Number(result.stderr?.match(/\(HTTP (\d{3})\)/)?.[1]) || undefined : undefined
  const reason = result.error?.code || result.stderr?.match(
    /Validation Failed|Not Found|Forbidden|Bad credentials|rate limit|timed out|connection reset|EOF/i)?.[0]
  const transport = {exit: result.status, http, reason, signal: result.signal}
  if (result.status === 0) {
    try {
      const data = JSON.parse(result.stdout)
      for (const key of ['number', 'id']) {
        if (Number.isSafeInteger(data?.[key]) && data[key] > 0) transport[key] = data[key]
      }
    } catch {
      // An empty or truncated reply still requires observation.
    }
  }
  return transport
}

function readBack(op, batch) {
  if (op.delivery) return observeDelivery(op)
  const delays = [0, 300, 1000, 2500]
  for (const delay of delays) {
    if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
    try {
      const observation = observeSpec(op, batch)
      if (observation) return observation
    } catch (error) {
      if (error.code !== 'REFRESH_FAILED' || delay === delays.at(-1)) {
        error.details = {...error.details, operation: op.id, transport: op.transport}
        throw error
      }
    }
  }
}

function reconcile(project, args, batch) {
  requireFields(args, 'operation')
  check(args.refresh, 'REFRESH_REQUIRED', '请用 --refresh 回查原操作')
  const {operation: id} = args
  const before = lookup(project, args)
  const prior = before.publications?.find(op => op.id === id)
  if (prior) return {receipt: prior}
  const op = before.publishingNow
  check(op?.id === id, 'OPERATION_UNKNOWN', '请核对原操作')
  const rejected = !op.delivery && [400, 401, 403, 404, 405, 410, 422, 429].includes(op.transport?.http)
  const observation = rejected ? undefined : readBack(op, batch)
  const details = {operation: id, transport: op.transport}
  check(observation || rejected || (args.stopped && args.evidence), 'UNCERTAIN',
    '保留占用，核实原尝试、远端结果和并发变更', details)
  const result = withStore(project, 'receipt', db => {
    const run = findRun(db, before.id)
    const transfer = run.handoff
    const recipient = args.claim && transfer?.state === 'claimed' && transfer.evidence &&
      transfer.claimHash === digest(args.claim)
    check(run.held && (recipient || run.binding === args.binding), 'STALE_BINDING', '请核实接收者或原绑定')
    check(run.publishingNow?.id === id, 'STALE_VIEW', '请核对原操作回执')
    const state = rejected ? 'rejected' : observation ? 'applied' : 'manually_resolved'
    const receipt = {...op, state, observation, evidence: args.evidence}
    if (op.kind === 'issue' && observation) {
      run.published ??= []
      run.published.push(op.repo + '#' + observation.number)
    }
    run.publications ??= []
    run.publications.push(receipt)
    delete run.publishingNow
    run.pending = null
    save(db, run)
    return {receipt}
  })
  if (rejected) check(false, 'GITHUB_REJECTED', 'GitHub 拒绝写入 HTTP ' + op.transport.http +
    ' ' + (op.transport.reason || '') + '，修正后重新预览', details)
  return result
}

function reserveSpec(db, run, plan) {
  check(run.publishing && run.task.file === plan.file, 'INVALID_SCOPE', '请从原规格接手发布')
  const targets = new Set(run.published)
  if (!plan.matches.some(issue => issue.key === 'spec')) {
    targets.add('spec:' + plan.repo + '#' + digest(plan.parent.title))
  }
  for (const issue of plan.matches) targets.add(plan.repo + '#' + issue.number)
  const conflict = publicationConflict(claims(db).filter(row => row.id !== run.id), [...targets])
  check(!conflict, 'OCCUPIED', '请核对发布目标 ' + conflict?.target, conflict)
  run.published = [...targets]
  const action = plan.action
  const prior = run.publications?.findLast(item => item.kind === action.kind &&
    item.path === action.path && (action.kind === 'issue' ? item.marker === action.marker :
      JSON.stringify(item.data) === JSON.stringify(action.data)))
  check(prior?.state !== 'applied', 'STALE_PLAN', '已确认的写入缺失，请核对远端变化', {operation: prior?.id})
  return prior
}

// Claim exactly one reviewed mutation. The only retry after a lost receipt is a read.
function apply(project, args, plan, rules, batch) {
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
  const request = batch && args.request ? [args.request, plan.version] : args.request || args.version
  const id = digest(JSON.stringify([before.id, request]))
  const op = {id, ...plan.action, repo: plan.repo, version: plan.version, source: args.source,
    owner: before.owner, generation: before.generation, pid: process.pid, state: 'uncertain'}
  withStore(project, 'publication', db => {
    const run = findRun(db, before.id)
    permit(run, args)
    check(!run.pending && run.through === before.through, 'NOT_READY', '请核对在途操作和现场')
    checkSnapshot(db, original.snapshot?.guard)
    verifyOriginal(run, original, versions, rules, project, 'publication')
    if (plan.candidate) {
      op.delivery = verifyDelivery(run, plan, args, review)
      op.head = plan.head
      op.main = plan.main
      op.mergeTree = plan.pull?.tree
      const pending = db.prepare(`SELECT 1 FROM runs WHERE held=1 AND json_extract(state, '$.publishingNow.repo')=?
        AND (json_extract(state, '$.publishingNow.delivery.branch')=?
          OR json_extract(state, '$.publishingNow.delivery.parent')=?
          OR (?='merge' AND json_extract(state, '$.publishingNow.kind')='merge'
            AND json_extract(state, '$.publishingNow.delivery.target')=?))`)
        .get(op.repo, plan.branch, plan.parent, op.kind, plan.target)
      check(!pending, 'OPERATION_PENDING', '同一交付目标有待核实的操作')
    } else {
      const prior = reserveSpec(db, run, plan)
      check(!prior || args.request, 'REQUEST_CONFLICT', '请核实原操作，获重试授权后使用新的 --request',
        {operation: prior?.id})
    }
    check(!run.publications?.some(entry => entry.id === id), 'REQUEST_CONFLICT', '已核实原请求，重新核对授权')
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
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', '--method', op.method, op.path, '--input', '-'],
    {input: JSON.stringify(op.data), encoding: 'utf8', timeout: 30000})
  withStore(project, 'receipt', db => {
    const current = findRun(db, before.id)
    if (current.publishingNow?.id !== id) return {}
    current.publishingNow.transport = transportResult(result)
    save(db, current)
    return {}
  })
  return reconcile(project, {operation: id, binding: args.binding, refresh: true}, batch)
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
  function preview(batch) {
    const plan = command === 'pr' ? prPlan(project, args) : specPlan(project, args, task?.publication, batch)
    if (task) plan.claimVersion = claimVersion(task.version, describeRules(project.root, rules),
      writeScope(project, undefined, undefined, publicationTargets(task)))
    plan.version = digest(JSON.stringify(plan))
    return plan
  }
  if (!args.all) {
    const plan = preview()
    return args.yes ? apply(project, args, plan, rules) : plan
  }
  check(args.yes && args.refresh, 'INVALID_SCOPE', '连续发布需 --refresh --yes 和已核实的预览版本')
  requireFields(args, 'version', 'source', 'binding')
  const run = lookup(project, args)
  permit(run, args)
  check(run.publishing && !run.pending, 'NOT_READY', '请核实原规格及在途发布', {operation: run.publishingNow?.id})
  const batch = {issues: new Map(), matched: new Map(), checked: new Set()}
  const receipts = []
  let plan = preview(batch)
  check(plan.version === args.version, 'STALE_PLAN', '请重新预览实际增量')
  while (plan.action) {
    const result = apply(project, {...args, version: plan.version}, plan, rulesAt(project.root), batch)
    const {id, kind, observation} = result.receipt
    check(result.receipt.state === 'applied', 'STALE_PLAN', '请核对原操作回执', {operation: id})
    receipts.push({id, kind, observation})
    permit(lookup(project, args), args)
    if (kind === 'plan') break
    plan = preview(batch)
  }
  const final = receipts.length ? preview() : plan
  check(!final.action, 'STALE_PLAN', '最终对账仍有差异，请重新预览', {receipts})
  return {...final, receipts}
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
