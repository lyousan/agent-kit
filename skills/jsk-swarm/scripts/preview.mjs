import { existsSync, readFileSync, readdirSync, realpathSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { catalog, presets, dependencies, expand, releaseSkill } from './catalog.mjs'
import { folderName, folderSnapshot, inside, skillHeader } from './skill-files.mjs'
import { cliVersion as cli, entries, swarmFiles } from './kit.mjs'
import { check, digest } from './project.mjs'
import { locate, skillVersion } from '../locate.mjs'
import { setup } from './setup.mjs'
import { discoverHooks, hookPlan, showHooks } from './hooks.mjs'
import { repository } from './rules.mjs'

const labels = {reuse: '复用', add: '新增', missing: '缺失', conflict: '冲突', unknown: '待核实'}

function readLock(root, problems, frozen) {
  const path = join(root, 'skills-lock.json')
  if (!existsSync(path)) return {path, version: null, skills: {}}
  let data, bytes
  try {
    bytes = readFileSync(path)
    data = JSON.parse(bytes)
  } catch (error) {
    check(false, 'INVALID_LOCK', path + ' ' + error.message)
  }
  check([1, 2].includes(data?.version) && data.skills && typeof data.skills === 'object' &&
    !Array.isArray(data.skills), 'INVALID_LOCK', path)
  for (const [name, entry] of Object.entries(data.skills)) {
    check(name && typeof entry?.source === 'string' && entry.source &&
      typeof entry.sourceType === 'string' && entry.sourceType, 'INVALID_LOCK', path + ' ' + name)
  }
  if (data.version === 1 && !frozen) problems.push({code: 'LEGACY_LOCK', path,
    options: ['用冻结预览核对原摘要，新增技能前先在副本预演迁移']})
  return {path, version: data.version, skills: data.skills, hash: digest(bytes)}
}

export function versionStatus(root, run) {
  const result = {cli, run: run?.cli, skills: [], mismatches: []}
  let lock
  try {
    lock = readLock(root, [], true)
  } catch {
    result.mismatches.push('skills-lock.json')
    lock = {skills: {}}
  }
  if (run?.cli && run.cli !== cli) result.mismatches.push('run')
  for (const name of entries) {
    const locked = lock.skills[name]
    const path = join(root, '.agents/skills', name)
    if (!locked && !existsSync(path)) continue
    const row = {name, path, locked, issues: []}
    inspectFolder(row, lock.version, false)
    const matchesLock = locked?.computedHash ? row.installedHash === locked.computedHash : undefined
    const version = row.cli?.required
    const issues = row.issues.map(issue => issue.code)
    if (issues.some(code => code !== 'UNMANAGED')) result.mismatches.push(name)
    result.skills.push({name, version, lockedCommit: locked?.commit,
      lockedVersion: locked?.version || (matchesLock ? version : undefined), matchesLock, issues})
  }
  return result
}

function globalCopies(folder, target) {
  const directories = new Set([
    join(homedir(), '.agents/skills'), join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'skills'),
    join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills')
  ])
  return [...directories].map(dir => join(dir, folder)).filter(path =>
    path !== target && existsSync(join(path, 'SKILL.md')))
}

function inspectSwarm(directory, text, issues, target = directory) {
  const {required, entry} = locate(target, text, directory)
  for (const file of swarmFiles) {
    if (!existsSync(join(directory, file))) issues.push({code: 'MISSING_MATERIAL', path: join(directory, file)})
  }
  if (!entry) issues.push({code: 'MISSING_CLI', path: target,
    options: ['按原锁恢复完整 jsk-swarm 目录']})
  if (!required || required !== cli) issues.push({code: 'CLI_VERSION', required, actual: cli, path: directory})
  return {required, actual: cli, entry, compatible: Boolean(entry && required === cli &&
    !issues.some(issue => issue.code === 'MISSING_MATERIAL'))}
}

