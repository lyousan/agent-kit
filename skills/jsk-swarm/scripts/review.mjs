import { randomUUID } from 'node:crypto'
import { check, digest, projectAt } from './project.mjs'
import { verifyScope } from './claims.mjs'
import { materials, roleGuide, showGuide } from './kit.mjs'
import { projectRoles, rulesAt } from './rules.mjs'
import { requireFields } from './recovery.mjs'
import { relatedTicket } from './coordination.mjs'
import { accepted, decide, repairScope, verifyClosures } from './findings.mjs'
import { capture } from './candidate.mjs'

function target(run, dispatch) {
  if (!dispatch) return run
  const item = run.dispatches?.find(d => d.id === dispatch)
  check(item?.state === 'reported', 'VERIFY_RESULT', '请先交回本轮派工候选')
  return item
}

function independent(run, reviewer, writers) {
  const members = [run, ...run.dispatches || []]
  const identities = members.flatMap(m => [m.owner, ...m.transfers?.map(t => t.owner) || []])
  check(!run.handoffs?.some(h => h.receiver === digest(reviewer)) && !identities.includes(reviewer) && !writers.includes(reviewer) &&
    !members.some(m => m.session?.keys.includes(digest(reviewer)) || m.pastSessions?.includes(digest(reviewer)) ||
      m.host?.sessionId === reviewer || m.transfers?.some(t => t.host?.sessionId === reviewer)),
    'SELF_REVIEW', '参与实施、修复、冲突改写或协调者须另请独立审查者')
}

export function latestReview(run, dispatch) {
  let key = dispatch
  for (;;) {
    const review = run.reviews?.findLast(r => r.dispatch === key)
    if (review || !key) return review
    key = run.dispatches.find(d => d.id === key)?.previous
    if (!key) return
  }
}

export function readable(run, id) {
  check(run.held && run.state === 'active' && !run.stopped && !run.recovering && !run.handoff && !run.pending,
    'NOT_READY', '请先核对控制、恢复和未决操作')
  const review = run.reviews?.find(r => r.id === id)
  check(review && latestReview(run, review.dispatch) === review, 'STALE_REVIEW', '请核对当前审查轮次')
  target(run, review.dispatch)
  return review
}

// Capture filesystem inputs before the write transaction. Recheck the Run position on commit.
export function reviewInputs(project, run, command, args, original, rules) {
  if (command.startsWith('review ')) {
    check(run.held && run.state === 'active' && !run.stopped && !run.recovering && !run.handoff && !run.pending,
      'NOT_READY', '请先核对控制、恢复或未决操作')
  }
  const prepare = command === 'review prepare'
  const prior = run.reviews?.find(r => r.id === args.review)
  if (!prepare && command.startsWith('review ')) {
    check(prior, 'UNKNOWN_REVIEW', '请核对审查轮次')
  }
  const dispatch = prior?.dispatch || args.dispatch
  const latest = latestReview(run, dispatch)
  if (!prepare && !latest) return
  check(!prior || latest.id === prior.id, 'STALE_REVIEW', '请核对最新审查轮次')
  const item = target(run, dispatch)
  if (command === 'review decide') return {through: run.through}
  if (item.ticket) relatedTicket(project, run, {dispatch}, rules, original)
  const tree = projectAt(item.root)
  check(tree.root === item.root && tree.project === project.project, 'WRONG_PROJECT', item.root)
  verifyScope(tree, item)
  const base = prepare ? args.base : latest.snapshot.base
  const files = prepare ? args.file : latest.files
  const reference = latest?.report ? latest : run.reviews?.find(r => r.id === latest?.previous)
  const snapshot = capture(tree, base, files, prepare ? (reference || latest)?.snapshot : undefined)
  const treeRules = dispatch ? rulesAt(tree.root) : rules
  const source = digest(JSON.stringify([run.task.version, item.ticket?.version, run.contextRev, materials(tree, treeRules)]))
  return {snapshot, source, through: run.through, documents: command === 'review show' ? treeRules.documents : undefined}
}

