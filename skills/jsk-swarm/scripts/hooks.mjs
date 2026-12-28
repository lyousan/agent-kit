import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { check, digest, projectAt } from './project.mjs'
import { kit, files } from './kit.mjs'
import { readDocument } from './rules.mjs'

const hookFile = '.codex/hooks.json'
const entry = '.agents/skills/jsk-swarm/jsk.mjs'
const matcher = '^(compact|resume)$'
const command = 'entry="$(git rev-parse --show-toplevel)/' + entry + '"; if [ -f "$entry" ]; then node "$entry" hook; fi'
const handler = {type: 'command', command, timeout: 5}

function identify(group, item) {
  if (group.matcher === matcher) {
    if (isDeepStrictEqual(item, handler)) return 'jsk'
    for (const name of ['bodapi', 'prismitm']) {
      const legacy = 'python3 "$(git rev-parse --show-toplevel)/.agents/skills/' + name + '-implement/scripts/checkpoint.py" hook'
      if (isDeepStrictEqual(item, {...handler, command: legacy})) return name
    }
  }
  return /jsk[-.]|checkpoint\.py|(?:bodapi|prismitm)-implement/.test(item.command) ? 'custom' : 'other'
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
}

function inspectCodex(text) {
  const config = text === undefined ? {} : JSON.parse(text)
  // JSON.parse silently drops duplicate keys. Refuse ambiguous or lossy edits.
  const keys = input => input.match(/"(?:\\.|[^"\\])*"\s*:/g)?.length || 0
  if (text && keys(text) !== keys(JSON.stringify(config))) throw Error('duplicate key')
  if (!record(config) || ('hooks' in config && !record(config.hooks))) throw Error('hooks')
  const groups = config.hooks?.SessionStart
  if (groups !== undefined && !Array.isArray(groups)) throw Error('SessionStart')
  const entries = []
  for (const [index, group] of (groups || []).entries()) {
    if (!Array.isArray(group?.hooks)) throw Error('hooks')
    for (const [slot, item] of group.hooks.entries()) {
      if (!record(item) || !item.type || (item.type === 'command' && typeof item.command !== 'string')) throw Error('handler')
      entries.push({index, slot, kind: identify(group, item)})
    }
  }
  const recovery = entries.filter(item => item.kind !== 'other')
  const state = recovery.length > 1 ? 'conflict' : recovery[0]?.kind || 'absent'
  return {state, entries}
}