function inspectFolder(row, version, doctor) {
  const {path, name, locked, issues} = row
  const file = join(path, 'SKILL.md')
  if (!locked) issues.push({code: 'UNMANAGED', path})
  if (!existsSync(file)) {
    issues.push({code: 'MISSING_MATERIAL', path: file})
    return
  }
  try {
    const snapshot = folderSnapshot(path, version || 2, locked?.computedHashScope === 'skill-file')
    row.installedHash = snapshot.computedHash
    const text = readFileSync(file, 'utf8')
    const header = skillHeader(text, file)
    if (header.name !== name) issues.push({code: 'NAME_MISMATCH', path: file, actual: header.name})
    if (name === 'jsk-swarm') row.cli = inspectSwarm(path, text, issues)
    if (entries.includes(name)) {
      row.resolved = realpathSync(file)
      if (name !== 'jsk-swarm') {
        const required = skillVersion(text)
        row.cli = {required, actual: cli, compatible: required === cli}
        if (required !== cli) issues.push({code: 'CLI_VERSION', path: row.resolved, required, actual: cli})
      }
      for (const issue of issues) {
        if (issue.code === 'CLI_VERSION') issue.options = ['先保留本地修改，按原来源续装同版技能或在干净目录按锁恢复']
      }
    }
    if (doctor) {
      row.userOnly = header.userOnly
      row.dependencies = dependencies({...header, ...locked, computedHash: row.installedHash})
    }
    if (locked?.computedHash && locked.computedHash !== row.installedHash) {
      issues.push({code: 'MODIFIED', path, options: ['摘要不同，保留现场并与独立目录按原锁恢复的副本比对']})
    }
    for (const ref of row.files || []) {
      if (!snapshot.files.includes(ref)) issues.push({code: 'MISSING_MATERIAL', path: join(path, ref)})
    }
  } catch (error) {
    issues.push({code: error.code || 'UNREADABLE', path: file, message: error.message})
  }
}

function installed(root, lock, sources, skill, {doctor, offline, frozen}) {
  const {name, chain} = skill
  const fromLock = doctor || frozen
  const folder = folderName(name)
  const path = join(root, '.agents/skills', folder)
  const globals = globalCopies(folder, path)
  const entry = Object.hasOwn(lock.skills, name) ? lock.skills[name] : undefined
  const issues = []
  const row = {...skill, path, locked: entry, globals, loaded: 'unknown', issues}
  const present = lstatSync(path, {throwIfNoEntry: false})
  if (present) inspectFolder(row, lock.version, fromLock)
  if (entry) {
    if (!/^[0-9a-f]{64}$/i.test(entry.computedHash || '')) issues.push({code: 'UNKNOWN_HASH', path: lock.path})
    if (frozen && !present && !offline && entry.sourceType !== 'local') {
      const pinned = /^[a-f0-9]{40}$/i.test(entry.commit || '')
      if (entry.sourceType !== 'github' || !repository.test(entry.source) || entry.sourceUrl ||
          entry.skillName || entry.ref || entry.computedHashScope ||
          !/^(?:[^/\\]+\/)*SKILL\.md$/.test(entry.skillPath || '') ||
          entry.skillPath.split('/').some(part => ['.', '..', '.git'].includes(part)) ||
          (!pinned && (lock.version !== 1 || entry.commit !== undefined))) {
        issues.push({code: 'SOURCE_CONFLICT', path: lock.path, options: ['核对 GitHub 来源、技能路径和固定提交']})
      }
    }
    // The upstream CLI can lock a sibling checkout. Validate the installed
    // bytes against that lock without scanning or staging files outside root.
    const externalCopy = present && !inside(root, resolve(root, entry.source))
    if (entry.sourceType === 'local' && !externalCopy) {
      const source = resolve(root, entry.source)
      const matches = sources.get(name)?.filter(s => s.sourceType === 'local' && resolve(root, s.source) === source) || []
      if (matches.length !== 1) issues.push({code: 'LOCAL_SOURCE', path: source, matches: matches.map(s => s.skillPath)})
      else {
        const [local] = matches
        row.local = {path: join(source, local.skillPath), computedHash: local.computedHash}
        if (!present && fromLock) {
          row.dependencies = dependencies(local)
          row.skillPath = local.skillPath
          row.files = local.files
        }
        if (frozen && (entry.source !== local.source || entry.sourceUrl || entry.ref || entry.commit ||
            entry.skillName || (entry.skillPath && entry.skillPath !== local.skillPath))) {
          issues.push({code: 'SOURCE_CONFLICT', path: source})
        }
        const sourceHash = lock.version === 1 ? folderSnapshot(local.input || dirname(row.local.path), 1).computedHash : local.computedHash
        if (entry.computedHash !== sourceHash) {
          issues.push({code: 'SOURCE_CHANGED', path: row.local.path})
        }
      }
    }
    if (skill.source && (!fromLock || skill.computedHash)) {
      const same = entry.sourceType === skill.sourceType && (entry.sourceType === 'local'
        ? resolve(root, entry.source) === resolve(root, skill.source) : entry.source.toLowerCase() === skill.source)
      if (!same || (entry.skillPath && entry.skillPath !== skill.skillPath)) issues.push({code: 'SOURCE_CONFLICT', path: lock.path})
      if (skill.commit && entry.commit !== skill.commit) issues.push({code: 'VERSION_CONFLICT', path: lock.path})
    }
    if (skill.sourceType === 'github' && skill.computedHash && lock.version === 2 && skill.computedHash !== entry.computedHash) {
      issues.push({code: 'HASH_CONFLICT', path: lock.path})
    }
  }
  if (!present && name === 'jsk-swarm' && row.sourceType === 'local' && row.skillPath) {
    const directory = row.input || dirname(resolve(root, row.source, row.skillPath))
    row.cli = inspectSwarm(directory, readFileSync(join(directory, 'SKILL.md'), 'utf8'), issues, path)
  }
  if (skill.importTo) {
    row.importNeeded = !lstatSync(skill.importTo, {throwIfNoEntry: false})
    if (!row.importNeeded && (realpathSync(skill.importTo) !== skill.importTo ||
        folderSnapshot(skill.importTo).computedHash !== skill.computedHash)) {
      issues.push({code: 'IMPORT_CONFLICT', path: skill.importTo})
    }
  }
  if (skill.unavailable) row.action = skill.unavailable === 'DUPLICATE_SOURCE' ? 'conflict' : 'missing'
  else if (doctor && !present) row.action = 'missing'
  else if (issues.length && issues.every(i => ['UNKNOWN_HASH', 'LOCAL_SOURCE'].includes(i.code))) row.action = 'unknown'
  else if (issues.length) row.action = 'conflict'
  else if (row.importNeeded) row.action = 'add'
  else if (present) row.action = 'reuse'
  else if (offline && skill.sourceType !== 'local') row.action = 'missing'
  else row.action = 'add'
  if (row.action === 'missing') issues.push({code: 'MISSING_SKILL', path, chain})
  if (globals.length) {
    const copies = globals.map(p => realpathSync(p))
    if (present) copies.push(realpathSync(path))
    else if (row.action === 'add') copies.push(path)
    row.ambiguous = new Set(copies).size > 1
  }
  return row
}

