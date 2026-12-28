import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { check, digest, parseTask, readTask } from './project.mjs'
import { loadTasks, localGraph } from './frontier.mjs'
import { get, githubSource } from './github.mjs'
import { columns, progress } from './wave.mjs'

const scenarios = text => [...new Set(text.match(/\bP\d+\b/g) || [])]
const publicText = text => text.split(/^##\s+Comments\s*$/mi)[0].trim()

// The accepted publication travels with the Run. It needs no worktree files.
export function publicationTask(project, args, rules) {
  check(!args.task && !args.dispatch && !args.wave, 'INVALID_SCOPE', '请单独传入 --report')
  const repo = githubSource(rules, '#1', args.repo).mapping
  let input
  try {
    input = JSON.parse(args.report)
  } catch {
    check(false, 'INVALID_SPEC', '请提供含 spec、issues 与可选 waves 的 JSON')
  }
  check(typeof input?.spec === 'string' && Array.isArray(input.issues) && input.issues.length &&
    (input.waves === undefined || typeof input.waves === 'string'), 'INVALID_SPEC', '请核对 spec、issues 和 waves')
  const body = publicText(input.spec)
  const task = parseTask(project, 'spec.md', body)
  check(task.title, 'INVALID_SPEC', '规格缺少标题')
  const sources = input.issues.map(text => {
    const id = typeof text === 'string' && text.trim().match(/^#\s+(\d+)\s*[:：]\s*\S/)?.[1]
    check(id, 'INVALID_TICKET', '每张票用 # 01: 标题 开始')
    const body = publicText(text)
    return {...parseTask(project, 'issues/' + id + '.md', body), body}
  })
  const {tickets} = localGraph(task, task, sources)
  const file = 'spec:' + repo + '#' + (args.parent || digest(task.title))
  const plan = compile(file, task.title, body, tickets, path => sources.find(s => s.file === path),
    publicText(input.waves || ''))
  const target = {repo, parent: args.parent, map: args.map}
  const keys = new Set(['spec', ...plan.tickets.map(ticket => ticket.key)])
  for (const key of mappings(target).keys()) check(keys.has(key), 'INVALID_REFERENCE', key)
  const publication = {target, plan}
  return {file, ref: JSON.stringify([project.project, file]), title: task.title, criteria: task.criteria,
    version: digest(JSON.stringify(publication)), publication}
}

export function publicationTargets(task) {
  const {target} = task.publication
  return [task.file, ...Array.from(mappings(target).values(), number => target.repo + '#' + number)]
}

function draft(project, file) {
  check(file && !file.includes('#'), 'INVALID_SPEC', '请指定本地 spec.md')
  const {task, spec, tickets} = loadTasks(project, file)
  check(spec && task.file === spec && task.title && tickets?.length, 'INVALID_SPEC', '请指定含编号票的 spec.md')
  function read(path) {
    const source = readTask(project, path)
    const text = readFileSync(join(project.root, source.file), 'utf8')
    check(digest(text) === source.version, 'TASK_CHANGED', path)
    return {...source, body: publicText(text)}
  }
  const parent = read(spec)
  check(parent.version === task.version, 'TASK_CHANGED', file)
  const path = join(dirname(spec), 'wave-plan.md')
  const waves = existsSync(join(project.root, path)) ? read(path).body : ''
  const result = compile(spec, task.title, parent.body, tickets, read, waves)
  const graph = loadTasks(project, file)
  check(graph.task.version === task.version && JSON.stringify(graph.tickets) === JSON.stringify(tickets),
    'TASK_CHANGED', file)
  return result
}

function compile(file, title, body, tickets, read, waves) {
  const ordered = []
  const seen = new Set()
  function add(ticket) {
    if (seen.has(ticket.id)) return
    check(!ticket.reasons.some(r => !['WAITING', 'STATUS', 'VERIFY_ACCEPTANCE'].includes(r.code)),
      'INVALID_GRAPH', ticket.file, {reasons: ticket.reasons})
    for (const id of ticket.dependencies) add(tickets.find(t => t.id === id))
    const local = read(ticket.file)
    check(!local.pending.length, 'INVALID_TICKET', ticket.file)
    const key = 'T' + ticket.id
    const subject = ticket.title.replace(/^\d+\s*[:：]\s*/, '')
    const header = subject.match(/^(T\d+)\b/)
    check(!header || header[1] === key, 'ID_MISMATCH', ticket.file)
    const title = key + ' ' + subject.replace(/^T\d+\b\s*[:：-]?\s*/, '')
    const covers = scenarios(local.criteria.join('\n'))
    ordered.push({key, title, body: local.body, labels: [local.status], covers,
      dependencies: ticket.dependencies.map(id => 'T' + id)})
    seen.add(ticket.id)
  }
  tickets.forEach(add)
  const required = scenarios(body)
  const covered = ordered.flatMap(item => item.covers)
  const missing = required.filter(id => !covered.includes(id))
  const unknown = covered.filter(id => !required.includes(id))
  check(!missing.length && !unknown.length, 'SCENARIO_GAP', '核实场景覆盖 ' + [...missing, ...unknown].join(', '))
  return {file, parent: {key: 'spec', title, body, labels: ['type:spec']}, tickets: ordered, waves}
}

function allIssues(path, since) {
  // Bound the timeout and output buffer per page, including pages containing PRs.
  const issues = []
  const seen = new Set()
  const query = '?state=all&per_page=100&sort=created&direction=asc' + (since ? '&since=' + encodeURIComponent(since) : '')
  for (let page = 1; ; page++) {
    const rows = get(path + query + '&page=' + page)
    check(Array.isArray(rows) && rows.length <= 100, 'INCOMPLETE_RESPONSE', path)
    for (const row of rows) {
      check(Number.isSafeInteger(row?.number) && row.number > 0 && !seen.has(row.number) &&
        Number.isSafeInteger(row.id) && ['open', 'closed'].includes(row.state) && row.title,
      'INCOMPLETE_RESPONSE', path)
      seen.add(row.number)
      if (!row.pull_request) issues.push(row)
    }
    if (rows.length < 100) return issues
  }
}

function batchIssues(path, batch) {
  const changes = allIssues(path, batch.since)
  if (!batch.since) {
    const updated = changes.map(issue => Date.parse(issue.updated_at)).filter(Number.isFinite)
    const latest = updated.reduce((max, date) => Math.max(max, date), 0)
    batch.since = new Date((latest || Date.now()) - 60000).toISOString()
  }
  for (const issue of changes) {
    const prior = batch.issues.get(issue.number)
    if (prior && batch.matched.has(issue.number)) {
      check(prior.id === issue.id && prior.state === issue.state && prior.title === issue.title &&
        prior.body === issue.body, 'STALE_PLAN', '票据已变化，请重新预览 #' + issue.number)
    }
    if (prior?.updated_at && issue.updated_at < prior.updated_at) continue
    if (!prior || issue.updated_at !== prior.updated_at) batch.checked.delete(issue.number)
    batch.issues.set(issue.number, issue)
  }
  return [...batch.issues.values()]
}

function mappings(args) {
  const map = new Map()
  if (args.parent) {
    check(/^[1-9]\d*$/.test(args.parent), 'INVALID_REFERENCE', args.parent)
    map.set('spec', Number(args.parent))
  }
  for (const pair of args.map?.split(',') || []) {
    const match = pair.match(/^(T\d+)=([1-9]\d*)$/)
    check(match && !map.has(match[1]), 'INVALID_REFERENCE', pair)
    map.set(match[1], Number(match[2]))
  }
  return map
}

function identify(issues, local, args) {
  const map = mappings(args)
  const found = new Map()
  const docs = [local.parent, ...local.tickets]
  for (const doc of docs) {
    const number = map.get(doc.key)
    const marker = '<!-- jsk:' + digest(local.file).slice(0, 16) + ':' + doc.key + ' -->'
    const candidates = issues.filter(i => i.body?.includes(marker) || i.number === number ||
      (i.title === doc.title && (doc === local.parent ? !number : !/<!-- jsk:[a-f0-9]+:T\d+ -->/.test(i.body))))
    check(candidates.length <= 1 && (!number || candidates[0]?.number === number),
      'VERIFY_MATCH', '请核对重复或缺失票 ' + doc.key)
    const issue = candidates[0]
    if (issue) {
      check(![...found.values()].includes(issue), 'VERIFY_MATCH', '重复引用 #' + issue.number)
      check(number || issue.body?.includes(marker), 'VERIFY_MATCH',
        '同名旧票请核实后用 --parent 或 --map 指明 #' + issue.number)
      found.set(doc.key, issue)
    }
    doc.marker = marker
  }
  // A mapped sibling may mention any number of other tickets in its body.
  const assigned = new Set(found.values())
  const remaining = issues.filter(issue => !assigned.has(issue))
  const parent = found.get('spec')
  for (const doc of local.tickets) {
    if (found.has(doc.key)) continue
    const possible = remaining.filter(i => (i.title.startsWith(doc.key + ' ') && !i.body?.includes('<!-- jsk:')) ||
      i.title === doc.title.slice(doc.key.length + 1) ||
      (parent && i.body?.match(/#\d+\b/g)?.includes('#' + parent.number) && i.body.match(/\bT\d+\b/g)?.includes(doc.key)))
    check(!possible.length, 'VERIFY_MATCH', '请核对未挂接或同编号旧票 ' + possible.map(i => '#' + i.number))
  }
  check([...map.keys()].every(key => found.has(key)), 'INVALID_REFERENCE', '请核对映射')
  return found
}

function planBody(local, found, repo, prior) {
  const name = repo.split('/')[1]
  const marker = '<!-- ' + name + '-wave-plan -->'
  const initial = '## Wave 施工与交付计划\n\n### 进度与证据\n\n| ' + columns.join(' | ') +
    ' |\n| --- | --- | --- | --- | --- | --- |\n| 1 | 待开始 | - | - | - | - |'
  const replace = text => text.replace(/\bT\d+\b/g, key => {
    check(found.has(key), 'INVALID_REFERENCE', key)
    return key + ' #' + found.get(key).number
  })
  const desired = replace(local.waves || initial)
  const pending = []
  const rows = progress(desired, name, pending)
  const previous = prior && progress(prior.body, name, pending)
  if (prior) {
    check(!prior.body.match(/<!-- [\w.-]+-wave-plan -->/g) || prior.body.startsWith(marker), 'VERIFY_PLAN', '计划标记与项目不符')
    check((prior.body.match(/<!-- [\w.-]+-wave-plan -->/g) || []).length <= 1, 'VERIFY_PLAN', '重复标记')
  }
  check(!pending.length, 'VERIFY_PLAN', pending.join('，'))
  let body = prior?.body || (desired.startsWith(marker) ? desired : marker + '\n' + desired)
  if (prior) {
    const extra = rows.filter(row => !previous.some(old => old.id === row.id))
    check(!extra.length || local.waves, 'VERIFY_PLAN', '请保留原波次或补齐本地计划')
    if (extra.length) {
      const lines = body.split('\n')
      lines.splice(previous.at(-1).line, 0, ...extra.map(row => desired.split('\n')[row.line - 1]))
      body = lines.join('\n')
    }
  }
  const links = local.tickets.map(ticket => replace(ticket.key) + ' · ' + ticket.title.slice(ticket.key.length + 1))
  const missing = links.filter(link => !body.includes(link.split(' · ')[0]))
  if (missing.length) body += '\n\n' + missing.map(link => '- ' + link).join('\n')
  return body
}

function refreshIssue(batch, path, issue) {
  const current = get(path)
  check(current.id === issue.id && current.title === issue.title && current.body === issue.body &&
    current.state === issue.state, 'STALE_PLAN', path)
  batch.issues.set(issue.number, current)
  return current
}

export function specPlan(project, args, publication, batch) {
  const local = publication?.plan || draft(project, args.task)
  const {repo} = args
  const plan = {repo, ...local, summary: [local.parent.title, ...local.tickets.map(t =>
    t.title + ' ← ' + (t.dependencies.join(', ') || '无'))].join('\n')}
  if (!args.refresh) return plan
  const path = '/repos/' + repo + '/issues'
  const issues = batch ? batchIssues(path, batch) : allIssues(path)
  const found = identify(issues, local, args)
  if (batch) {
    for (const [key, issue] of found) {
      check(!batch.initialized || batch.matched.get(issue.number) === key,
        'STALE_PLAN', '出现新的匹配票，请重新预览 #' + issue.number)
      batch.matched.set(issue.number, key)
    }
    check(found.size === batch.matched.size, 'STALE_PLAN', '原票已变化，请重新预览')
    batch.initialized = true
  }
  let parent = found.get('spec')
  plan.matches = [...found].map(([key, issue]) => ({key, number: issue.number, title: issue.title, state: issue.state,
    url: issue.html_url, revision: digest(JSON.stringify([issue.title, issue.body, issue.updated_at]))}))
  const actions = []
  const parentPath = parent && path + '/' + parent.number
  const children = parent ? batch?.children ?? get(parentPath + '/sub_issues', true) : []
  const comments = parent ? get(parentPath + '/comments', true) : []
  if (batch && parent?.sub_issues_summary?.total != null && parent.sub_issues_summary.total !== children.length) {
    parent = refreshIssue(batch, parentPath, parent)
  }
  check((parent?.comments == null || parent.comments === comments.length) &&
    (parent?.sub_issues_summary?.total == null || parent.sub_issues_summary.total === children.length),
  'INCOMPLETE_RESPONSE', path)
  const plans = comments.filter(c => /<!-- [\w.-]+-wave-plan -->|^#{1,3} Wave 施工与交付计划|^### 进度与证据/m.test(c.body))
  check(plans.length <= 1, 'VERIFY_PLAN', '请核对重复的计划评论')
  const prior = plans[0]
  if (batch) {
    const fingerprint = digest(JSON.stringify([prior?.id, prior?.body, local]))
    check(!batch.fingerprint || batch.fingerprint === fingerprint, 'STALE_PLAN', '规格或计划评论已变化，请重新预览')
    batch.fingerprint = fingerprint
  }
  for (const doc of [local.parent, ...local.tickets]) {
    let issue = found.get(doc.key)
    if (!issue) {
      if (doc !== local.parent && (!parent || !doc.dependencies.every(key => found.has(key)))) continue
      let body = doc.body
      if (doc !== local.parent) {
        const refs = doc.dependencies.map(key => '#' + found.get(key).number)
        body = 'Parent: #' + parent.number + '\n\n' + body.replace(/^(?:\*\*)?Blocked by(?:\*\*)?:(?:\*\*)?.*$/mi,
          '**Blocked by:** ' + (refs.join(', ') || 'None'))
      }
      actions.push({kind: 'issue', method: 'POST', path, key: doc.key, marker: doc.marker,
        data: {title: doc.title, labels: doc.labels, body: doc.marker + '\n' + body}})
      continue
    }
    if (doc === local.parent || batch?.checked.has(issue.number)) continue
    const start = actions.length
    const child = path + '/' + issue.number
    const owner = get(child + '/parent', false, true)
    const linked = children.some(item => item.id === issue.id)
    check(parent && (owner ? owner.id === parent.id && linked : !linked && !issue.parent_issue_url),
      'VERIFY_PARENT', child)
    if (!linked) actions.push({kind: 'child', method: 'POST', path: parentPath + '/sub_issues',
      data: {sub_issue_id: issue.id}})
    const blocked = child + '/dependencies/blocked_by'
    const edges = get(blocked, true)
    const expected = doc.dependencies.map(key => found.get(key)?.id)
    if (batch && issue.issue_dependencies_summary?.blocked_by != null &&
        issue.issue_dependencies_summary.blocked_by !== edges.length) {
      issue = refreshIssue(batch, child, issue)
    }
    check(edges.every(item => expected.includes(item.id)) &&
      (issue.issue_dependencies_summary?.blocked_by == null || issue.issue_dependencies_summary.blocked_by === edges.length),
    'VERIFY_DEPENDENCY', child)
    for (const id of expected) {
      if (id && !edges.some(item => item.id === id)) {
        actions.push({kind: 'dependency', method: 'POST', path: blocked, data: {issue_id: id}})
      }
    }
    if (actions.length === start && expected.every(Boolean)) batch?.checked.add(issue.number)
  }
  if (found.size === local.tickets.length + 1) {
    const body = planBody(local, found, repo, prior)
    plan.comment = prior?.id
    if (body !== prior?.body) {
      check(!prior || Number.isSafeInteger(prior.id), 'VERIFY_PLAN', '核实计划评论编号')
      actions.push({kind: 'plan', method: prior ? 'PATCH' : 'POST', comment: prior?.id,
        path: prior ? path + '/comments/' + prior.id : parentPath + '/comments',
        before: prior && digest(prior.body), data: {body}})
    }
  }
  plan.action = actions[0]
  plan.summary += '\n' + plan.matches.map(m => m.key + ' → #' + m.number + ' ' + m.state).join('\n')
  plan.summary += actions.length ? '\n待补 ' + actions.map(a => a.kind + ' ' + (a.key || a.path)).join(', ') : '\n票号、关系和计划索引已对齐，原文与验收范围由 Agent 复核'
  return plan
}

export function observeSpec(op, batch) {
  if (op.kind === 'issue') {
    const number = op.transport?.number
    const issues = number ? [get(op.path + '/' + number, false, true)] : allIssues(op.path)
    const matches = issues.filter(i => i?.body?.includes(op.marker))
    if (matches.length !== 1) return
    const [issue] = matches
    if ((!number || (issue.number === number && (!op.transport.id || issue.id === op.transport.id))) &&
        issue.title === op.data.title && issue.body === op.data.body &&
        op.data.labels.every(label => issue.labels?.some(item => (item.name || item) === label))) {
      if (batch) {
        batch.issues.set(issue.number, issue)
        batch.matched.set(issue.number, op.key)
      }
      return {number: issue.number, url: issue.html_url}
    }
  } else if (op.kind === 'plan') {
    const id = op.comment || op.transport?.id
    const comments = id ? [get('/repos/' + op.repo + '/issues/comments/' + id, false, true)] : get(op.path, true)
    const matches = comments.filter(c => c?.body === op.data.body && (!id || c.id === id))
    if (matches.length === 1) return {comment: matches[0].id, url: matches[0].html_url}
  } else {
    const id = op.data.sub_issue_id || op.data.issue_id
    const rows = get(op.path, true)
    const matches = rows.filter(i => i.id === id)
    if (matches.length === 1) {
      if (batch && op.kind === 'child') batch.children = rows
      return {number: matches[0].number}
    }
  }
}
