import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { check, digest, readTask } from './project.mjs'
import { findRun, withStore } from './store.mjs'
import { claims, occupancy, writeScope } from './claims.mjs'
import { githubSource, githubTasks } from './github.mjs'
import { describeRules, roleFor, rulesAt } from './rules.mjs'

function issue(task) {
  const id = basename(task.file).match(/^(\d+)(?:-|\.md$)/)[1]
  const title = task.title?.replace(/^\d+\s*[:：]\s*/, '')
  const checked = task.criteria.length > 0 && task.criteria.every(line => /^\s*[-*+]\s+\[[xX]\]/.test(line))
  return { task, id, title, accepted: Boolean(checked && task.approval), checked, dependencies: [], errors: [] }
}

function number(text) {
  return text.replace(/^#?0*(?=\d)/, '')
}

function connect(issues) {
  const ids = new Map()
  const titles = new Map()
  function index(map, key, item) {
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(item)
  }
  for (const item of issues) {
    index(ids, number(item.id), item)
    if (item.title) index(titles, item.title, item)
    if (item.task.title !== item.title) index(titles, item.task.title, item)
  }
  for (const item of issues) {
    const duplicates = ids.get(number(item.id))
    if (duplicates.length > 1) {
      item.errors.push({code: 'DUPLICATE_ID', files: duplicates.map(i => i.task.file)})
    }
    const header = item.task.title?.match(/^(\d+)\s*[:：]/)
    if (header && number(header[1]) !== number(item.id)) item.errors.push({code: 'ID_MISMATCH'})
    const raw = item.task.blockedBy
    if (!raw || /^None(?: \(can start immediately\))?$/i.test(raw)) continue
    const parts = raw.split(/[,，、]/).map(part => part.trim())
    const numericList = parts.every(value => /^#?\d+$/.test(value))
    const references = !numericList && titles.has(raw) ? [raw] : parts
    for (const ref of new Set(references)) {
      const numeric = /^#?\d+$/.test(ref)
      const matches = (numeric ? ids.get(number(ref)) : titles.get(ref)) || []
      if (matches.length === 1) {
        item.dependencies.push(matches[0])
      } else {
        const code = matches.length === 0 ? 'MISSING_REFERENCE' : numeric ? 'DUPLICATE_ID' : 'AMBIGUOUS_TITLE'
        item.errors.push({code, ref, files: matches.map(i => i.task.file)})
      }
    }
  }
}

// Keep one witness path per defect, even if several branches reach the same prerequisite.
function inspect(item, spec, allowed) {
  const visited = new Set()
  const path = []
  const reasons = []
  function visit(current) {
    if (path.includes(current.id)) {
      reasons.push({code: 'CYCLE', chain: [...path, current.id]})
      return
    }
    if (visited.has(current)) return
    visited.add(current)
    path.push(current.id)
    for (const error of current.errors) {
      const chain = error.ref === undefined ? [...path] : [...path, error.ref]
      reasons.push({...error, chain})
    }
    for (const dependency of current.dependencies) {
      if (!dependency.accepted && (current === item || current.accepted)) {
        reasons.push({code: 'WAITING', chain: [...path, dependency.id]})
      }
      visit(dependency)
    }
    path.pop()
  }
  visit(item)
  const sources = Array.from(visited, node => [node.task.file, node.task.version])
  const version = digest(JSON.stringify([spec.version, sources, reasons, allowed]))
  if (allowed && !allowed.includes(item.id.includes('#') ? item.id : number(item.id))) reasons.push({code: 'OUT_OF_SCOPE'})
  const verify = [...visited].filter(node => node !== item && node.accepted && node.task.github).map(node => node.id)
  const {file, title, status, pending} = item.task
  if (!item.accepted) {
    if (status !== 'ready-for-agent') reasons.push({code: 'STATUS', status})
    if (pending.length) reasons.push({code: 'INCOMPLETE', fields: pending})
    if (item.checked || item.task.approval) reasons.push({code: 'VERIFY_ACCEPTANCE'})
  }
  return {
    file, id: item.id, title, status, version, accepted: item.accepted,
    dependencies: item.dependencies.map(d => d.id), reasons, ...(verify.length && {verify})
  }
}

export function loadTasks(project, file, only, options = {}) {
  const rules = options.rules || rulesAt(project.root)
  const source = githubSource(rules, file, options.repo)
  if (source) {
    const graph = githubTasks(project, source, only, options.refresh, inspect)
    if (options.wave) {
      const {task, snapshot} = graph
      check(graph.spec === task.file && only, 'INVALID_SCOPE', '请用父票和 --only 指定本波授权子票')
      const wave = snapshot.wave
      check(wave?.rows.some(row => row.id === options.wave) && (options.continuing || wave.reviewFrom === options.wave),
        'VERIFY_WAVE', '请核对原计划、最早复核点与授权波次', {wave})
      task.wave = options.wave
      task.version = digest(JSON.stringify([task.sourceVersion, task.wave, only]))
    }
    return graph
  }
  check(!options.wave, 'INVALID_SCOPE', '--wave 仅用于 GitHub 父票')
  check(!options.refresh, 'INVALID_REFERENCE', '--refresh 仅用于 GitHub Issue')
  function local(path, bytes) {
    const task = readTask(project, path, bytes)
    if (rules.labels && task.status) {
      task.rawStatus = task.status
      task.status = roleFor(task.status, rules.labels)
      if (!task.status) task.pending.push('status')
    }
    return task
  }
  const task = local(file, options.expectedBytes)
  const parent = dirname(task.file)
  const fromSpec = basename(task.file) === 'spec.md'
  const single = () => {
    check(!only, 'INVALID_SCOPE', '--only 仅用于本地任务图')
    return {task}
  }
  if (!fromSpec && (basename(parent) !== 'issues' || !/^\d+(?:-.*)?\.md$/.test(basename(task.file)))) {
    return single()
  }
  const feature = fromSpec ? parent : dirname(parent)
  const specPath = join(feature, 'spec.md')
  const directory = join(project.root, feature, 'issues')
  if (!existsSync(directory) || !existsSync(join(project.root, specPath))) return single()
  const spec = fromSpec ? task : readTask(project, specPath)
  const files = readdirSync(directory).filter(name => /^\d+(?:-.*)?\.md$/.test(name)).sort()
  const sources = files.map(name => {
    const path = join(feature, 'issues', name)
    const source = path === task.file ? task : local(path)
    check(source.file === path, 'INVALID_ISSUE_PATH', path)
    return source
  })
  return localGraph(task, spec, sources, only)
}

export function localGraph(task, spec, sources, only) {
  const fromSpec = task.file === spec.file
  const issues = sources.map(issue)
  connect(issues)
  const selected = fromSpec ? issues : issues.filter(i => i.task.file === task.file)
  check(fromSpec || selected.length === 1, 'INVALID_TICKET', task.file)
  const allowed = only?.split(',').map(id => number(id.trim())).sort()
  if (allowed) {
    const known = new Set(issues.map(i => number(i.id)))
    check(allowed.every(id => known.has(id)), 'INVALID_SCOPE', '请核对 --only 指定的票号')
  }
  const tickets = selected.map(item => inspect(item, spec, allowed))
  const current = fromSpec ? spec : {...task, only, sourceVersion: task.version, version: tickets[0].version}
  return {task: current, spec: spec.file, tickets}
}

// Bind the preview to the write scope without changing the source version used by checkpoints.
export function claimVersion(version, rules, write) {
  if (write) version = digest(JSON.stringify([version, write]))
  if (!rules.documents.length && !rules.pending.length) return version
  return digest(JSON.stringify([version, rules.documents.map(d => [d.path, d.hash]), rules.pending]))
}

function inspectClaims(project, rules, graph) {
  if (!graph && !existsSync(join(project.storage, 'runtime.db'))) return []
  let state
  try {
    state = withStore(project, 'status', db => {
      const held = claims(db)
      const active = held.find(row => row.root === project.root)
      return {held, active: active && !active.dispatch && findRun(db, active.id)}
    })
  } catch (error) {
    if (graph) throw error
    rules.pending.push({code: error.code, message: error.message})
    return []
  }
  const {held = [], active} = state
  if (active) {
    for (const doc of rules.documents) {
      const previous = active.materials[join(project.root, doc.path)]
      if (previous !== doc.hash) rules.pending.push({code: 'RULE_CHANGED', path: doc.path, previous})
    }
    for (const doc of active.rules || []) {
      if (!rules.documents.some(current => current.path === doc.path)) {
        rules.pending.push({code: 'MISSING_RULE', path: doc.path, previous: doc.hash})
      }
    }
  }
  return held
}

export function context(project, file, only, options = {}) {
  const raw = rulesAt(project.root)
  const rules = describeRules(project.root, raw)
  if (!file) {
    check(!only && !options.repo && !options.refresh && !options.write && !options.coordinate && !options.wave, 'MISSING_TASK', '请指定 --task')
    inspectClaims(project, rules, false)
    return {root: project.root, rules}
  }
  const write = writeScope(project, options.write, options.coordinate)
  const result = loadTasks(project, file, only, {...options, rules: raw})
  const held = inspectClaims(project, rules, Boolean(result.tickets))
  result.task.version = claimVersion(result.task.version, rules, write)
  if (result.tickets) {
    result.frontier = []
    for (const ticket of result.tickets) {
      ticket.version = claimVersion(ticket.version, rules, write)
      if (ticket.accepted || ticket.reasons.length) continue
      const busy = occupancy(project, ticket.file, held, result.snapshot, write)
      if (busy) ticket.reasons.push(busy)
      else result.frontier.push(ticket.file)
    }
  } else {
    result.busy = occupancy(project, result.task.file, held, false, write)
  }
  return {root: project.root, rules, write, ...result}
}