function inventory(root, lock, problems, frozen) {
  const names = new Set(Object.keys(lock.skills))
  if (frozen && !names.size) problems.push({code: 'EMPTY_LOCK', path: lock.path})
  const local = new Set()
  for (const entry of Object.values(lock.skills)) {
    if (entry.sourceType !== 'local') continue
    const path = resolve(root, entry.source)
    if (inside(root, path) && existsSync(path) && realpathSync(path) === path) local.add(path)
  }
  const directory = join(root, '.agents/skills')
  const tracked = new Set([...names].map(folderName))
  if (!frozen && existsSync(directory)) {
    for (const item of readdirSync(directory, {withFileTypes: true})) {
      if ((!item.isDirectory() && !item.isSymbolicLink()) || tracked.has(item.name)) continue
      const file = join(directory, item.name, 'SKILL.md')
      if (!existsSync(file)) {
        problems.push({code: 'MISSING_MATERIAL', path: file})
        continue
      }
      try {
        const {name} = skillHeader(readFileSync(file, 'utf8'), file)
        if (folderName(name) !== item.name) problems.push({code: 'NONSTANDARD_PATH', path: file, name})
        else names.add(name)
      } catch (error) {
        problems.push({code: error.code || 'INVALID_SKILL', path: file})
      }
    }
  }
  const {available} = catalog(root, {source: [...local]}, problems)
  const selected = [...names].sort().map(name => {
    const entry = Object.hasOwn(lock.skills, name) ? lock.skills[name] : undefined
    const reviewed = releaseSkill(name)
    if (reviewed && entry?.source === reviewed.source && entry.commit === reviewed.commit) return reviewed
    return {name, source: entry?.source, sourceType: entry?.sourceType, commit: entry?.commit, skillPath: entry?.skillPath}
  })
  return {available, selected}
}

