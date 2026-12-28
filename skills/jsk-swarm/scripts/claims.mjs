import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { check } from './project.mjs'
import { inside } from './skill-files.mjs'

// Use the same conservative comparison across worktrees, including future files.
function key(name) {
  return name.normalize('NFC').toUpperCase()
}

function branchAt(root) {
  const result = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], {cwd: root, encoding: 'utf8'})
  if (result.status === 1) return null // Detached HEAD has no shared branch ref.
  const branch = result.stdout?.trimEnd()
  check(result.status === 0 && branch.startsWith('refs/heads/'), 'UNKNOWN_BRANCH', '请核对工作树分支 ' + root)
  return branch
}

function validPath(path) {
  return !isAbsolute(path) && !/[*?]/.test(path) &&
    !path.split(sep).some(part => part === '..' || key(part) === '.GIT')
}

function targetAt(root, path) {
  const message = '请核对仓内修改路径 ' + path
  check(validPath(path), 'AMBIGUOUS_TARGET', message)
  const absolute = resolve(root, path)
  let existing = absolute
  try {
    // Stop at a dangling link too. A missing suffix is safe only below a known directory.
    while (!lstatSync(existing, {throwIfNoEntry: false})) {
      check(existing !== root, 'AMBIGUOUS_TARGET', message)
      existing = dirname(existing)
    }
    const real = realpathSync.native(existing)
    const info = statSync(real)
    check(info.isDirectory() || (existing === absolute && info.isFile() && info.nlink === 1),
      'AMBIGUOUS_TARGET', message + '，请检查文件类型、硬链接及父目录')
    const target = join(real, relative(existing, absolute))
    const name = relative(root, target) || '.'
    check(inside(root, target) && validPath(name), 'AMBIGUOUS_TARGET', message + '，链接越界或指向 Git 目录')
    return name
  } catch (error) {
    if (error.code === 'AMBIGUOUS_TARGET') throw error
    check(false, 'AMBIGUOUS_TARGET', message + '，无法解析路径或链接 ' + error.code)
  }
}

export function writeScope(project, paths, coordinate, publication) {
  if (publication) {
    check(!paths && !coordinate, 'INVALID_SCOPE', 'GitHub 规格发布只占用远端目标')
    return {gitDir: project.gitDir, targets: [], publication}
  }
  if (coordinate) {
    check(project.gitDir && !paths && /^[1-9]\d*$/.test(coordinate) && Number.isSafeInteger(Number(coordinate)),
      'INVALID_COORDINATOR', '请在 Git 工作树指定 --coordinate 正整数并发上限，协调者单独申请修改权')
    return {gitDir: project.gitDir, targets: [], limit: Number(coordinate)}
  }
  if (!project.gitDir && !paths) return
  const branch = project.gitDir ? branchAt(project.root) : null
  const targets = (paths || ['.']).map(path => ({path, target: targetAt(project.root, path)}))
  return {gitDir: project.gitDir, branch, targets}
}

export function verifyScope(project, run, observed) {
  if (!run.write) return
  const paths = run.write.limit || run.write.publication ? undefined : run.write.targets.map(item => item.path)
  const current = observed ?? writeScope(project, paths, run.write.limit, run.write.publication)
  check(JSON.stringify(current) === JSON.stringify(run.write), 'CLAIM_CHANGED',
    '工作树、分支或修改目标已变化，保留原占用，请停写核对', {expected: run.write, current})
}

export function claims(db) {
  const rows = db.prepare(`SELECT id, root, json_extract(state, '$.task.file') AS file,
    json_extract(state, '$.task.github') AS github, json_extract(state, '$.owner') AS owner,
    json_extract(state, '$.state') AS state, json_extract(state, '$.write') AS scope,
    json_extract(state, '$.dispatches') AS dispatches, json_extract(state, '$.published') AS published
    FROM runs WHERE held=1 ORDER BY id`).all()
  return rows.flatMap(({scope, dispatches, published, ...row}) => {
    const claims = [{...row, write: JSON.parse(scope), published: JSON.parse(published) || undefined}]
    for (const item of JSON.parse(dispatches) || []) {
      if (['cancelled', 'closed'].includes(item.state)) continue
      claims.push({...row, file: item.ticket?.file || row.file, root: item.root, owner: item.owner, dispatch: item.id,
        step: item.step, phase: item.state, write: item.write})
    }
    return claims
  })
}

function pathsFor(root, file, github, write) {
  // Unscoped and pre-v0.2 writers reserve the whole repository.
  if (!write) return ['.']
  if (write.publication) return []
  const paths = new Set()
  if (!github && file) paths.add(file) // The ticket itself can receive a checkpoint comment.
  for (const {path, target} of write.targets) {
    paths.add(relative(root, resolve(root, path)) || '.')
    paths.add(target)
  }
  return [...paths]
}

function overlaps(left, right) {
  const a = key(left)
  const b = key(right)
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep)
}

export function publicationConflict(held, targets) {
  if (!targets?.length) return
  const requested = new Set(targets)
  for (const row of held) {
    const occupied = [...(row.write?.publication || []), ...(row.published || [])]
    if (row.github) occupied.push(row.file)
    const target = occupied.find(item => requested.has(item))
    if (target) return {run: row.id, resource: 'publication', target}
  }
}

export function occupancy(project, file, held, github, write) {
  function busy(row, resource, details) {
    const code = row.state === 'paused' ? 'PAUSED' : 'OCCUPIED'
    return {code, run: row.id, resource, ...details}
  }
  const ticket = file && held.find(row => Boolean(row.github) === Boolean(github) && key(row.file) === key(file))
  if (ticket) return busy(ticket, 'ticket')
  const conflict = publicationConflict(held, github ? [file] : write?.publication)
  if (conflict) return {code: 'OCCUPIED', ...conflict}
  const tree = held.find(row => row.root === project.root || (project.gitDir && row.write?.gitDir === project.gitDir))
  if (tree) return busy(tree, 'worktree')
  const branch = write?.branch
  const shared = branch && held.find(row => row.write?.branch && key(row.write.branch) === key(branch))
  if (shared) return busy(shared, 'branch', {target: branch})
  const requested = pathsFor(project.root, file, github, write)
  for (const row of held) {
    for (const occupied of pathsFor(row.root, row.file, row.github, row.write)) {
      for (const target of requested) {
        // A worktree's default scope ends at a nested worktree boundary.
        // Explicit paths into the nested tree can still reach the same file.
        const separateTrees = (target === '.' && inside(project.root, row.root)) ||
          (occupied === '.' && inside(row.root, project.root))
        const sameLocation = !separateTrees && overlaps(join(project.root, target), join(row.root, occupied))
        if (sameLocation || !row.write) return busy(row, 'path', {target, occupied})
      }
    }
  }
}
