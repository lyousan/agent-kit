import { capture } from './candidate.mjs'
import { checkRelease } from './dispatch.mjs'
import { get } from './github.mjs'
import { check } from './project.mjs'
import { requireFields } from './recovery.mjs'
import { latestReview, requireApproval } from './review.mjs'

const sha = value => /^[0-9a-f]{40}$/.test(value)
const positive = value => Number.isSafeInteger(value) && value > 0
const branch = name => typeof name === 'string' && /^[\w][\w./-]*$/.test(name) &&
  !name.includes('..') && !name.includes('//') && !name.endsWith('/')
const text = value => typeof value === 'string' && value.trim()
const close = /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s*:?\s*(?:[\w.-]+\/[\w.-]+)?#(\d+)/gi

function input(raw) {
  let doc
  try {
    doc = JSON.parse(raw)
  } catch {
    check(false, 'INVALID_REPORT', '用 --report - 从 stdin 传入交付 JSON')
  }
  check(doc && positive(doc.parent) && Array.isArray(doc.children) && doc.children.length &&
    doc.children.every(positive) && !doc.children.includes(doc.parent) &&
    new Set(doc.children).size === doc.children.length && /^[\w.-]+$/.test(doc.wave || '') &&
    branch(doc.branch) && branch(doc.target) && doc.branch !== doc.target &&
    [doc.title, doc.summary, doc.scope, doc.danger, doc.evidence, doc.unverified, doc.base].every(text),
  'INVALID_REPORT', '请核对波次、票号、分支、基线和证据')
  return doc
}

function closingNumbers(body) {
  return Array.from(body.matchAll(close), match => Number(match[1]))
}

