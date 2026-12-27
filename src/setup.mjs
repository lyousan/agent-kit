import { linkSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { check, digest } from './project.mjs'
import { describeRules, prose, readDocument, repository, roles, rulesAt } from './rules.mjs'

const templates = {
  tracker: '# Issue tracker: Local Markdown\n\n' +
    '规格放在 .scratch/<feature>/spec.md，每张实现票放在同目录的 issues/NN-<slug>.md。\n' +
    '按 Status、Blocked by 和验收项选票，讨论追加在 ## Comments 下。关闭前核对项目验收依据。\n',
  domain: '# Domain docs\n\n' +
    '先读根目录 GLOSSARY.md。存在 GLOSSARY-MAP.md 时按主题读取对应的词汇表。\n' +
    '核对 docs/adr/ 和相关上下文的 ADR，指出冲突。缺少资料时按项目现状继续。\n',
  triage: '# Triage labels\n\n按下表解释本地 Status 或 GitHub 标签。\n\n' +
    '| Role | Label |\n| --- | --- |\n' + roles.map(role => '| ' + role + ' | ' + role + ' |').join('\n') + '\n'
}

function insert(text, offset, lines) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const before = text.slice(0, offset)
  const separator = before && !before.endsWith('\n') ? eol : ''
  return {offset, add: separator + lines.join(eol) + eol}
}

function navigation(doc, links) {
  const text = doc.text || ''
  const {lines, fence} = prose(text)
  const headings = lines.filter(([line]) => /^##\s+Agent skills\s*$/i.test(line))
  check(!fence && headings.length <= 1, 'VERIFY_NAVIGATION', doc.path)
  const additions = links.filter(({path}) => !lines.some(([line]) => line.includes(path)))
    .map(({path, label}) => '- [' + label + '](' + path + ')')
  if (!lines.some(([line]) => line.includes('/jsk-swarm 继续当前任务'))) {
    additions.push('- 会话中断或压缩后，先用 /jsk-swarm 继续当前任务，核对原 Run、授权与停止点。')
  }
  if (!additions.length) return
  const heading = headings[0]
  const next = heading && lines.find(line => line.index > heading.index && /^#{1,2}\s/.test(line[0]))
  if (!heading) additions.unshift('## Agent skills', '')
  if (text) additions.unshift('')
  if (next) additions.push('')
  return insert(text, next?.index ?? text.length, additions)
}

export function setup(root, args, skills, problems) {
  const rules = rulesAt(root)
  const current = describeRules(root, rules)
  const files = []
  const links = []
  const selected = args.tracker || rules.tracker || (args.repo ? 'github' : 'local')
  const repo = args.repo?.toLowerCase() || rules.repositories[0]
  if ((args.tracker && rules.tracker && args.tracker !== rules.tracker) ||
      (args.repo && (selected !== 'github' || !repository.test(repo) ||
        (rules.repositories.length && !rules.repositories.includes(repo))))) {
    problems.push({code: 'TRACKER_CONFLICT', options: ['请核对已有任务来源和 --repo']})
  }
  const wanted = [
    ['tracker', 'issue-tracker.md', 'Issue tracker'],
    ['domain', 'domain.md', 'Domain docs']
  ]
  if (skills.some(row => row.name === 'triage')) wanted.push(['triage', 'triage-labels.md', 'Triage labels'])
  for (const [type, file, label] of wanted) {
    const found = rules.documents.filter(doc => doc.type === type)
    const path = found[0]?.path || 'docs/agents/' + file
    if (found.length > 1 || (found.length && !found[0].text?.trim())) {
      problems.push({code: 'VERIFY_RULE', paths: found.map(d => d.path)})
      continue
    }
    links.push({path, label})
    if (found.length) {
      files.push({path, action: 'reuse', hash: found[0].hash})
      continue
    }
    let add = templates[type]
    if (type === 'tracker' && selected === 'github') {
      if (!repo) {
        problems.push({code: 'VERIFY_REPOSITORY', options: ['指定 --repo owner/repo']})
        continue
      }
      add = '# Issue tracker: GitHub\n\nGitHub Issues (' + repo + ')\n\n' +
        '按编号读取父子票和阻塞关系。jsk 只在显式 --refresh 时使用 gh 读取。关闭条件按项目约定核对。\n'
    }
    files.push({path, action: 'create', hash: null, offset: 0, add})
  }
  if (args.ignore) {
    const path = '.gitignore'
    const text = readDocument(root, path)
    const exists = /^\/?\.jsk\/?\s*$/m.test(text || '')
    const change = exists ? {} : insert(text || '', text?.length || 0, ['/.jsk/'])
    files.push({path, hash: text === undefined ? null : digest(text), action: exists ? 'reuse' : 'append', ...change})
  }
  const nav = rules.documents.find(doc => doc.type === 'navigation') || {path: 'AGENTS.md', hash: null}
  const change = navigation(nav, links)
  files.push({path: nav.path, hash: nav.hash, action: change ? 'insert' : 'reuse', ...change})
  return {tracker: selected, current, files}
}

// Publish navigation last. An interrupted run can re-plan from the files already present.
export function publishSetup(root, plan, stage) {
  const written = []
  for (const file of plan.files) {
    if (!file.add) continue
    const path = join(root, file.path)
    const before = readDocument(root, file.path)
    check((before === undefined ? null : digest(before)) === file.hash, 'PREVIEW_CHANGED', path)
    const text = before || ''
    const output = text.slice(0, file.offset) + file.add + text.slice(file.offset)
    const temporary = join(stage, 'setup-' + written.length)
    const existing = before === undefined ? undefined : statSync(path)
    check(!existing || existing.nlink === 1, 'UNSAFE_TARGET', path)
    const mode = existing && (existing.mode & 0o777)
    writeFileSync(temporary, output, {flag: 'wx', mode, flush: true})
    mkdirSync(dirname(path), {recursive: true})
    check(readDocument(root, file.path) === before, 'PREVIEW_CHANGED', path)
    if (before === undefined) {
      linkSync(temporary, path)
      unlinkSync(temporary)
    } else renameSync(temporary, path)
    written.push(file.path)
  }
  return written
}
