import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import matt from './matt.json' with {type: 'json'}
import { get } from './github.mjs'
import { check } from './project.mjs'
import { kit } from './kit.mjs'
import { discover, folderSnapshot, inside, skillHeader } from './skill-files.mjs'

export const daily = ['tdd', 'diagnosing-bugs', 'grill-me', 'grill-with-docs', 'prototype', 'research', 'writing-for-agents']

const workflowSkills = ['jsk-spec', 'jsk-swarm', 'jsk-review', 'jsk-pr']
export const presets = {daily, team: [...daily, ...workflowSkills]}

// Audited calls in SKILL.md at matt.commit. References and credits stay in the folder.
const calls = new Map([
  ['grill-me', ['grilling']],
  ['grill-with-docs', ['grilling', 'domain-modeling']],
  ['implement-spec', ['code-review']],
  ['implement', ['code-review']],
  ['retro', ['writing-for-agents']],
  ['setup-ts-deep-modules', ['codebase-design']],
  ['improve-codebase-architecture', ['grilling', 'domain-modeling']],
  ['wayfinder', ['grilling', 'domain-modeling']]
])
const conditional = new Map([
  ['tdd', ['讨论接口形状', 'codebase-design']],
  ['implement', ['约定的测试接缝', 'tdd']],
  ['improve-codebase-architecture', ['探索替代接口', 'codebase-design']],
  ['triage', ['需要澄清需求', 'grilling', 'domain-modeling']]
])

export function releaseSkill(name) {
  if (!Object.hasOwn(matt.skills, name)) return
  return {name, source: matt.source, sourceType: 'github', commit: matt.commit, ...matt.skills[name]}
}

export function dependencies(skill) {
  const known = releaseSkill(skill.name)
  const reviewed = known && (skill.sourceType === 'github'
    ? skill.source === matt.source && skill.commit === matt.commit
    : skill.computedHash === known.computedHash)
  const edges = (skill.dependencies || []).map(name => ({name, type: 'required', via: 'metadata.jsk-requires'}))
  if (reviewed) {
    const via = matt.source + '@' + matt.commit + '/' + known.skillPath
    for (const name of calls.get(skill.name) || []) edges.push({name, type: 'required', via})
    const [when, ...names] = conditional.get(skill.name) || []
    for (const name of names) edges.push({name, type: 'conditional', when, via})
  }
  return edges
}

function githubSkills(source, commit, refresh) {
  if (source === matt.source && (!commit || commit === matt.commit)) {
    return Object.keys(matt.skills).map(releaseSkill)
  }
  check(refresh, 'VERIFY_SOURCE', source + ' 请用 --refresh 读取 GitHub 或提供本地目录')
  const base = '/repos/' + source
  const revision = commit || get(base + '/commits/HEAD').sha
  check(/^[a-f0-9]{40}$/.test(revision), 'INVALID_REVISION', source)
  const tree = get(base + '/git/trees/' + revision + '?recursive=1')
  check(!tree.truncated && Array.isArray(tree.tree), 'INCOMPLETE_RESPONSE', source)
  const blobs = tree.tree.filter(item => item.type === 'blob')
  return blobs.filter(item => basename(item.path) === 'SKILL.md').map(item => {
    check(/^[a-f0-9]{40}$/.test(item.sha), 'INCOMPLETE_RESPONSE', item.path)
    const blob = get(base + '/git/blobs/' + item.sha)
    check(blob.encoding === 'base64' && blob.content, 'INCOMPLETE_RESPONSE', item.path)
    const header = skillHeader(Buffer.from(blob.content, 'base64').toString(), item.path)
    const prefix = item.path.slice(0, -'SKILL.md'.length)
    const files = blobs.filter(file => file.path.startsWith(prefix)).map(file => file.path.slice(prefix.length))
    return {...header, source, sourceType: 'github', commit: revision, skillPath: item.path, files}
  })
}

function origin(skill) {
  if (skill.input) return join(skill.input, 'SKILL.md')
  return join(skill.source + (skill.commit ? '@' + skill.commit : ''), skill.skillPath)
}

function localSkills(root, input, locked) {
  const requested = resolve(root, input)
  const path = realpathSync(requested)
  if (basename(requested) === 'SKILL.md') {
    check(path === join(realpathSync(dirname(requested)), 'SKILL.md'), 'UNSAFE_LINK', requested)
  }
  const directory = basename(path) === 'SKILL.md' ? dirname(path) : path
  const target = join(root, '.agents/skills')
  const realTarget = existsSync(target) ? realpathSync(target) : target
  const source = inside(root, directory) ? './' + relative(root, directory) : directory
  return discover(directory).map(dir => {
    check(!inside(realTarget, dir) && !inside(dir, realTarget), 'SOURCE_OVERLAP', dir)
    const snapshot = folderSnapshot(dir)
    const file = join(dir, 'SKILL.md')
    const header = skillHeader(readFileSync(file, 'utf8'), file)
    const skillPath = relative(directory, file)
    const skill = {...header, ...snapshot, source, sourceType: 'local', skillPath, direct: dir === directory}
    if (inside(root, directory)) {
      // A previous import can now be discovered inside the selected collection.
      const entry = locked[header.name]
      if (entry?.sourceType === 'local' && entry.source === './' + relative(root, dir)) {
        return {...skill, source: entry.source, skillPath: 'SKILL.md'}
      }
      return skill
    }
    const importTo = join(root, 'vendor/skills', basename(dir))
    return {...skill, input: dir, importTo, source: './' + relative(root, importTo), skillPath: 'SKILL.md'}
  })
}