function draft(doc, snapshot, marker, previous) {
  const links = doc.children.map(id => 'Closes #' + id)
  const evidence = [
    'HEAD ' + snapshot.head + ' · tree ' + snapshot.tree,
    doc.branch + ' → ' + doc.target + ' · ' + doc.base + ' ' + snapshot.main,
    snapshot.status ? 'dirty' : 'clean', doc.evidence, '未验 ' + doc.unverified
  ].join('\n\n')
  const history = previous?.match(/^## Evidence\n([\s\S]*?)\n## Merge Danger \/ Rollback$/m)?.[1].trim()
  const entries = !history || history.endsWith(evidence) ? history || evidence : history + '\n\n---\n\n' + evidence
  const body = [links.join('\n'), marker, '父票 #' + doc.parent + ' · Wave ' + doc.wave,
    '## Summary', doc.summary, '## Scope', doc.scope, '## Evidence', entries,
    '## Merge Danger / Rollback', doc.danger].join('\n\n')
  check(closingNumbers(body).length === links.length && !/\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s*:?\s*https?:/i.test(body),
    'INVALID_SCOPE', '请移除正文中额外的关票指令')
  return body
}

function pulls(repo) {
  const list = get('/repos/' + repo + '/pulls?state=all', true)
  check(list.every(p => positive(p.number) && p.head?.ref && p.base?.ref) &&
    new Set(list.map(p => p.number)).size === list.length, 'INCOMPLETE_RESPONSE', '请核对 PR 列表')
  return list
}

function locate(repo, doc, marker) {
  const candidates = pulls(repo).filter(p => p.body?.includes(marker) ||
    (p.head.ref === doc.branch && p.head.repo?.full_name?.toLowerCase() === repo) ||
    closingNumbers(p.body || '').some(id => doc.children.includes(id)))
  check(candidates.length <= 1, 'VERIFY_PR', '多个 PR 可能属于这一波，请核对历史记录')
  return candidates[0]?.number
}

function remoteHead(path, name) {
  const ref = get(path + '/git/ref/heads/' + name, false, true)
  if (!ref) return null
  check(ref.ref === 'refs/heads/' + name && sha(ref.object?.sha), 'VERIFY_BRANCH', name)
  return ref.object.sha
}

function inspect(repo, number) {
  const path = '/repos/' + repo
  const p = get(path + '/pulls/' + number)
  check(p.number === number && p.base?.repo?.full_name?.toLowerCase() === repo &&
    ['open', 'closed'].includes(p.state) && typeof p.merged === 'boolean' &&
    branch(p.base.ref) && sha(p.base.sha) && p.head?.ref && sha(p.head.sha),
  'VERIFY_PR', '请核对 PR 仓库、分支和提交')
  const view = {number, url: p.html_url, title: p.title, state: p.merged ? 'merged' : p.state,
    branch: p.head.ref, source: p.head.repo?.full_name?.toLowerCase(), head: p.head.sha,
    target: p.base.ref, base: p.base.sha, body: p.body || '', draft: p.draft, merge: p.merge_commit_sha}
  if (!sha(view.merge)) return view
  const commit = get(path + '/git/commits/' + view.merge)
  check(commit.sha === view.merge && sha(commit.tree?.sha), 'VERIFY_TREE', '请核对合并提交')
  if (p.merged) {
    const compare = get(path + '/compare/' + view.merge + '...' + encodeURIComponent(view.target) + '?per_page=1')
    view.inMain = p.state === 'closed' && compare.base_commit?.sha === view.merge &&
      ['ahead', 'identical'].includes(compare.status)
    view.tree = commit.tree.sha
  } else if (commit.parents?.length === 2 && commit.parents[0].sha === view.base && commit.parents[1].sha === view.head) {
    view.tree = commit.tree.sha
  }
  return view
}

function checks(path, pull, ci) {
  check(Array.isArray(ci) && ci.length && ci.every(c => positive(c.id) && text(c.name) &&
    [pull.head, pull.merge].includes(c.sha)), 'VERIFY_CI', '请核实适用 CI 和实际提交')
  const latest = new Map()
  for (const ref of new Set(ci.map(c => c.sha))) {
    const runs = get(path + '/commits/' + ref + '/check-runs?filter=latest', true, false, 'check_runs')
    for (const run of runs) latest.set(run.id, run)
  }
  return ci.map(({id, name, sha}) => {
    const run = latest.get(id)
    check(run?.name === name && run.head_sha === sha && run.status === 'completed' && run.conclusion === 'success',
      'VERIFY_CI', '核对当前检查 ' + name + ' #' + id)
    return {id, name, sha, url: run.html_url}
  })
}

function closed(path, children) {
  return children.filter(id => {
    const issue = get(path + '/issues/' + id)
    return issue.number === id && !issue.pull_request && issue.state === 'closed' && issue.state_reason === 'completed'
  })
}

export function prPlan(project, args) {
  const {repo} = args
  if (args.pull) {
    check(args.refresh && /^[1-9]\d*$/.test(args.pull) && !args.report && !args.yes, 'INVALID_SCOPE', '直接查看请用 --pull N --refresh')
    const pull = inspect(repo, Number(args.pull))
    return {repo, pull, summary: '#' + pull.number + ' ' + pull.state + ' ' + pull.head, body: pull.body}
  }
  requireFields(args, 'report')
  const doc = input(args.report)
  const marker = '<!-- jsk-wave:' + doc.parent + ':' + doc.wave + ' -->'
  const {parent, wave, children, branch, target, title} = doc
  const path = '/repos/' + repo
  const number = args.refresh && locate(repo, doc, marker)
  const pull = number && inspect(repo, number)
  if (pull) {
    check(pull.source === repo && pull.branch === branch && pull.target === target && pull.state !== 'closed' &&
      (!pull.body.includes('<!-- jsk-wave:') || pull.body.includes(marker)),
    'VERIFY_PR', '请核对原 PR、仓库、波次和分支')
    // The branch may already be gone or main may now contain HEAD.
    if (pull.state === 'merged') {
      const done = closed(path, children)
      const delivered = Boolean(pull.inMain && pull.head === doc.head && pull.tree && pull.tree === doc.mergeTree &&
        done.length === children.length && pull.body.includes(marker) &&
        JSON.stringify(closingNumbers(pull.body)) === JSON.stringify(children))
      const summary = '#' + number + (delivered ? ' · 已核对主线和子票' : ' · 待核实主线、合并树或子票')
      return {repo, pull, closed: done, delivered, summary, body: pull.body}
    }
  }
  const snapshot = capture(project, doc.base)
  const {head, main, tree, status} = snapshot
  const plan = {repo, parent, wave: String(wave), children, head, main, tree, candidate: snapshot.version,
    body: draft(doc, snapshot, marker), title, branch, target, summary: title + ' · ' + head}
  if (!args.refresh) return plan
  if (pull) {
    plan.pull = pull
    plan.summary += ' · #' + number + ' ' + pull.state
  }
  const childrenOnParent = get(path + '/issues/' + parent + '/sub_issues', true)
  check(children.every(id => childrenOnParent.some(i => i.number === id && !i.pull_request &&
    i.repository_url?.toLowerCase() === 'https://api.github.com/repos/' + repo)), 'VERIFY_PARENT', '核对本波子票与父票')
  check(!status && doc.head === head && doc.main === main && remoteHead(path, target) === main,
    'STALE_CANDIDATE', '请重验工作树、主线和证据')
  plan.remote = remoteHead(path, branch)
  if (plan.remote !== head) {
    check(!pull || pull.head === plan.remote, 'STALE_CANDIDATE', '原 PR 和远端分支的提交不一致')
    plan.action = {kind: 'push', path: branch, data: {head, previous: plan.remote}}
    return plan
  }
  if (!pull) {
    plan.action = {kind: 'pr', method: 'POST', path: path + '/pulls', marker,
      data: {title, head: branch, base: target, body: plan.body}}
    return plan
  }
  check(pull.head === head && pull.base === main, 'STALE_CANDIDATE', '等待 PR 对齐当前提交和主线')
  const url = path + '/pulls/' + number
  plan.body = draft(doc, snapshot, marker, pull.body)
  if (pull.body !== plan.body || pull.title !== title) {
    check(doc.previousBody === pull.body, 'VERIFY_BODY', '请核对原文、历史证据及人工修改后提供 previousBody', {previousBody: pull.body})
    plan.action = {kind: 'pr', number, method: 'PATCH', path: url, marker, data: {title, body: plan.body}}
  } else if (doc.ci) {
    check(pull.draft === false && pull.tree && pull.tree === doc.mergeTree && doc.acceptance?.trim(),
      'VERIFY_TREE', '请核实实际双父合并树、联验及所有适用检查')
    plan.checks = checks(path, pull, doc.ci)
    plan.action = {kind: 'merge', number, method: 'PUT', path: url + '/merge',
      acceptance: doc.acceptance, checks: plan.checks, data: {sha: head, merge_method: 'merge'}}
  } else plan.summary += ' · 止于 PR，按项目核实 CI 与合并授权'
  return plan
}

export function verifyDelivery(run, plan, args, observed) {
  const {kind} = plan.action
  const stages = ['push', 'pr', 'merge']
  check(args.authorize === kind && stages.indexOf(run.delivery) >= stages.indexOf(kind),
    'DELIVERY_LIMIT', '请核对本次操作授权和接手时的交付上限')
  if (run.task.github) {
    const allowed = run.task.only?.split(',').map(ref => Number(ref.trim().split('#').at(-1))) || []
    check(run.task.file === plan.repo + '#' + plan.parent && run.task.wave === plan.wave &&
      plan.children.length === allowed.length && plan.children.every(id => allowed.includes(id)),
    'INVALID_SCOPE', '请核对已授权的父票、子票及 Wave')
  }
  const prior = run.publications?.find(op => op.delivery)
  const delivery = {repo: plan.repo, parent: plan.parent, wave: plan.wave, children: plan.children,
    branch: plan.branch, target: plan.target}
  check(!prior || JSON.stringify(prior.delivery) === JSON.stringify(delivery),
    'INVALID_SCOPE', '沿用原波次与分支')
  checkRelease(run)
  const review = latestReview(run)
  check(review && observed?.snapshot.version === plan.candidate, 'REVIEW_REQUIRED', '请独审当前整合候选')
  requireApproval(run, {candidate: review.candidate}, observed)
  return delivery
}

export function observeDelivery(op) {
  const {repo, delivery, head, data} = op
  const path = '/repos/' + repo
  if (op.kind === 'push') {
    if (remoteHead(path, delivery.branch) === head) return {head}
    return
  }
  const number = op.number || locate(repo, delivery, op.marker)
  if (!number) return
  const pull = inspect(repo, number)
  if (pull.source !== repo || pull.head !== head || pull.branch !== delivery.branch || pull.target !== delivery.target) return
  if (op.kind === 'pr' && pull.state === 'open' && pull.title === data.title && pull.body === data.body) {
    return {number, head, url: pull.url}
  }
  if (op.kind === 'merge' && pull.state === 'merged' && pull.inMain && pull.tree === op.mergeTree &&
      JSON.stringify(closingNumbers(pull.body)) === JSON.stringify(delivery.children)) {
    const done = closed(path, delivery.children)
    if (done.length === delivery.children.length) return {number, head, merge: pull.merge, tree: pull.tree, closed: done}
  }
}
