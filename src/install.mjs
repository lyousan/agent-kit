import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { installSkills, version } from 'skills'
import { kit } from './kit.mjs'
import { folderSnapshot } from './skill-files.mjs'
import { check, digest } from './project.mjs'
import { publishSetup } from './setup.mjs'

// Only publish new directories. Existing project skills never enter the installer.
function checkParent(root, path) {
  let parent = root
  for (const part of relative(root, dirname(path)).split(sep)) {
    check(part !== '..', 'OUTSIDE_PROJECT', path)
    parent = join(parent, part)
    const stat = lstatSync(parent, {throwIfNoEntry: false})
    check(!stat || stat.isDirectory(), 'UNSAFE_TARGET', parent)
  }
}

function publish(root, from, to) {
  checkParent(root, to)
  check(!lstatSync(to, {throwIfNoEntry: false}), 'TARGET_CHANGED', to)
  mkdirSync(dirname(to), {recursive: true})
  renameSync(from, to)
}

function verifyLock(plan, file, rows) {
  const lock = JSON.parse(readFileSync(file))
  check(lock.version === 2, 'INVALID_LOCK', file)
  const previous = plan.frozen || !plan.lock.hash ? {skills: {}} : JSON.parse(readFileSync(plan.lock.path))
  check(Object.keys(previous).every(key => ['version', 'skills'].includes(key)), 'LOCK_CHANGED', plan.lock.path)
  const names = new Set(rows.map(row => row.name))
  for (const [name, entry] of Object.entries(previous.skills)) {
    if (!names.has(name)) check(isDeepStrictEqual(entry, lock.skills[name]), 'LOCK_CHANGED', name)
  }
  check(Object.keys(lock.skills).every(name => names.has(name) || Object.hasOwn(previous.skills, name)),
    'UNEXPECTED_SKILL', file)
  for (const row of rows) {
    const entry = lock.skills[row.name]
    if (plan.frozen) check(isDeepStrictEqual(entry, row.locked), 'LOCK_CHANGED', row.name)
    const folder = join(dirname(file), relative(plan.root, row.path))
    const hash = folderSnapshot(folder).computedHash
    const sameSource = entry?.sourceType === row.sourceType && (row.sourceType === 'local'
      ? resolve(plan.root, entry.source) === resolve(plan.root, row.source)
      : entry.source.toLowerCase() === row.source && entry.commit === row.commit && entry.skillPath === row.skillPath)
    check(sameSource &&
      entry.computedHash === hash && (!row.computedHash || hash === row.computedHash) &&
      (!row.locked || hash === row.locked.computedHash), 'INSTALL_MISMATCH', row.name)
  }
}

function copySources(stage, root, rows) {
  for (const row of rows) {
    const dir = join(row.source, dirname(row.skillPath))
    cpSync(row.input || join(root, dir), join(stage, dir), {
      recursive: true, verbatimSymlinks: true, filter: path => !path.endsWith(sep + '.git')
    })
  }
}

function restore(stage, plan, rows) {
  // Keep remote sources and already installed copies out of the offline installer.
  const skills = Object.fromEntries(rows.map(row => [row.name, row.locked]))
  writeFileSync(join(stage, 'skills-lock.json'), JSON.stringify({version: 2, skills}))
  copySources(stage, plan.root, rows)
  const result = spawnSync(process.execPath, [join(kit, 'node_modules/skills/bin/cli.mjs'),
    'install', '--agent', 'universal', '--frozen-lockfile', '--no-config', '--no-telemetry'],
    {cwd: stage, encoding: 'utf8'})
  check(result.status === 0, 'RESTORE_FAILED', result.error?.message || result.stdout + result.stderr)
}

