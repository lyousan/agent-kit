import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { check, digest } from './project.mjs'

function git(root, ...args) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      env: {...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: ''},
      cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
    }).trimEnd()
  } catch {
    check(false, 'VERIFY_CANDIDATE', '请核对 Git 基线和候选 ' + args[0])
  }
}

function changed(root, ...range) {
  return git(root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', ...range, '--').split('\0').filter(Boolean)
}

function fingerprint(root, name) {
  const path = join(root, name)
  check(name && !isAbsolute(name) && normalize(name) === name && !name.split('/').some(p =>
    ['..', '.git', '.jsk'].includes(p.toLowerCase())), 'VERIFY_CANDIDATE', '请指定仓内候选文件')
  const stat = lstatSync(path, {throwIfNoEntry: false})
  if (!stat) return {name, deleted: true}
  check(realpathSync(dirname(path)) === dirname(path) && (stat.isFile() || stat.isSymbolicLink()),
    'VERIFY_CANDIDATE', '请核实文件和子模块 ' + name)
  const content = stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)
  return {name, mode: stat.mode, hash: digest(content)}
}

function snapshot(project, base, files) {
  const {root} = project
  if (!project.gitDir) {
    check(!base && files?.length, 'VERIFY_CANDIDATE', '普通目录请逐个指定 --file')
    const entries = [...new Set(files)].sort().map(name => fingerprint(root, name))
    check(!entries.some(item => item.deleted), 'VERIFY_CANDIDATE', '请核对缺失的候选文件')
    return {files: entries}
  }
  check(base && !files, 'VERIFY_CANDIDATE', 'Git 项目请按约定指定 --base')
  const resolve = ref => git(root, 'rev-parse', '--verify', '--end-of-options', ref)
  const head = resolve('HEAD^{commit}')
  const tree = resolve('HEAD^{tree}')
  const main = resolve(base + '^{commit}')
  const start = git(root, 'merge-base', main, head)
  const hidden = git(root, 'ls-files', '-v', '-z').split('\0').some(row => /^[a-zS] /.test(row))
  check(!hidden, 'VERIFY_CANDIDATE', '请核对 assume-unchanged 和 skip-worktree 路径')
  // Status may otherwise run configured clean/process filters to compare the worktree.
  const config = git(root, 'config', '--null', '--name-only', '--list').split('\0')
  const filters = config.filter(key => /^filter\..+\.(clean|process|required)$/i.test(key))
  const overrides = filters.flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')])
  const status = git(root, ...overrides, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames',
    '--ignore-submodules=all')
  const pending = status.split('\0').filter(Boolean).map(row => row.slice(3))
  const names = new Set([...changed(root, start, head), ...pending])
  check(names.size && !git(root, 'ls-files', '--unmerged'), 'VERIFY_CANDIDATE', '差异为空或冲突未解决')
  const index = git(root, 'ls-files', '--stage', '-z')
  const staged = new Map()
  for (const entry of index.split('\0').filter(Boolean)) {
    check(!entry.startsWith('160000 '), 'VERIFY_CANDIDATE', '请单独核实子模块候选')
    const tab = entry.indexOf('\t')
    staged.set(entry.slice(tab + 1), entry.slice(0, tab))
  }
  const entries = [...names].sort().map(name => ({...fingerprint(root, name), staged: staged.get(name)}))
  const mainChanges = changed(root, start, main)
  return {base, main, start, head, tree, status, index: digest(index),
    files: entries, intersection: mainChanges.filter(name => names.has(name))}
}

export function capture(project, base, files, previous) {
  const current = snapshot(project, base, files)
  const version = digest(JSON.stringify(current))
  if (!previous) return {...current, version}
  const before = new Map(previous.files.map(item => [item.name, item]))
  const after = new Map(current.files.map(item => [item.name, item]))
  const names = new Set([...before.keys(), ...after.keys()])
  const delta = [...names].filter(name => JSON.stringify(before.get(name)) !== JSON.stringify(after.get(name)))
  if (current.head) {
    for (const name of changed(project.root, previous.head, current.head)) if (!delta.includes(name)) delta.push(name)
    const upstream = changed(project.root, previous.main, current.main)
    for (const name of upstream) if (names.has(name) && !current.intersection.includes(name)) current.intersection.push(name)
  }
  return {...current, version, delta, previous: previous.version}
}
