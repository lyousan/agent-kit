import { spawnSync } from 'node:child_process'
import { prose, repository, roleFor, roles } from './rules.mjs'
import { check, digest } from './project.mjs'
import { withStore } from './store.mjs'
import { readWave, waveContext } from './wave.mjs'

const reference = /^(?:([a-z0-9-]+\/[a-z0-9_.-]+))?#([1-9]\d*)$/i
const states = new Set(roles)

export function githubSource(rules, file, repo) {
  const match = file?.match(reference)
  if (!match) {
    check(!repo, 'INVALID_REFERENCE', '请用 #编号 或 owner/repo#编号')
    return
  }
  const trackers = rules.documents.filter(d => d.type === 'tracker')
  const path = trackers.map(d => d.path).join(', ')
  const candidates = rules.repositories
  const explicit = match[1]?.toLowerCase()
  const automatic = rules.tracker === 'github' && trackers.length === 1 && candidates.length === 1
  const selected = repo?.toLowerCase() || explicit || (automatic && candidates[0])
  check(selected && repository.test(selected) && (!explicit || explicit === selected) &&
    (!candidates.length || candidates.includes(selected)), 'VERIFY_REPOSITORY',
    '请核对 ' + path + ' 并用 --repo owner/repo 指定仓库 ' + candidates.join(', '), {candidates})
  return {file: selected + '#' + match[2], tracker: path || undefined, mapping: selected, labels: rules.labels}
}

function endpoint(file) {
  const [repo, number] = file.split('#')
  check(repository.test(repo) && /^[1-9]\d*$/.test(number), 'INVALID_REFERENCE', file)
  return '/repos/' + repo + '/issues/' + number
}

export function get(path, list = false, optional = false, field) {
  const args = ['api', '--hostname', 'github.com', '--method', 'GET', path + (list ? (path.includes('?') ? '&' : '?') + 'per_page=100' : '')]
  if (list) args.push('--paginate', '--slurp')
  const read = () => spawnSync('gh', args, {encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024})
  let result = read()
  if (result.status === 1 && /(?:\bEOF|connection reset by peer|\(HTTP 50[234]\))\s*$/i.test(result.stderr)) {
    result = read()
  }
  if (result.status !== 0) {
    if (optional && /\(HTTP (404|410|501)\)/.test(result.stderr || '')) return null
    check(false, 'REFRESH_FAILED', '读取失败，保留原快照 ' + path + ' ' + (result.error?.code || result.status))
  }
  let value
  try {
    value = JSON.parse(result.stdout)
  } catch {
    check(false, 'INCOMPLETE_RESPONSE', path)
  }
  if (!list) return value
  if (field && Array.isArray(value)) value = value.map(page => page?.[field])
  check(Array.isArray(value) && value.length && value.every(Array.isArray), 'INCOMPLETE_RESPONSE', path)
  return value.flat()
}

function identity(issue) {
  const repo = issue?.repository_url?.match(/^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/i)?.[1]
  check(repo && repository.test(repo) && Number.isSafeInteger(issue.number) && issue.number > 0,
    'INCOMPLETE_RESPONSE', '请核实 Issue 仓库与编号')
  return repo.toLowerCase() + '#' + issue.number
}

// Matt uses both inline fields and sections with one reference per bullet.
function fallback(lines, label, repo, pending) {
  const matches = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].replaceAll('**', '').trim()
    if (label.test(line)) matches.push(line.replace(label, '').trim())
    if (!/^#{1,6}\s+/.test(line) || !label.test(line.replace(/^#+\s+/, '') + ':')) continue
    const items = []
    while (index + 1 < lines.length && !/^#{1,6}\s+/.test(lines[index + 1])) {
      items.push(lines[++index].trim().replace(/^[-*+]\s+/, ''))
    }
    matches.push(items.join(' ').trim())
  }
  if (!matches.length) return undefined
  const value = matches[0]
  if (matches.length === 1 && /^None(?: \(can start immediately\))?$/i.test(value)) return []
  const refs = value.split(/[,，、\s]+/).map(ref =>
    ref.replace(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/, '$1#$2'))
  if (matches.length !== 1 || !refs.every(ref => reference.test(ref))) {
    pending.push('引用待核实 ' + matches.join(' / '))
    return []
  }
  return refs.map(ref => ref.startsWith('#') ? repo + ref : ref.toLowerCase())
}

