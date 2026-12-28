import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

export function digest(content) {
  return createHash('sha256').update(content).digest('hex')
}

export function check(condition, code, message, details = {}) {
  if (!condition) throw Object.assign(new Error(message), { code, details })
}

export function projectAt(path = '.') {
  const cwd = realpathSync(path)
  check(statSync(cwd).isDirectory(), 'INVALID_ROOT', cwd)
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel',
    '--git-common-dir', '--absolute-git-dir'], { cwd, encoding: 'utf8' })
  if (git.status === 0) {
    const [root, common, gitDir] = git.stdout.trimEnd().split('\n').map(p => realpathSync(p))
    return { root, gitDir, project: common, storage: join(common, 'jsk') }
  }
  for (let p = cwd; ; p = dirname(p)) {
    check(!existsSync(join(p, '.git')), 'GIT_ROOT_UNKNOWN', '无法确认 Git 项目根，请检查 Git 和工作树')
    if (p === dirname(p)) break
  }
  return { root: cwd, project: cwd, storage: join(cwd, '.jsk', 'runtime') }
}

export function readTask(project, file, expectedBytes) {
  check(file, 'MISSING_TASK', '请指定 --task <文件>')
  const path = realpathSync(resolve(project.root, file))
  const name = relative(project.root, path)
  check(name !== '..' && !name.startsWith('..' + sep), 'OUTSIDE_PROJECT', path)
  return parseTask(project, name, expectedBytes ?? readFileSync(path))
}

export function parseTask(project, name, bytes) {
  const lines = bytes.toString('utf8').split(/\r?\n/)
  const pending = []
  const criteria = []
  const fields = {}
  let inComments = false
  let approval
  let fence
  for (const line of lines) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1]
    if (fence) {
      if (marker?.startsWith(fence)) fence = null
      continue
    }
    if (marker) {
      fence = marker
      continue
    }
    if (/^##\s+Comments\s*$/i.test(line)) {
      inComments = true
      continue
    }
    if (inComments) {
      if (/^##?\s+/.test(line)) break
      // Match an explicit conclusion, never a mention in prose or a quoted example.
      if (/^(?:\d{4}-\d{2}-\d{2} · .+ · )?项目验收通过$/.test(line.trim())) approval = line.trim()
      continue
    }
    const title = line.match(/^#\s+(.+)/)
    if (title) fields.title ??= title[1].trim()
    const field = line.match(/^\s*(?:\*\*)?(What to build|Blocked by|Status)(?:\*\*)?:(?:\*\*)?\s*(.*)$/i)
    if (field) fields[field[1].toLowerCase()] = field[2].trim()
    if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(line)) criteria.push(line)
  }
  const task = {
    file: name, ref: JSON.stringify([project.project, name]), version: digest(bytes),
    title: fields.title, goal: fields['what to build'], status: fields.status,
    blockedBy: fields['blocked by'], criteria, pending, approval
  }
  for (const key of ['title', 'goal', 'status', 'blockedBy', 'criteria']) {
    if (!task[key]?.length) pending.push(key)
  }
  return task
}
