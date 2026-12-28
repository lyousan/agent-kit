import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { basename, join, normalize } from 'node:path'
import { check, digest } from './project.mjs'

export const repository = /^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i
export const roles = ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix']
const names = {
  tracker: /^(?:Issue tracker|任务约定|任务来源|任务管理)$/i,
  domain: /^(?:Domain docs?|领域文档|领域约定)$/i,
  triage: /^(?:Triage labels?|分流规则|分诊标签)$/i
}
const defaults = {tracker: 'issue-tracker.md', domain: 'domain.md', triage: 'triage-labels.md'}
export const projectRoles = ['coordinator', 'implementer', 'reviewer', 'fixer']

export function readDocument(root, path) {
  check(!path.startsWith('/') && !path.includes('\\') && !path.split('/').includes('..') &&
    !path.split('/').includes('.git'), 'UNSAFE_TARGET', path)
  let file = root
  for (const part of path.split('/')) {
    file = join(file, part)
    const stat = lstatSync(file, {throwIfNoEntry: false})
    if (!stat) return
    check(file === join(root, path) ? stat.isFile() : stat.isDirectory(), 'UNSAFE_TARGET', path)
  }
  const bytes = readFileSync(file)
  const text = bytes.toString()
  check(Buffer.from(text).equals(bytes) && !text.includes('\0'), 'INVALID_MARKDOWN', path)
  return text
}

// Ignore examples when discovering navigation, repository names and label tables.
export function prose(text) {
  let fence
  const lines = []
  for (const match of text.matchAll(/^.*$/gm)) {
    if (match.index && text[match.index - 1] === '\r' && text[match.index] === '\n') continue
    const marker = match[0].match(/^ {0,3}(\x60{3,}|~{3,})/)?.[1]
    if (fence) {
      if (marker?.startsWith(fence)) fence = undefined
    } else if (marker) fence = marker
    else lines.push(match)
  }
  return {lines, fence}
}

function references(nav, paths) {
  let section
  for (const [line] of prose(nav.text).lines) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/)
    if (heading) section = heading[1]
    for (const match of line.matchAll(/\[([^\]]+)\]\(([^)#]+\.md)(?:#[^)]*)?\)|\x60([^\x60]+\.md)\x60/gi)) {
      const path = normalize(match[2] || match[3])
      if (/^\w+:/.test(path) || /^GLOSSARY(-MAP)?\.md$/i.test(basename(path))) continue
      const type = projectRoles.find(role => match[1]?.toLowerCase() === role || basename(path) === role + '.md') ||
        Object.keys(defaults).find(key => basename(path) === defaults[key] || names[key].test(match[1])) ||
        Object.keys(names).find(key => names[key].test(section))
      if (type) paths[type].set(path, nav.path)
    }
  }
}

function document(root, type, path, source) {
  const text = readDocument(root, path)
  return {type, path, source, text, hash: text === undefined ? null : digest(text),
    summary: text?.replace(/\s+/g, ' ').trim().slice(0, 160)}
}

function labels(text) {
  const entries = []
  for (const [line] of prose(text).lines) {
    const [role, label] = line.split('|').slice(1, 3).map(s => s.trim().replaceAll('\x60', ''))
    if (roles.includes(role) && label) entries.push([role, label])
  }
  if (entries.length === roles.length && roles.every(key => entries.some(([role]) => role === key)) &&
      new Set(entries.map(([, label]) => label)).size === roles.length) return Object.fromEntries(entries)
}

export function roleFor(status, mapping) {
  if (!mapping) return status
  return roles.find(role => mapping[role] === status)
}