function readComments(path, issue, repo, pending) {
  const rows = issue.comments === 0 ? [] : get(path + '/comments', true)
  check((issue.comments == null || issue.comments === rows.length) &&
    new Set(rows.map(row => row.id)).size === rows.length, 'INCOMPLETE_RESPONSE', path + '/comments')
  const project = repo.split('/')[1]
  const kinds = new Set()
  return rows.map(({id, html_url, body, user}) => {
    check(Number.isSafeInteger(id) && typeof body === 'string', 'INCOMPLETE_RESPONSE', path + '/comments')
    const kind = ['implement', 'wave-plan'].find(name => body.startsWith('<!-- ' + project + '-' + name + ' -->'))
    if (kind && kinds.has(kind)) pending.push('重复评论 ' + kind)
    if (kind) kinds.add(kind)
    const revision = id + '-' + digest(body.replaceAll('\r\n', '\n')).slice(0, 16)
    return {id, url: html_url, author: user?.login, kind, revision, body}
  })
}

function readPull(repo, number) {
  const path = '/repos/' + repo
  const pull = get(path + '/pulls/' + number, false, true)
  if (!pull) return {number}
  const sha = /^[a-f0-9]{40}$/
  check(String(pull.number) === number && pull.base?.repo?.full_name?.toLowerCase() === repo &&
    pull.base.ref && sha.test(pull.head?.sha) && ['open', 'closed'].includes(pull.state) &&
    typeof pull.merged === 'boolean', 'INCOMPLETE_RESPONSE', path + '/pulls/' + number)
  const result = {number, state: pull.merged ? 'merged' : pull.state, base: pull.base.ref, head: pull.head.sha}
  if (pull.merged) {
    check(pull.state === 'closed' && sha.test(pull.merge_commit_sha), 'INCOMPLETE_RESPONSE', path + '/pulls/' + number)
    result.merge = pull.merge_commit_sha
    if (result.base === 'main') {
      const comparison = get(path + '/compare/' + result.merge + '...main?per_page=1', false, true)
      if (comparison) {
        check(comparison.base_commit?.sha === result.merge &&
          ['identical', 'ahead', 'behind', 'diverged'].includes(comparison.status), 'INCOMPLETE_RESPONSE', path + '/compare')
        result.inMain = ['identical', 'ahead'].includes(comparison.status)
      }
    }
  }
  return result
}

function readIssue(file) {
  const path = endpoint(file)
  const raw = get(path)
  check(identity(raw) === file && !raw.pull_request, 'INVALID_ISSUE', file)
  const repo = file.split('#')[0]
  const pending = []
  const body = raw.body || ''
  const lines = prose(body).lines.map(match => match[0])
  const labels = (raw.labels || []).map(label => typeof label === 'string' ? label : label.name).sort()
  if (!raw.title?.trim()) pending.push('title')
  if (!body.trim()) pending.push('body')
  if (!Array.isArray(raw.labels) || labels.some(label => !label)) pending.push('labels')
  if (!['open', 'closed'].includes(raw.state)) pending.push('state')
  const comments = readComments(path, raw, repo, pending)
  const relations = {}
  function relation(name, suffix, label, count) {
    const native = count === 0 ? [] : get(path + suffix, true, true)
    if (native) {
      const ids = native.map(identity)
      check((count == null || count === ids.length) && new Set(ids).size === ids.length,
        'INCOMPLETE_RESPONSE', path + suffix)
      relations[name] = 'native'
      return ids
    }
    const refs = fallback(lines, label, repo, pending)
    relations[name] = refs ? 'body' : 'unknown'
    if ((count != null && count !== refs?.length) || (!refs && (name === 'blockedBy' || labels.includes('type:spec')))) {
      pending.push(name)
    }
    return refs || []
  }
  const blockedBy = relation('blockedBy', '/dependencies/blocked_by', /^(?:Blocked by|依赖|受阻于)[:：]/i,
    raw.issue_dependencies_summary?.blocked_by)
  const children = relation('children', '/sub_issues', /^(?:Sub[- ]issues|Children|子票|子任务)[:：]/i,
    raw.sub_issues_summary?.total)
  const parentIssue = get(path + '/parent', false, true)
  const parents = parentIssue ? [identity(parentIssue)] : fallback(lines, /^(?:Parent(?: issue)?|父票)[:：]/i, repo, pending)
  if (parents?.length > 1 || (raw.parent_issue_url && !parents?.length)) pending.push('parent')
  relations.parent = parentIssue ? 'native' : parents ? 'body' : 'unknown'
  // A link in the issue body does not authorize reading another repository.
  function local(ids) {
    return ids.filter(id => {
      if (id.startsWith(repo + '#')) return true
      pending.push('跨仓引用 ' + id)
      return false
    })
  }
  const parent = local(parents || [])[0]
  const isSpec = labels.includes('type:spec') || children.length > 0
  if (isSpec && !children.length) pending.push('children')
  const criteria = lines.filter(line => /^\s*[-*+]\s+\[[ xX]\]\s+/.test(line))
  if (!isSpec && raw.state === 'open' && !criteria.length) pending.push('criteria')
  const data = {file, title: raw.title, url: raw.html_url, updated: raw.updated_at, state: raw.state,
    reason: raw.state_reason, labels, body, criteria, comments,
    isSpec, parent, children: local(children), blockedBy: local(blockedBy), relations, pending}
  const wave = readWave(data)
  if (wave?.pullIds.length) data.pulls = Object.fromEntries(wave.pullIds.map(id => [id, readPull(repo, id)]))
  return {...data, version: digest(JSON.stringify(data))}
}