export function catalog(root, args, problems, locked = {}) {
  const available = new Map()
  const selected = new Set()
  const inputs = args.source ? [...args.source] : [matt.source]
  const bundled = workflowSkills.map(name => join(kit, 'skills', name))
    .filter(path => existsSync(join(path, 'SKILL.md')))
  if (!args.source || args.workflow || args.preset === 'team') inputs.push(...bundled)
  for (const input of new Set(inputs)) {
    if (bundled.includes(input) && !args.source?.includes(input) && available.has(basename(input))) continue
    try {
      // skills add already installed these entries. Use its provenance, never import
      // the target directory back into vendor as a second local source.
      if (bundled.includes(input) && !args.source?.includes(input) && inside(join(root, '.agents/skills'), input)) {
        const name = basename(input)
        const file = join(input, 'SKILL.md')
        const header = skillHeader(readFileSync(file, 'utf8'), file)
        check(header.name === name, 'NAME_MISMATCH', file)
        const entry = locked[name]
        available.set(name, [{...header, ...folderSnapshot(input), source: entry?.source || input,
          sourceType: entry?.sourceType, commit: entry?.commit, skillPath: entry?.skillPath || 'SKILL.md'}])
        continue
      }
      const repo = input.match(/^(?:https:\/\/github\.com\/)?([a-z0-9-]+\/[a-z0-9_.-]+?)(?:\.git)?(?:@([a-f0-9]{40}))?\/?$/i)
      const remote = repo && (input === matt.source || !existsSync(resolve(root, input)))
      const skills = remote ? githubSkills(repo[1].toLowerCase(), repo[2], args.refresh) : localSkills(root, input, locked)
      check(skills.length, 'EMPTY_SOURCE', input)
      for (const skill of skills) {
        const list = available.get(skill.name) || []
        if (!list.some(item => item.source === skill.source && item.input === skill.input &&
          item.skillPath === skill.skillPath && item.commit === skill.commit)) {
          list.push(skill)
        }
        available.set(skill.name, list)
        if (args.source?.includes(input) && skill.direct) selected.add(skill.name)
      }
    } catch (error) {
      problems.push({code: error.code || 'INVALID_SOURCE', path: input, message: error.message, options: ['核对来源或更换目录']})
    }
  }
  return {available, selected: [...selected]}
}

export function expand(names, available, problems, preset) {
  const rows = new Map()
  function visit(name, chain) {
    const paths = available.get(name) || []
    const next = [...chain, name]
    const origins = [...chain.map(parent => rows.get(parent)), ...paths].map(origin)
    if (chain.includes(name)) {
      problems.push({code: 'CYCLE', chain: next, paths: origins, options: ['移除环中的依赖或更换来源']})
      return
    }
    if (rows.has(name)) return
    if (paths.length !== 1) {
      const code = paths.length ? 'DUPLICATE_SOURCE' : 'MISSING_DEPENDENCY'
      problems.push({code, chain: next, paths: origins, options: paths.length
        ? ['只选择一个来源', '核对版本'] : ['用 --source 补齐 ' + name, '调整选择']})
      rows.set(name, {name, chain: next, unavailable: code})
      return
    }
    const [skill] = paths
    if (preset === 'team' && workflowSkills.includes(name)) {
      const path = join(kit, 'skills', name)
      if (skill.computedHash !== folderSnapshot(path).computedHash) {
        problems.push({code: 'PRESET_MISMATCH', chain: next, paths: [origin(skill), path],
          options: ['核对 Team 入口与 CLI 版本', '用 --skill 自选其他版本']})
      }
    }
    const reviewed = preset && daily.includes(next[0]) && releaseSkill(name)
    if (reviewed && skill.computedHash !== reviewed.computedHash) {
      problems.push({code: 'PRESET_MISMATCH', chain: next, paths: [origin(skill), origin(reviewed)],
        options: ['核对 Daily 版本和随附文件', '用 --skill 自选其他版本']})
    }
    const edges = dependencies(reviewed || skill)
    rows.set(name, {...skill, chain: next, dependencies: edges})
    for (const edge of edges) visit(edge.name, next)
  }
  for (const name of names) visit(name, [])
  return [...rows.values()]
}