async function stageSource(stage, plan, rows) {
  const first = rows[0]
  let source = first.source
  if (first.sourceType === 'github') {
    check(!plan.offline && first.commit, 'REMOTE_DISABLED', source)
    source = 'https://github.com/' + source
  } else {
    copySources(stage, plan.root, rows)
  }
  const result = await installSkills(source, {
    cwd: stage, ref: first.commit, skills: rows.map(row => row.name), agents: ['universal'],
    scope: 'project', mode: 'copy', fullDepth: true, duplicates: 'error', symlinks: 'reject',
    gitignore: false, telemetry: false
  })
  check(!result.failed.length && result.installed.length === rows.length, 'INSTALL_FAILED', source,
    {failed: result.failed})
}

async function recheck(plan, inspect) {
  const current = await inspect()
  check(!current.blocked && current.version === plan.version, 'PREVIEW_CHANGED',
    '安装依据已变化，请重新预览', {plan: current})
}

async function install(plan, additions, inspect, stage) {
  const {root, lock} = plan
  const stagedLock = join(stage, 'skills-lock.json')
  if (plan.frozen) {
    restore(stage, plan, additions)
  } else {
    if (lock.hash) copyFileSync(lock.path, stagedLock)
    const groups = Map.groupBy(additions, row => JSON.stringify([row.source, row.commit]))
    for (const rows of groups.values()) await stageSource(stage, plan, rows)
  }
  verifyLock(plan, stagedLock, additions)
  await recheck(plan, inspect)
  const stat = lstatSync(lock.path, {throwIfNoEntry: false})
  check(lock.hash ? stat?.isFile() && digest(readFileSync(lock.path)) === lock.hash : !stat,
    'LOCK_CHANGED', lock.path)

  // The official lock doubles as the recovery checklist after any interrupted rename.
  if (additions.some(row => !row.locked)) renameSync(stagedLock, lock.path)
  for (const row of additions) {
    if (row.importNeeded) publish(root, join(stage, row.source), row.importTo)
    if (!row.installedHash) publish(root, join(stage, relative(root, row.path)), row.path)
  }
  const after = await inspect()
  check(!after.blocked && after.skills.length === plan.skills.length &&
    after.skills.every(row => row.action === 'reuse'), 'INSTALL_CHANGED', root, {plan: after})
  return {...after, mode: 'apply', installed: additions.map(row => row.name)}
}

export async function apply(plan, inspect) {
  const additions = plan.skills.filter(row => row.action === 'add')
  const configure = plan.workflow?.files.some(file => file.add)
  const reuse = {...plan, mode: 'apply', installed: []}
  if (!additions.length && !configure) return reuse
  check(version === '1.11.0', 'INSTALLER_VERSION', '需要 skills@1.11.0，实际为 ' + version)
  const {root} = plan
  const guard = join(root, '.jsk/init.lock')
  for (const path of [guard, plan.lock.path]) {
    checkParent(root, path)
    const stat = lstatSync(path, {throwIfNoEntry: false})
    check(!stat || stat.isFile(), 'UNSAFE_TARGET', path)
  }
  for (const row of additions) {
    checkParent(root, row.path)
    if (row.importNeeded) checkParent(root, row.importTo)
  }
  mkdirSync(dirname(guard), {recursive: true})
  // SQLite's process lock is released on SIGKILL. No tables or Run state.
  const mutex = new DatabaseSync(guard)
  let stage
  try {
    try {
      mutex.exec('BEGIN IMMEDIATE')
    } catch (error) {
      check(error.errcode !== 5, 'INIT_BUSY', '当前工作树正在安装，请稍后重新预览')
      throw error
    }
    await recheck(plan, inspect)
    const scratch = statSync(tmpdir()).dev === statSync(root).dev ? tmpdir() : dirname(guard)
    stage = mkdtempSync(join(scratch, 'jsk-stage-'))
    const result = additions.length ? await install(plan, additions, inspect, stage) : reuse
    if (configure) {
      check(isDeepStrictEqual(plan.workflow, result.workflow), 'PREVIEW_CHANGED', '项目约定发生变化，请重新预览')
      result.written = publishSetup(root, plan.workflow, stage)
    }
    return result
  } finally {
    mutex.close()
    if (stage) rmSync(stage, {recursive: true, force: true})
  }
}