function collect(file) {
  const records = new Map()
  function read(id) {
    if (!records.has(id)) records.set(id, readIssue(id))
    return records.get(id)
  }
  const root = read(file)
  if (!root.isSpec && root.parent) read(root.parent)
  const queue = new Set([file, ...(root.isSpec ? root.children : []), ...records.keys()])
  for (const id of queue) {
    const entry = read(id)
    for (const dep of entry.blockedBy) queue.add(dep)
  }
  return records
}

function revision(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='github'").get()) return 0
  return db.prepare('SELECT coalesce(max(revision),0) AS n FROM github').get().n
}

function directives(issue) {
  const lines = [issue.body, ...issue.comments.map(c => c.body)].join('\n').split(/\r?\n/)
  return {
    instructions: lines.filter(line => /(?:指令|约束|裁决|instructions?)[:：]/i.test(line)),
    stops: lines.filter(line => /(?:停止点|下一步|stop)[:：]/i.test(line))
  }
}

function refresh(project, file) {
  const {before = 0} = withStore(project, 'status', db => ({before: revision(db)}))
  const records = collect(file)
  const at = new Date().toISOString()
  return withStore(project, 'refresh', db => {
    db.exec('CREATE TABLE IF NOT EXISTS github(file TEXT PRIMARY KEY, revision INTEGER, at TEXT, data TEXT)')
    const files = [...records.keys()]
    checkSnapshot(db, {revision: before, files})
    const next = revision(db) + 1
    const previous = db.prepare('SELECT data FROM github WHERE file=?')
    const save = db.prepare('INSERT OR REPLACE INTO github VALUES (?, ?, ?, ?)')
    const changes = []
    for (const [id, entry] of records) {
      const row = previous.get(id)
      if (row) {
        const old = JSON.parse(row.data)
        if (old.version !== entry.version) {
          changes.push({file: id, before: old.version, after: entry.version,
            previous: {...directives(old), pulls: old.pulls}, current: {...directives(entry), pulls: entry.pulls}})
        }
      }
      save.run(id, next, at, JSON.stringify(entry))
    }
    return {changes, revision: next, files}
  })
}

export function checkSnapshot(db, expected) {
  if (!expected) return
  // A newer refresh of an unrelated graph cannot invalidate this read.
  const changed = typeof expected === 'number' ? revision(db) !== expected :
    db.prepare('SELECT 1 FROM github WHERE file IN (SELECT value FROM json_each(?)) AND revision > ? LIMIT 1')
      .get(JSON.stringify(expected.files), expected.revision)
  check(!changed, 'STALE_REFRESH', '快照已更新，请重新核对')
}