async function inspect(root, args, doctor, terminal) {
  if (args.hooks) return hookPlan(root, args.hooks, cli)
  const problems = []
  const frozen = Boolean(args['frozen-lockfile'])
  const lock = readLock(root, problems, frozen)
  const fromLock = doctor || frozen
  const data = fromLock ? inventory(root, lock, problems, frozen) : catalog(root, args, problems, lock.skills)
  let selected = data.selected
  if (!fromLock) {
    let preset = args.preset
    let choices = args.skill || []
    if (!args.workflow && !preset && !choices.length && !selected.length && terminal && data.available.size) {
      console.log('可选 ' + [...data.available.keys()].join(', '))
      const choice = (await terminal.question('选择 daily、team 或技能名（逗号分隔） ')).trim()
      if (Object.hasOwn(presets, choice)) preset = choice
      else choices = [choice]
      args.preset = preset
      args.skill = choices
    }
    const names = [...(preset ? presets[preset] : []), ...choices.flatMap(s => s.split(',').map(n => n.trim()))]
    if (!names.length) names.push(...selected)
    if (args.workflow) names.push('jsk-swarm')
    if (!data.available.size && problems.length) check(false, 'INVALID_SOURCE', problems.map(describe).join('\n'), {problems})
    check(names.length && names.every(Boolean), 'MISSING_SELECTION', '请选择 --preset daily、--preset team 或 --skill 名称',
      {fields: ['preset', 'skill'], available: [...data.available.keys()], problems})
    selected = expand(names, data.available, problems, preset)
  }
  const skills = selected.map(skill => installed(root, lock, data.available, skill, {doctor, offline: args.offline, frozen}))
  const paths = new Map(Object.keys(lock.skills).map(name => [join(root, '.agents/skills', folderName(name)), name]))
  const availableNames = new Set(skills.filter(s => s.installedHash || (frozen && s.action === 'add')).map(s => s.name))
  for (const row of skills) {
    if (paths.has(row.path) && paths.get(row.path) !== row.name) {
      problems.push({code: 'DUPLICATE_TARGET', path: row.path, names: [paths.get(row.path), row.name],
        options: ['选择一个名称或调整来源']})
    }
    paths.set(row.path, row.name)
    if (row.importTo) {
      if (paths.has(row.importTo)) problems.push({code: 'IMPORT_CONFLICT', path: row.importTo})
      paths.set(row.importTo, row.name)
    }
    if (fromLock) {
      for (const edge of row.dependencies || []) {
        if (!availableNames.has(edge.name)) {
          row.issues.push({code: 'MISSING_DEPENDENCY', chain: [row.name, edge.name],
            path: join(root, '.agents/skills', folderName(edge.name))})
          row.action = 'conflict'
        }
      }
    }
  }
  const workflow = args.workflow ? setup(root, args, skills, problems) : undefined
  const hooks = doctor ? discoverHooks(root) : undefined
  const blocked = problems.length > 0 || skills.some(s => s.issues.length)
  const version = digest(JSON.stringify([root, cli, lock.hash, skills, workflow, frozen, Boolean(args.offline)]))
  return {root, cli, mode: doctor ? 'doctor' : 'preview', offline: Boolean(args.offline), frozen, version,
    lock: {path: lock.path, version: lock.version, hash: lock.hash}, skills, workflow, hooks, problems, blocked}
}

function describe(problem) {
  return [problem.code, problem.chain?.join(' → '), problem.names?.join(' / '), problem.path, problem.paths?.join(' / '),
    problem.message, problem.options?.join(' 或 ')].filter(Boolean).join(' ')
}

