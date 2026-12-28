import { check } from './project.mjs'
import { requireFields } from './recovery.mjs'

export function findings(review) {
  return (review.report?.findings || []).map(f => {
    const ruling = review.rulings?.find(d => d.finding === f.id)
    return {...f, ruling, state: ruling?.decision || (f.severity === 'Must fix' ? 'pending' : 'defer')}
  })
}

export function accepted(review) {
  const issues = findings(review)
  check(!issues.some(f => f.state === 'pending'), 'DECISION_REQUIRED', '请先裁决全部 Must fix')
  return issues.filter(f => f.state === 'accept')
}

function earlier(run, review, id) {
  let previous = review.previous
  while (previous) {
    const prior = run.reviews.find(r => r.id === previous)
    const finding = findings(prior).find(f => f.id === id)
    if (finding) return {prior, finding}
    previous = prior.previous
  }
}

export function decide(run, review, args) {
  requireFields(args, 'finding', 'decision', 'source', 'evidence')
  const issue = findings(review).find(f => f.id === args.finding)
  check(issue && !issue.ruling, 'UNKNOWN_FINDING', '请核对问题编号和已有裁决')
  const must = issue.severity === 'Must fix'
  check(args.decision === 'reject' || args.decision === (must ? 'accept' : 'defer'),
    'INVALID_DECISION', '只有 Must fix 可成立，非阻塞项可后置')
  const repeated = args.decision === 'accept' && earlier(run, review, issue.id)
  if (repeated) requireFields(args, 'cause', 'notify')
  review.rulings ??= []
  review.rulings.push({finding: issue.id, decision: args.decision, source: args.source, evidence: args.evidence,
    owner: run.owner, through: run.through + 1, repeated: repeated?.prior?.id,
    cause: args.cause, notify: args.notify})
}

export function verifyClosures(run, review, report) {
  const previous = run.reviews.find(r => r.id === review.previous)
  const required = previous ? accepted(previous) : []
  const resolved = report.resolved ?? []
  check(Array.isArray(resolved), 'INVALID_REPORT', '请列明逐项关闭的依据')
  const remaining = new Set(required.map(f => f.id))
  for (const item of resolved) {
    check(remaining.delete(item?.id) && typeof item.evidence === 'string' && item.evidence.trim(),
      'INVALID_REPORT', '仅对原成立项逐个记录关闭证据')
  }
  for (const finding of report.findings) {
    const old = earlier(run, review, finding.id)
    if (!old) continue
    const stillOpen = remaining.has(finding.id)
    if (stillOpen) {
      check(finding.severity === 'Must fix', 'CLOSURE_REQUIRED', '降级前须核实原关闭条件 ' + finding.id)
      remaining.delete(finding.id)
    } else if (finding.severity === 'Must fix') {
      check(!resolved.some(r => r.id === finding.id) && finding.evidence !== old.finding.evidence,
        'NEW_EVIDENCE_REQUIRED', '重开问题须提交新证据 ' + finding.id)
    }
  }
  check(remaining.size === 0, 'CLOSURE_REQUIRED', '请复核未关闭的问题 ' + [...remaining].join(', '))
}

export function repairScope(review) {
  const fixes = accepted(review)
  check(fixes.length, 'NO_REPAIR', '没有裁决成立的 Must fix')
  return fixes.map(({id, issue, evidence, close, ruling}) => ({id, issue, evidence, close, cause: ruling.cause}))
}