export function rulesAt(root) {
  const navigation = ['CLAUDE.md', 'AGENTS.md'].map(path => document(root, 'navigation', path, 'project'))
    .filter(doc => doc.hash)
  const paths = Object.fromEntries([...Object.keys(defaults), ...projectRoles].map(type => [type, new Map()]))
  const pending = []
  const documents = [...navigation]
  for (const nav of navigation) references(nav, paths)
  for (const [type, sources] of Object.entries(paths)) {
    if (!sources.size) sources.set('docs/agents/' + (defaults[type] || type + '.md'), 'default')
    if (sources.size > 1) pending.push({code: 'RULE_CONFLICT', type, paths: [...sources.keys()]})
    for (const [path, source] of sources) {
      const doc = document(root, type, path, source)
      if (!doc.hash && source === 'default') continue
      if (!doc.text?.trim()) pending.push({code: 'MISSING_RULE', type, path})
      documents.push(doc)
    }
  }
  const trackers = documents.filter(doc => doc.type === 'tracker')
  const repositories = new Set()
  const kinds = new Set()
  for (const doc of trackers) {
    const text = prose(doc.text || '').lines.map(m => m[0]).join('\n')
    if (/\bLocal Markdown\b|\.scratch\//i.test(text)) kinds.add('local')
    if (/GitHub Issues\b|Issue tracker:\s*GitHub\b/i.test(text)) kinds.add('github')
    const mappings = /(?:\bgithub\.com\/|--repo\s+|GitHub Issues[\s*（(\x60]+(?:for\s+\x60?)?)([a-z0-9-]+\/[a-z0-9_.-]+)/gi
    for (const match of text.matchAll(mappings)) {
      kinds.add('github')
      repositories.add(match[1].toLowerCase().replace(/\.git$/, ''))
    }
  }
  const tracker = kinds.size === 1 ? [...kinds][0] : trackers.length ? 'custom' : undefined
  if (tracker === 'custom') pending.push({code: kinds.size ? 'RULE_CONFLICT' : 'VERIFY_TRACKER', type: 'tracker'})
  if (tracker === 'github' && repositories.size !== 1) pending.push({code: 'VERIFY_REPOSITORY', type: 'tracker'})
  const triage = documents.find(doc => doc.type === 'triage')
  const mapping = triage && paths.triage.size === 1 ? labels(triage.text || '') : undefined
  if (triage && (!mapping || roles.some(key => mapping[key] !== key))) {
    pending.push({code: 'VERIFY_LABELS', type: 'triage', path: triage.path})
  }
  const domain = documents.find(doc => doc.type === 'domain')
  if (domain && !/GLOSSARY(?:-MAP)?\.md|docs\/adr\//i.test(domain.text || '')) {
    pending.push({code: 'VERIFY_DOMAIN', type: 'domain', path: domain.path})
  }
  return {documents, tracker, repositories: [...repositories], labels: mapping, pending}
}

export function describeRules(root, rules) {
  const {documents, pending, ...details} = rules
  const remotes = existsSync(join(root, '.git'))
    ? spawnSync('git', ['remote'], {cwd: root, encoding: 'utf8'}).stdout?.trim().split('\n').filter(Boolean) || []
    : []
  const review = [...pending]
  if (remotes.length > 1) review.push({code: 'MULTIPLE_REMOTES', remotes})
  const baselines = []
  for (const doc of documents) {
    for (const [line] of prose(doc.text || '').lines) {
      for (const match of line.matchAll(/(?:--base[= ]+|merge-base\s+\S+\s+)([\w.-]+\/[\w./-]+)/g)) {
        baselines.push({ref: match[1], path: doc.path, excerpt: line.trim()})
      }
    }
  }
  if (new Set(baselines.map(item => item.ref)).size > 1) review.push({code: 'VERIFY_BASE', baselines})
  return {...details, remotes, baselines, documents: documents.map(({text, ...doc}) => doc), pending: review,
    capabilities: {local: 'Markdown', github: 'read-only --refresh',
      publication: ['spec', 'pr'], delivery: ['push', 'pr', 'merge']}}
}

export function showRules(rules) {
  const lines = ['任务来源 ' + (rules.tracker || '待选择'), ...rules.repositories,
    '可用来源 · 本地 ' + rules.capabilities.local + ' · GitHub ' + rules.capabilities.github]
  for (const doc of rules.documents) lines.push([doc.type, doc.path, doc.source, doc.hash, doc.summary].join(' · '))
  if (rules.labels) lines.push('分流 ' + JSON.stringify(rules.labels))
  for (const base of rules.baselines) lines.push('基线线索 ' + base.ref + ' · ' + base.path)
  for (const item of rules.pending) lines.push('待确认 ' + JSON.stringify(item))
  return lines.join('\n')
}