export function showPreview(plan) {
  if (plan.change) {
    return [showHooks(plan.hooks), plan.change.action + ' · ' + plan.change.path,
      plan.change.command, ...plan.problems.map(describe), plan.mode === 'apply' ? '处理完成，请复核 /hooks' : plan.version]
      .filter(Boolean).join('\n')
  }
  if (plan.mode === 'apply') return '安装完成 · 新增 ' + plan.installed.length + ' · 复用 ' +
    (plan.skills.length - plan.installed.length) + ' · ' + plan.lock.path +
    (plan.written?.length ? '\n写入 ' + plan.written.join(', ') : '')
  const lines = ['jsk ' + plan.cli + ' · ' + plan.root + ' · ' + (plan.mode === 'doctor' ? '诊断' : '只读预览'),
    plan.lock.path + (plan.lock.version ? ' v' + plan.lock.version : ' 缺少锁文件')]
  const counts = new Map()
  if (plan.frozen) {
    lines.push(plan.offline ? '离线冻结 · 仅使用本地材料' : '在线冻结 · 确认后在副本核对缺项')
    if (plan.lock.version === 1) lines.push('沿用 v1 摘要核对内容，未固定提交的来源可能已变化')
  }
  for (const row of plan.skills) counts.set(row.action, (counts.get(row.action) || 0) + 1)
  if (counts.size) lines.push([...counts].map(([key, n]) => labels[key] + ' ' + n).join(' · '))
  let previous
  for (const row of plan.skills) {
    const source = row.source ? row.source + (row.commit ? '@' + row.commit : '') : '来源待核实'
    if (source !== previous) lines.push('来源 ' + source)
    previous = source
    lines.push([labels[row.action], row.name, row.skillPath, '→', relative(plan.root, row.path)].filter(Boolean).join(' '))
    if (row.importNeeded) lines.push('  导入 ' + row.input + ' → ' + row.importTo)
    if (row.userOnly) lines.push('  仅用户触发')
    for (const edge of row.dependencies || []) lines.push('  ' + (edge.when || '必需') + ' → ' + edge.name)
    if (row.files?.length > 1) lines.push('  随附 ' + row.files.filter(f => f !== 'SKILL.md').join(', '))
    if (row.locked && row.issues.length) lines.push('  锁定 ' + row.locked.source + ' ' + (row.locked.commit || ''))
    if (row.globals.length) lines.push('  全局 ' + row.globals.join(', ') + (row.ambiguous ? ' · 加载歧义' : ''))
    if (row.cli) lines.push('  ' + (row.resolved || row.path) + ' · 需要 CLI ' + (row.cli.required || '未知') + ' · ' + (row.cli.compatible ? '兼容' : '待核实'))
    for (const issue of row.issues) lines.push('  ' + describe(issue))
  }
  if (plan.workflow) {
    lines.push('工作流 ' + plan.workflow.tracker)
    for (const file of plan.workflow.files) {
      lines.push(file.action + ' ' + file.path)
      if (file.add) lines.push(file.add.trimEnd())
    }
    for (const item of plan.workflow.current.pending) lines.push('待确认 ' + JSON.stringify(item))
  }
  if (plan.hooks) lines.push(showHooks(plan.hooks))
  lines.push(...plan.problems.map(describe), '客户端实际加载版本未知')
  if (plan.blocked) lines.push('请先核对缺项和冲突，保留本地修改后重新预览')
  return lines.join('\n')
}

export async function preview(root, command, args) {
  const doctor = command === 'doctor'
  if (args.hooks) {
    check(['codex', 'remove-codex'].includes(args.hooks) &&
      Object.keys(args).every(key => ['hooks', 'root', 'json', 'yes', 'dry-run', 'version', 'offline'].includes(key)),
      'USAGE', '请单独使用 init --hooks codex 或 remove-codex')
    check(!args.yes || args['dry-run'] || args.version, 'MISSING_VERSION', '请先预览 Hook，再提供 --version')
  }
  if (args['frozen-lockfile']) {
    check((args.offline || args.refresh) && !args.workflow && !args.preset && !args.skill && !args.source,
      'USAGE', '按锁恢复请单独使用 init --frozen-lockfile，选择 --offline 或 --refresh')
  }
  check(args.workflow || !(args.tracker || args.repo || args.ignore), 'USAGE', '请先选择 --workflow')
  check(!args.tracker || ['local', 'github'].includes(args.tracker), 'USAGE', '--tracker local|github')
  check(!args.preset || Object.hasOwn(presets, args.preset), 'UNKNOWN_PRESET', '--preset daily|team')
  check(!(args.offline && args.refresh), 'CONFLICT', '--offline 与 --refresh 互斥')
  const interactive = !doctor && !args.json && !args.yes && process.stdin.isTTY && process.stdout.isTTY
  const terminal = interactive ? createInterface({input: process.stdin, output: process.stdout}) : null
  try {
    const plan = await inspect(root, args, doctor, terminal)
    if (doctor || args['dry-run'] || plan.blocked) return plan
    check(!args.version || args.version === plan.version, 'PREVIEW_CHANGED', '预览依据已变化，请重新核对差异', {plan})
    if (terminal) {
      console.log(showPreview(plan))
      const answer = await terminal.question('按以上差异安装？[y/N] ')
      if (!/^(y|yes)$/i.test(answer.trim())) return {...plan, confirmed: false}
    } else if (!args.yes) {
      return plan
    }
    const {apply} = await import('./install.mjs')
    return apply(plan, () => inspect(root, args, false))
  } finally {
    terminal?.close()
  }
}