export function githubTasks(project, source, only, renew, inspect) {
  const update = renew ? refresh(project, source.file) : null
  const result = withStore(project, 'status', db => {
    const current = revision(db)
    if (!current) return {}
    checkSnapshot(db, update)
    const select = db.prepare('SELECT at, data FROM github WHERE file=?')
    const records = new Map()
    let at
    function read(id) {
      if (!records.has(id)) {
        const row = select.get(id)
        check(row, 'REFRESH_REQUIRED', '缺少快照，请显式 --refresh ' + id)
        if (!at || row.at < at) at = row.at
        // Project label vocabulary may change while the remote snapshot stays cached.
        const record = JSON.parse(row.data)
        const statuses = record.labels.map(label => roleFor(label, source.labels)).filter(role => states.has(role))
        record.status = statuses[0]
        record.pending = record.pending.filter(item => item !== 'status' && !item.startsWith('标签冲突 '))
        if (statuses.length > 1) record.pending.unshift('标签冲突 ' + statuses.join(', '))
        if (!record.isSpec && record.state === 'open' && !statuses.length) {
          const criteria = record.pending.indexOf('criteria')
          record.pending.splice(criteria < 0 ? record.pending.length : criteria, 0, 'status')
        }
        records.set(id, record)
      }
      return records.get(id)
    }
    const root = read(source.file)
    const spec = root.isSpec ? root : root.parent && read(root.parent)
    const selected = root.isSpec ? root.children : [root.file]
    const repo = root.file.split('#')[0]
    const allowed = only?.split(',').map(value => {
      const id = value.trim().replace(/^#?(?=\d+$)/, repo + '#').toLowerCase()
      check((spec?.children || selected).includes(id), 'INVALID_SCOPE', '请核对 --only ' + id)
      return id
    }).sort()
    const nodes = new Map()
    function node(id) {
      if (nodes.has(id)) return nodes.get(id)
      const record = read(id)
      const accepted = record.state === 'closed' && (!record.reason || record.reason === 'completed') &&
        !record.labels.includes(source.labels?.wontfix || 'wontfix')
      const errors = []
      if (record.pending.length) errors.push({code: 'INCOMPLETE', fields: record.pending})
      if (!accepted && record.state === 'closed') errors.push({code: 'VERIFY_ACCEPTANCE'})
      const item = {id, task: {...record, github: true, pending: []}, accepted, errors, dependencies: []}
      nodes.set(id, item)
      item.dependencies = record.blockedBy.map(node)
      return item
    }
    const base = {version: digest(JSON.stringify([source.mapping, spec?.version]))}
    const tickets = selected.map(id => {
      const original = node(id)
      const item = {...original, dependencies: [...original.dependencies]}
      for (const dep of spec?.blockedBy || []) {
        if (!item.dependencies.includes(node(dep))) item.dependencies.push(node(dep))
      }
      const ticket = inspect(item, base, allowed)
      if (item.task.isSpec) ticket.reasons.push({code: 'SELECT_TICKET'})
      if (spec && (spec.pending.length || spec.state !== 'open' || !spec.children.includes(id) ||
        item.task.parent !== spec.file || (spec.status && spec.status !== 'ready-for-agent'))) {
        ticket.reasons.push({code: 'VERIFY_PARENT', fields: [spec.file, ...spec.pending]})
      }
      return ticket
    })
    const guard = {revision: current, files: [...records.keys()]}
    const snapshot = {at, revision: current, guard, refreshed: Boolean(update), changes: update?.changes || [],
      tracker: source.tracker, issues: [...records.values()], wave: waveContext(spec || root, only, tickets, records)}
    const task = {
      file: root.file, ref: JSON.stringify([project.project, 'github', root.file]),
      github: true, only, at, sourceVersion: root.version, version: root.isSpec ? root.version : tickets[0].version,
      title: root.title, goal: root.title, status: root.status, blockedBy: root.blockedBy,
      criteria: root.criteria, pending: root.pending, parent: root.parent,
      directives: {issue: directives(root), parent: root.parent && spec && directives(spec)}
    }
    return {task, spec: spec?.file, tickets, snapshot}
  })
  check(result.task, 'REFRESH_REQUIRED', '缺少快照，请显式 --refresh ' + source.file)
  return result
}