function current(run, review, observed) {
  check(observed?.through === run.through, 'STALE_VIEW', '请重读当前审查和控制状态')
  check(review && observed.snapshot.version === review.snapshot.version && observed.source === review.source,
    'STALE_REVIEW', '候选、基线、验收或项目规约已变化，保留原结论并重新准备审查')
}

export function reviewPackage(run, review, observed) {
  current(run, review, observed)
  check(run.held && run.state === 'active' && !run.recovering && !run.handoff && !run.pending && !run.stopped,
    'NOT_READY', '请先核对暂停、恢复和在途操作')
  const item = target(run, review.dispatch)
  const task = item.ticket || run.task
  const previous = run.reviews.find(r => r.id === review.previous)
  const standards = observed.documents.filter(doc => !projectRoles.includes(doc.type) || doc.type === 'reviewer')
  return {mode: review.mode, reason: review.reason,
    previous: previous && {candidate: previous.candidate, version: previous.snapshot.version,
      report: previous.report, rulings: previous.rulings, required: accepted(previous).map(f => f.id)},
    review: review.id, reviewer: review.reviewer, candidate: review.candidate, root: item.root,
    task: task.file, goal: task.goal, criteria: task.criteria, stop: run.stop, scope: review.scope,
    roleGuide: roleGuide('Reviewer', standards), standards: standards.map(doc => doc.path),
    evidence: review.evidence, unverified: review.unverified,
    snapshot: review.snapshot, verdict: review.report?.verdict}
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function reportFor(review, input) {
  let report
  try {
    report = JSON.parse(input)
  } catch {
    check(false, 'INVALID_REPORT', '请提供审查者的 JSON 报告')
  }
  check(report?.review === review.id && report.reviewer === review.reviewer, 'WRONG_REVIEWER', '请核对原审查包及独立会话')
  const {axes, findings, verdict, gaps} = report
  check(['spec', 'standards', 'ponytail'].every(key => text(axes?.[key])) && Array.isArray(findings) &&
    Array.isArray(gaps) && gaps.every(text), 'INVALID_REPORT', '请列出三轴覆盖、问题和证据缺口')
  const ids = new Set()
  for (const finding of findings) {
    check(text(finding?.id) && /^[A-Za-z0-9_-]+$/.test(finding.id) && !ids.has(finding.id) &&
      ['Must fix', 'Should fix', 'Optional'].includes(finding.severity) &&
      text(finding.issue) && text(finding.evidence) && (finding.severity !== 'Must fix' || text(finding.close)),
      'INVALID_REPORT', '请核对稳定编号、级别、故障依据和最小关闭条件')
    ids.add(finding.id)
  }
  const expected = findings.some(f => f.severity === 'Must fix') ? 'REQUEST_CHANGES'
    : gaps.length ? 'INCOMPLETE' : findings.length ? 'APPROVE_WITH_NOTES' : 'APPROVE'
  check(verdict === expected, 'INVALID_REPORT', '结论与阻塞或证据不符，预期 ' + expected)
  return {review: report.review, reviewer: report.reviewer, verdict, gaps,
    axes: {spec: axes.spec, standards: axes.standards, ponytail: axes.ponytail},
    findings: findings.map(({id, severity, issue, evidence, close}) => ({id, severity, issue, evidence, close})),
    resolved: report.resolved}
}

export function reviewAction(run, command, args, observed) {
  check(run.held && args.binding === run.binding, 'STALE_BINDING', '请核对主持审查的有效绑定')
  check(run.state === 'active' && !run.stopped && !run.blocked && !run.recovering && !run.pending,
    'NOT_READY', '请核对控制、阻塞和在途操作')
  const reviews = run.reviews ??= []
  if (command === 'review prepare') {
    requireFields(args, 'candidate', 'reviewer', 'scope', 'evidence', 'unverified')
    const item = target(run, args.dispatch)
    check(!args.dispatch || item.candidate === args.candidate, 'VERIFY_RESULT', '核对原候选')
    check(run.through === observed.through, 'STALE_VIEW', '请重读当前审查')
    const writers = [...new Set([...reviews.flatMap(r => r.writers), ...args.writer || []])]
    independent(run, args.reviewer, writers)
    check(!reviews.some(r => r.reviewer === args.reviewer), 'REUSED_REVIEWER', '每轮使用全新会话')
    const latest = latestReview(run, args.dispatch)
    const previous = latest?.report ? latest : reviews.find(r => r.id === latest?.previous)
    if (previous) accepted(previous)
    const mode = args.mode || 'full'
    check(mode === 'full' || (mode === 'incremental' && previous), 'INVALID_MODE', '增量复审需要上轮报告')
    if (previous && mode === 'full') requireFields(args, 'reason')
    const review = {id: randomUUID(), mode, reason: args.reason, previous: previous?.id, dispatch: args.dispatch, candidate: args.candidate, reviewer: args.reviewer,
      scope: args.scope, evidence: args.evidence, unverified: args.unverified, writers, files: args.file, ...observed}
    reviews.push(review)
    return review.id
  }
  const review = reviews.find(r => r.id === args.review)
  if (command === 'review decide') {
    check(observed.through === run.through, 'STALE_VIEW', '请核实原审查报告')
    decide(run, review, args)
    return review.id
  }
  current(run, review, observed)
  requireFields(args, 'source', 'report')
  independent(run, review.reviewer, review.writers)
  check(!review.report, 'ALREADY_REVIEWED', '本轮已收到报告')
  review.report = reportFor(review, args.report)
  verifyClosures(run, review, review.report)
  if (review.report.resolved) review.report.resolved = review.report.resolved.map(({id, evidence}) => ({id, evidence}))
  review.recorded = {owner: run.owner, source: args.source, through: run.through + 1}
  return review.id
}

export function requireApproval(run, args, observed) {
  const review = latestReview(run, args.dispatch)
  if (!review) return
  check(review.dispatch === args.dispatch, 'REVIEW_REQUIRED', '返修轮次须独立复审')
  independent(run, review.reviewer, review.writers)
  current(run, review, observed)
  const passed = review.report && !review.report.gaps.length && accepted(review).length === 0
  check(review.candidate === args.candidate && passed,
    'REVIEW_REQUIRED', '请核对候选、独审与未决阻塞')
}

export function reviewedRepair(run, args, observed) {
  const review = latestReview(run, args.dispatch)
  if (!review) {
    check(!args.worker, 'NO_REPAIR', '指定修复者需要独审裁决')
    return
  }
  check(review.dispatch === args.dispatch && review.report, 'REVIEW_REQUIRED', '请核对本轮独审')
  current(run, review, observed)
  const item = target(run, args.dispatch)
  const worker = args.worker || item.owner
  check(!run.reviews.some(r => r.reviewer === worker) && worker !== run.owner, 'WRONG_RECIPIENT', '请核对独审与修复角色')
  return {review: review.id, fixes: repairScope(review)}
}

export function showPackage(pack) {
  const snapshot = pack.snapshot
  return ['独审 ' + pack.review + ' · ' + pack.reviewer + ' · ' + (pack.verdict || '待审'),
    pack.mode === 'incremental' ? '增量复审 · 待核实 ' + (pack.previous.required.join('、') || '无') : '全审',
    pack.task + ' · ' + pack.scope + ' · 停止点 ' + pack.stop, pack.root,
    showGuide(pack.roleGuide),
    '候选 ' + pack.candidate + ' · ' + snapshot.version,
    snapshot.head && '基线 ' + snapshot.start + ' · HEAD ' + snapshot.head + ' · tree ' + snapshot.tree,
    '审查文件 ' + snapshot.files.map(item => item.name).join('、'),
    snapshot.delta && '上审差异 ' + (snapshot.delta.join('、') || '无'),
    snapshot.intersection && '主线交集 ' + (snapshot.intersection.join('、') || '无'),
    '证据 ' + pack.evidence, '未验 ' + pack.unverified].filter(Boolean).join('\n')
}