function source(root, layer, path) {
  try {
    const text = readDocument(root, path)
    if (text === undefined) return
    const info = {layer, path, hash: digest(text)}
    if (path.endsWith('.toml')) {
      if (/^\s*(?:\[\[?\s*hooks\b|hooks\s*[.=])/m.test(text)) {
        const recovery = /SessionStart/.test(text) && /jsk[-.]|checkpoint\.py/.test(text)
        return {...info, state: recovery ? 'custom' : 'review'}
      }
      return
    }
    if (path === '.agents/hooks.json') {
      const agy = JSON.parse(text)
      return {...info, state: agy?.['prismitm-implement-checkpoint'] ? 'prismitm' : 'review'}
    }
    return {...info, ...inspectCodex(text)}
  } catch {
    return {layer, path, state: 'invalid'}
  }
}

export function discoverHooks(root) {
  const {gitDir, project} = projectAt(root)
  const hosts = []
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID) hosts.push('Codex')
  if (process.env.ANTIGRAVITY_CONVERSATION_ID) hosts.push('agy')
  if (process.env.PI_SESSION_ID) hosts.push('Pi')
  if (process.env.ORCA_AGENT_SESSION_ID || process.env.ORCA_TERMINAL_HANDLE) hosts.push('Orca')
  const codex = source(root, 'project', hookFile) || {layer: 'project', path: hookFile, state: 'absent', entries: []}
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const external = [source(root, 'project', '.codex/config.toml'),
    source(home, 'user', 'hooks.json'), source(home, 'user', 'config.toml')]
  const main = gitDir && gitDir !== project ? dirname(project) : undefined
  if (main) {
    external.push(source(main, 'main', hookFile), source(main, 'main', '.codex/config.toml'))
  }
  return {hosts, git: Boolean(gitDir), main, entry: existsSync(join(root, entry)), codex,
    external: external.filter(Boolean), agy: source(root, 'project', '.agents/hooks.json'), trust: 'unknown'}
}

export function showHooks(info) {
  const lines = ['会话环境 ' + (info.hosts.join('、') || '待核实'),
    'jsk-swarm 入口 ' + (info.entry ? '存在' : '缺失')]
  for (const item of [info.codex, ...info.external, info.agy].filter(Boolean)) {
    lines.push(item.layer + ' ' + item.path + ' · ' + item.state)
  }
  if (info.main) lines.push('关联工作树 · 请核对主工作区 ' + info.main + ' 的 Hook')
  lines.push('请在 Codex /hooks 核实生效来源、重复注册和信任状态')
  return lines.join('\n')
}

const backup = 'jsk-codex-hook.json'

function edit(text, target, remove) {
  const config = JSON.parse(text ?? '{}', (key, value, context) => {
    if (typeof value === 'number') check(String(value) === context.source, 'VERIFY_HOOK', hookFile)
    return value
  })
  config.hooks ??= {}
  const groups = config.hooks.SessionStart ??= []
  if (remove) {
    const group = groups[target.index]
    group.hooks.splice(target.slot, 1)
    if (!group.hooks.length) groups.splice(target.index, 1)
    if (!groups.length) delete config.hooks.SessionStart
  } else if (target) {
    groups[target.index].hooks[target.slot] = handler
  } else {
    groups.push({matcher, hooks: [handler]})
  }
  const indent = text?.match(/\n([ \t]+)"/)?.[1] || '  '
  const eol = text?.includes('\r\n') ? '\r\n' : '\n'
  return JSON.stringify(config, null, indent).replaceAll('\n', eol) + eol
}

function installedVersion(root) {
  try {
    const hashes = []
    for (const file of files.filter(name => name.startsWith('skills/jsk-swarm/'))) {
      const bytes = readFileSync(join(root, '.agents', file))
      if (!bytes.equals(readFileSync(join(kit, file)))) return
      hashes.push(digest(bytes))
    }
    return digest(hashes.join(''))
  } catch {
    return
  }
}

// linkSync publishes new files without clobbering a concurrent creation.
// A killed publisher can leave both names pointing at the same staged inode.
function stagedLink(file, text) {
  if (text === undefined) return
  const stat = lstatSync(file, {throwIfNoEntry: false})
  if (stat?.nlink !== 2) return
  const stage = file + '.jsk-' + digest(text)
  const other = lstatSync(stage, {throwIfNoEntry: false})
  if (other?.isFile() && stat.dev === other.dev && stat.ino === other.ino) return stage
}

function prepare(root, choice, cli) {
  const hooks = discoverHooks(root)
  const {gitDir} = projectAt(root)
  const remove = choice === 'remove-codex'
  const {state, entries, hash} = hooks.codex
  const change = {choice, path: hookFile, action: 'reuse', from: state}
  const problems = []
  const plan = {root, cli, mode: 'preview', skills: [], hooks, change, problems}
  function conflict(code, path = hookFile) {
    problems.push({code, path})
    return {plan: {...plan, blocked: true}}
  }
  if (!gitDir || process.platform === 'win32') return conflict('REQUIRE_POSIX_GIT')
  // Codex reads the main checkout even when a linked tree has a different file.
  if (hooks.main) return conflict('HOOK_MAIN_WORKTREE', join(hooks.main, hookFile))
  if (['invalid', 'custom', 'conflict'].includes(state)) return conflict('VERIFY_HOOK')
  if (!remove) {
    change.materials = installedVersion(root)
    if (!change.materials) return conflict('VERIFY_HOOK_ENTRY', entry)
    const duplicate = hooks.external.find(item => !['absent', 'review'].includes(item.state))
    if (duplicate) return conflict('VERIFY_HOOK_SOURCE', duplicate.layer + '/' + duplicate.path)
  }
  const before = readDocument(root, hookFile)
  check((before === undefined ? undefined : digest(before)) === hash, 'PREVIEW_CHANGED', hookFile)
  const saved = readDocument(gitDir, backup)
  const target = entries.find(item => item.kind !== 'other')
  let original = before
  if (saved !== undefined) {
    const data = JSON.parse(saved)
    if (!record(data) || !(data.text === null || typeof data.text === 'string') ||
        data.hash !== digest(JSON.stringify(data.text))) return conflict('VERIFY_BACKUP', backup)
    original = data.text ?? undefined
    const old = inspectCodex(original)
    if (!['absent', 'bodapi', 'prismitm'].includes(old.state)) return conflict('VERIFY_BACKUP', backup)
    const applied = edit(original, old.entries.find(item => item.kind !== 'other'), false)
    if (before !== original && before !== applied) return conflict('HOOK_CHANGED')
  }
  let after = before
  if (remove && saved !== undefined) {
    change.action = before === original ? 'cleanup' : 'restore'
    change.to = inspectCodex(original).state
    after = original
  } else if (remove && state === 'jsk') {
    change.action = 'remove'
    after = edit(before, target, true)
  } else if (!remove && state !== 'jsk') {
    change.action = target ? 'replace' : 'add'
    change.command = command
    after = edit(before, target, false)
  }
  const staged = saved === undefined ? [] : [stagedLink(join(gitDir, backup), saved),
    stagedLink(join(root, hookFile), before)].filter(Boolean)
  if (staged.length && change.action === 'reuse') change.action = 'cleanup'
  const version = digest(JSON.stringify([root, gitDir, cli, hooks, change, saved, after, staged]))
  return {plan: {...plan, blocked: false, version}, gitDir, saved, before, after, staged}
}

export function hookPlan(root, choice, cli) {
  return prepare(root, choice, cli).plan
}

function replace(root, path, before, after) {
  const file = join(root, path)
  const stat = lstatSync(file, {throwIfNoEntry: false})
  check(!stat || (stat.isFile() && stat.nlink === 1), 'UNSAFE_TARGET', file)
  const temporary = file + '.jsk-' + (before === undefined ? digest(after) : randomUUID())
  mkdirSync(dirname(file), {recursive: true})
  let created = false
  try {
    if (after !== undefined) {
      if (before === undefined && lstatSync(temporary, {throwIfNoEntry: false})) {
        check(readDocument(root, path + '.jsk-' + digest(after)) === after &&
          lstatSync(temporary).nlink === 1, 'UNSAFE_TARGET', temporary)
      } else {
        writeFileSync(temporary, after, {flag: 'wx', mode: stat ? stat.mode & 0o777 : 0o600, flush: true})
      }
      created = true
    }
    check(readDocument(root, path) === before, 'PREVIEW_CHANGED', path)
    if (after === undefined) rmSync(file)
    else if (before === undefined) linkSync(temporary, file)
    else renameSync(temporary, file)
  } finally {
    if (created) rmSync(temporary, {force: true})
  }
}

export function publishHook({root, change, cli, version}) {
  const {plan, gitDir, saved, before, after, staged} = prepare(root, change.choice, cli)
  check(plan.version === version && !plan.blocked, 'PREVIEW_CHANGED', hookFile)
  const remove = change.choice === 'remove-codex'
  for (const link of staged) unlinkSync(link)
  // Save before publishing. Either side of an interrupted rename can be re-planned.
  if (!remove && saved === undefined) {
    const text = before ?? null
    replace(gitDir, backup, undefined, JSON.stringify({text, hash: digest(JSON.stringify(text))}))
  }
  if (before !== after) replace(root, hookFile, before, after)
  check(readDocument(root, hookFile) === after, 'HOOK_CHANGED', hookFile)
  if (remove && saved !== undefined) replace(gitDir, backup, saved, undefined)
  return before === after ? [] : [hookFile]
}
