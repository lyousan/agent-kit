#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

function probe(command, args, cwd) {
  return spawnSync(command, args, {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
  })
}

function probeStatus(result) {
  if (result.error?.code === 'ENOENT') return 'missing'
  return result.status === 0 ? 'ok' : 'failed'
}

function git(cwd, ...args) {
  const result = probe('git', ['-c', 'core.fsmonitor=false', ...args], cwd)
  return result.status === 0 ? result.stdout : null
}

function quote(value) {
  return /^[\w./:@+-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'"
}

function directories(parent, issues) {
  try {
    const entries = readdirSync(parent, { withFileTypes: true })
    const canonical = hostPath(parent)
    return entries.filter(d => d.isDirectory()).map(d => join(canonical, d.name))
  } catch (error) {
    if (error.code !== 'ENOENT') issues.push({ paths: [parent], code: error.code })
    return []
  }
}

const tmp = realpathSync('/tmp')

function hostPath(path) {
  // Compose 标签和已打开的文件可能指向已删除的子路径。
  let parent = resolve(path.replace(/^\/host_mnt\//, '/'))
  const missing = []
  while (parent !== dirname(parent)) {
    try {
      return join(realpathSync.native(parent), ...missing)
    } catch {
      missing.unshift(basename(parent))
      parent = dirname(parent)
    }
  }
  return join(parent, ...missing)
}

function within(path, parent) {
  return path === parent || path.startsWith(parent === '/' ? '/' : parent + '/')
}

function overlaps(a, b) {
  return within(a, b) || within(b, a)
}

function readOrca(coverage) {
  const result = probe(process.env.ORCA_CLI_COMMAND || 'orca', ['worktree', 'ps', '--json'])
  coverage.orca = probeStatus(result)
  if (coverage.orca !== 'ok') return null
  const json = JSON.parse(result.stdout)
  const data = json.result ?? json
  const trees = data.worktrees ?? data
  if (!Array.isArray(trees)) throw new Error('Orca 清单格式异常，请核对 worktree ps')
  const hosts = data.hostScope?.hostIds ?? []
  const omitted = new Set(data.hostScope?.omittedHostIds ?? [])
  for (const host of hosts) {
    if (host !== 'local') omitted.add(host)
  }
  const local = new Map()
  for (const tree of trees) {
    const host = tree.hostId ?? tree.identity?.executionHostId ?? 'local'
    if (host !== 'local') {
      omitted.add(host)
      continue
    }
    if (tree.workspaceKind !== 'git' || !tree.path || !isAbsolute(tree.path)) continue
    const path = hostPath(tree.path)
    local.set(path, local.has(path) ? { ambiguous: true } : tree)
  }
  if (data.truncated || omitted.has('local') || (hosts.length && !hosts.includes('local'))) coverage.orca = 'partial'
  coverage.omittedHosts = [...omitted].sort()
  return local
}

const inactive = new Set(['done', 'idle', 'error', 'failed', 'stopped', 'cancelled', 'canceled', 'completed'])

export function classifyWorktree(tree, orca, references = []) {
  const reasons = []
  if (tree.main || orca?.isMainWorktree) reasons.push('主树')
  if (tree.current) reasons.push('当前树')
  if (tree.locked) reasons.push('Git 已锁定')
  if (tree.operation) reasons.push('Git 操作进行中 ' + tree.operation)
  if (tree.isBase) reasons.push('基线分支')
  if (tree.dirty == null || tree.merged == null) reasons.push(tree.baseError || 'Git 状态或基线未核实')
  if (tree.unverified) reasons.push(tree.unverified)
  if (orca?.ambiguous) reasons.push('Orca 同路径有多条登记')
  if (tree.dirty > 0) reasons.push('dirty=' + tree.dirty)
  if (orca?.childWorktreeIds?.length) reasons.push('有子树')
  if (orca?.liveTerminalCount > 0) reasons.push('活跃终端')
  if (orca?.agents?.some(a => !inactive.has(a.state ?? a.status))) reasons.push('活跃 Agent')
  if (orca?.isPinned) reasons.push('已固定')
  if (tree.merged === false && !tree.contains?.length) reasons.push('孤立提交')
  const hits = references.filter(ref => overlaps(ref.path, tree.path))
  const running = hits.filter(ref => ref.running)
  if (running.length) reasons.push('运行中容器 ' + [...new Set(running.map(r => r.name))].join(', '))
  if (reasons.length) return { tier: 'BLOCKED', reasons }

  if (!tree.merged) reasons.push('未合入，亦见于 ' + tree.contains.join(', '))
  if (hits.length) reasons.push('已停止容器 ' + [...new Set(hits.map(r => r.name))].join(', '))
  const tier = reasons.length ? 'TIER2' : 'TIER1'
  if (tree.merged) reasons.push('已合入 ' + tree.base)
  const command = orca
    ? 'orca worktree rm --worktree ' + quote('path:' + (orca.path || tree.path)) + ' --delete-branch' + (tree.archive ? ' --run-hooks' : '')
    : 'git worktree remove -- ' + quote(tree.path)
  return { tier, reasons, command }
}

function listTrees(cwd) {
  const raw = git(cwd, 'worktree', 'list', '--porcelain', '-z')
  if (!raw) return []
  return raw.split('\0\0').filter(Boolean).map((record, index) => {
    const fields = record.split('\0')
    const branch = fields.find(f => f.startsWith('branch refs/heads/'))
    return {
      path: hostPath(fields[0].slice('worktree '.length)), main: index === 0,
      branch: branch?.slice('branch refs/heads/'.length) ?? null,
      head: fields.find(f => f.startsWith('HEAD '))?.slice(5),
      locked: fields.some(f => /^locked( |$)/.test(f))
    }
  })
}

function repositories(root, orca, all) {
  const repos = []
  const seen = new Set()
  const paths = all && orca ? [root, ...orca.keys()] : [root]
  for (const path of paths) {
    if (seen.has(path)) continue
    const trees = listTrees(path)
    if (!trees.length) {
      if (all && orca?.size) continue
      throw new Error('无法读取 Git worktree 清单 ' + path)
    }
    for (const tree of trees) seen.add(tree.path)
    repos.push(trees)
  }
  return repos
}

function workspaceParents(trees) {
  const parents = new Set([hostPath(join(homedir(), 'orca/workspaces', basename(trees[0].path)))])
  for (const tree of trees) {
    const parent = dirname(tree.path)
    if (dirname(parent).endsWith('/orca/workspaces') && !basename(parent).startsWith('.')) parents.add(parent)
  }
  return [...parents]
}

function resolveBase(main, requested) {
  const refs = requested ? [requested] : [
    'refs/remotes/origin/main', 'refs/heads/main', 'refs/remotes/origin/master', 'refs/heads/master'
  ]
  for (const ref of refs) {
    // 同名 tag 和分支会让 rev-parse 发出警告却仍返回成功。
    const result = probe('git', ['-c', 'core.warnAmbiguousRefs=true', 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], main)
    if (result.status !== 0) continue
    if (result.stderr.trim()) return { base: ref, baseError: '基线有歧义或警告，请指定完整引用 ' + ref }
    const full = requested ? git(main, 'rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', ref)?.trim() : ref
    if (full == null) return { base: ref, baseError: '基线引用未核实' }
    const baseBranch = full.match(/^refs\/(?:heads|remotes\/[^/]+)\/(.+)$/)?.[1]
    return { base: ref, baseSha: result.stdout.trim(), baseBranch }
  }
  return { base: requested, baseError: '基线未核实' }
}

const operationMarkers = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_START']

function gitState(path) {
  const gitDir = git(path, 'rev-parse', '--absolute-git-dir')?.trim()
  if (!gitDir) return { dirty: null }
  const operation = operationMarkers.find(marker => existsSync(join(gitDir, marker)))
  let rebasingBranch
  if (operation?.startsWith('rebase-')) {
    // rebase 暂停时 HEAD 已分离，原分支仍在使用。
    const original = join(gitDir, operation, 'head-name')
    if (existsSync(original)) rebasingBranch = readFileSync(original, 'utf8').trim().replace(/^refs\/heads\//, '')
  }
  const changes = git(path, 'status', '--porcelain', '-z', '--ignore-submodules=none', '--untracked-files=normal')
  return { dirty: changes === null ? null : changes.split('\0').length - 1, operation, rebasingBranch }
}

function inspectRepo(trees, root, requested, orca, references, coverage) {
  const main = trees[0].path
  const { base, baseSha, baseBranch, baseError } = resolveBase(main, requested)
  const config = join(main, 'orca.yaml')
  const archive = existsSync(config) && /^\s*archive\s*:/m.test(readFileSync(config, 'utf8'))
  const checked = new Set(trees.map(t => t.branch))
  const unverified = []
  if (['partial', 'failed'].includes(coverage.orca)) unverified.push('Orca 托管状态未核实')
  if (coverage.docker === 'failed') unverified.push('Docker 挂载未核实')
  const worktrees = trees.map(tree => {
    const state = gitState(tree.path)
    if (state.rebasingBranch) checked.add(state.rebasingBranch)
    const current = within(root, tree.path) || within(process.cwd(), tree.path)
    const isBase = !!baseBranch && tree.branch === baseBranch
    const facts = { ...tree, ...state, base, baseError, isBase, current, archive, unverified: unverified.join('、') }
    if (tree.head && baseSha) {
      const { status } = probe('git', ['merge-base', '--is-ancestor', tree.head, baseSha], main)
      if (status === 0) facts.merged = true
      if (status === 1) {
        facts.merged = false
        const branches = git(main, 'for-each-ref', '--contains=' + tree.head, '--format=%(refname)', 'refs/heads', 'refs/remotes')
        facts.contains = branches?.split('\n').filter(b => b && b !== 'refs/heads/' + tree.branch)
      }
    }
    const meta = orca?.get(tree.path)
    return { ...facts, managed: !!meta, comment: meta?.comment, ...classifyWorktree(facts, meta, references) }
  })

  const excluded = new Set(['main', 'master', baseBranch])
  const merged = baseSha && git(main, 'for-each-ref', '--merged=' + baseSha, '--format=%(refname:lstrip=2)', 'refs/heads')
  const branches = (merged || '').split('\n').filter(b => b && !checked.has(b) && !excluded.has(b))
    .map(branch => ({ repo: main, branch, command: 'git -C ' + quote(main) + ' branch -d -- ' + quote(branch) }))

  const leftovers = workspaceParents(trees).flatMap(parent => directories(parent, coverage.issues)).filter(path =>
    !trees.some(t => overlaps(path, t.path)) && !orca?.has(path) && !existsSync(join(path, '.git')))
  return { worktrees, branches, leftovers }
}

const projectKey = 'com.docker.compose.project'

function containerInfo(container) {
  const labels = container.Config?.Labels ?? {}
  const workingDir = labels[projectKey + '.working_dir']
  const files = labels[projectKey + '.config_files']?.split(',') ?? []
  const mounts = container.Mounts ?? []
  const paths = [...mounts.filter(m => m.Type === 'bind').map(m => m.Source), workingDir, ...files]
    .filter(p => p && isAbsolute(p)).map(hostPath)
  return {
    name: container.Name?.replace(/^\//, '') || container.Id, project: labels[projectKey],
    status: container.State.Status, running: container.State.Running || container.State.Status === 'running',
    workingDir: workingDir && isAbsolute(workingDir) ? hostPath(workingDir) : null, paths,
    volumes: mounts.filter(m => m.Type === 'volume').map(m => m.Name)
  }
}

export function analyzeDocker(containers, volumes, missing = new Set(), scope = null) {
  const entries = containers.map(containerInfo)
  const references = entries.flatMap(({ name, running, paths }) => paths.map(path => ({ name, running, path })))
  const mounted = new Set(entries.flatMap(c => c.volumes))
  const projects = new Set(entries.map(c => c.project))
  const candidates = []
  for (const c of entries) {
    if (scope && !c.paths.some(p => scope.some(dir => within(p, dir)))) continue
    if (c.running || !c.project || !missing.has(c.workingDir)) continue
    const peers = entries.filter(other => other.project === c.project)
    if (!peers.every(p => !p.running && p.status === c.status && missing.has(p.workingDir))) continue
    if (c.status === 'created') {
      candidates.push({ name: c.name, tier: 'TIER1', reason: 'Created 孤儿', command: 'docker rm ' + quote(c.name) })
    }
    if (c.status === 'exited') {
      candidates.push({ name: c.name, tier: 'TIER2', reason: 'Exited，工作目录已丢失 ' + c.project, command: 'docker rm ' + quote(c.name) })
    }
  }
  let protectedVolumes = 0
  for (const { Name, Labels } of volumes) {
    const project = typeof Labels === 'string'
      ? Labels.match(/(?:^|,)com\.docker\.compose\.project=([^,]+)/)?.[1] : Labels?.[projectKey]
    const anonymous = typeof Labels === 'string'
      ? /(?:^|,)com\.docker\.volume\.anonymous=/.test(Labels) : Labels?.['com.docker.volume.anonymous'] != null
    if (mounted.has(Name) || (project && projects.has(project))) {
      protectedVolumes++
    } else if (project && !anonymous && !scope) {
      candidates.push({ name: Name, tier: 'TIER2', reason: '死栈命名卷 ' + project, command: 'docker volume rm ' + quote(Name) })
    }
  }
  return { references, candidates, protectedVolumes }
}

function readDocker(scope, coverage) {
  const ps = probe('docker', ['ps', '-aq'])
  coverage.docker = probeStatus(ps)
  if (coverage.docker !== 'ok') return null
  const ids = ps.stdout.split(/\s+/).filter(Boolean)
  const inspect = ids.length ? probe('docker', ['inspect', ...ids]) : { status: 0, stdout: '[]' }
  const containers = inspect.status === 0 && inspect.stdout.trim() ? JSON.parse(inspect.stdout) : []
  if (!Array.isArray(containers) || containers.length !== ids.length) {
    coverage.docker = 'failed'
    return null
  }
  const rows = probe('docker', ['volume', 'ls', '--format', '{{json .}}'])
  const volumes = rows.status === 0 ? rows.stdout.split('\n').filter(Boolean).map(JSON.parse) : []
  const missing = new Set()
  for (const container of containers) {
    const dir = container.Config?.Labels?.[projectKey + '.working_dir']
    if (!dir || !isAbsolute(dir)) continue
    const path = hostPath(dir)
    try {
      if (!statSync(path, { throwIfNoEntry: false })) missing.add(path)
    } catch (error) {
      coverage.issues.push({ paths: [path], code: error.code })
    }
  }
  const docker = analyzeDocker(containers, volumes, missing, scope)
  if (rows.status !== 0) {
    coverage.docker = 'partial'
    docker.protectedVolumes = null
  }
  return docker
}

export function analyzeTempDirs(dirs, openFiles, references = [], dockerFailed = false) {
  return dirs.map(dir => {
    const reasons = []
    if (dockerFailed) reasons.push('Docker 挂载未核实')
    if (!openFiles) reasons.push('lsof 未核实')
    else if (openFiles.some(file => within(file, dir.path))) reasons.push('打开的文件或目录')
    for (const ref of references) {
      if (overlaps(dir.path, ref.path)) reasons.push(ref.name)
    }
    return { ...dir, tier: reasons.length ? 'BLOCKED' : 'TIER2', reasons: [...new Set(reasons)] }
  })
}

function readTemp(all, minMB, coverage) {
  const { issues } = coverage
  const dirs = directories(tmp, issues).filter(path => !/^(com\.apple\.|\.|launchd\.|systemd-private-)/.test(basename(path)))
  if (all) {
    const data = process.env.ORCA_USER_DATA_PATH || join(homedir(), 'Library/Application Support/orca')
    for (const name of ['agy-sessions', 'chat-scratch']) dirs.push(...directories(join(data, name), issues))
  }
  // shortcut: du -sk 的目录统计可能重复计算 APFS CoW 共享块，不能当作实际可回收空间。
  const large = []
  let measured = 0
  for (let i = 0; i < dirs.length; i += 100) {
    const batch = dirs.slice(i, i + 100)
    const result = probe('du', ['-sk', ...batch])
    const pending = new Set(batch)
    for (const line of (result.stdout || '').split('\n')) {
      const [kb, path] = line.split(/\t(.+)/)
      if (!/^\d+$/.test(kb) || !pending.delete(path)) continue
      measured++
      const mb = Number(kb) * 1024 / 1e6
      if (mb >= minMB) large.push({ path, mb })
    }
    if (result.status !== 0 || pending.size) {
      const code = result.error ? 'du ' + result.error.code : (result.status ? 'du exit ' + result.status : 'du 缺少结果')
      issues.push({ code, paths: [...pending], detail: result.stderr?.trim().split('\n')[0] })
      if (result.error?.code === 'ENOENT') break
    }
  }
  coverage.directories = 'ok'
  if (issues.length) coverage.directories = measured ? 'partial' : 'failed'
  return large.sort((a, b) => b.mb - a.mb)
}

export function auditWorkspace({ root = process.cwd(), base, all = false, minMB = 100 } = {}) {
  root = realpathSync(root)
  const coverage = { omittedHosts: [], issues: [] }
  const orca = readOrca(coverage)
  const repos = repositories(root, orca, all)
  const paths = repos.flat().map(t => t.path)
  // 已删树只在旧栈的 Compose 标签中留下路径，仍要覆盖仓库的 Orca 父目录。
  const docker = readDocker(all ? null : [...paths, ...workspaceParents(repos[0])], coverage)
  const references = docker?.references ?? []
  const reports = repos.map(trees => inspectRepo(trees, root, base, orca, references, coverage))
  const worktrees = reports.flatMap(r => r.worktrees)
  const protectedPaths = new Set(paths)
  for (const [path, meta] of orca ?? []) {
    if (all && !protectedPaths.has(path)) {
      worktrees.push({ path, branch: meta.branch, managed: true, tier: 'BLOCKED', reasons: ['Git 未登记或工作树不可读'] })
    }
    protectedPaths.add(path)
  }
  if (process.env.ORCA_CHAT_SCRATCH_DIR) protectedPaths.add(hostPath(process.env.ORCA_CHAT_SCRATCH_DIR))
  const occupied = [...references, ...Array.from(protectedPaths, path => ({ path, name: '工作区或当前会话' }))]
  const dirs = readTemp(all, minMB, coverage)
  // shortcut: lsof 仅覆盖当前用户可见的句柄，执行前仍需核对目录归属与活动会话。
  const lsof = probe('lsof', ['-nP', '-F', 'n'])
  coverage.lsof = probeStatus(lsof)
  let open = null
  if (lsof.status === 0) {
    const names = new Set(lsof.stdout.split('\n').filter(s => s.startsWith('n/')))
    open = Array.from(names, name => hostPath(name.slice(1)))
    open.push(hostPath(process.cwd()))
  }
  const leftovers = reports.flatMap(r => r.leftovers).map(path => ({ path }))
  const dockerFailed = coverage.docker === 'failed'
  return {
    all, orca: !!orca, coverage, worktrees,
    branches: reports.flatMap(r => r.branches), leftovers: analyzeTempDirs(leftovers, open, occupied, dockerFailed),
    docker: docker && { candidates: docker.candidates, protectedVolumes: docker.protectedVolumes },
    tempDirs: analyzeTempDirs(dirs, open, occupied, dockerFailed)
  }
}

export function formatMarkdown(report) {
  const lines = ['## 工作区只读盘点 · ' + (report.all ? '整机' : '当前仓库'), '']
  const { coverage } = report
  if (coverage) {
    const labels = { ok: '已检查', missing: '工具缺失', failed: '检查失败', partial: '部分完成' }
    lines.push(['Orca ' + labels[coverage.orca], 'Docker ' + labels[coverage.docker],
      'lsof ' + labels[coverage.lsof], '目录扫描 ' + labels[coverage.directories]].join(' · '))
    if (coverage.docker === 'partial') lines.push('Docker 卷查询失败，已核对容器挂载。')
    if (report.all && coverage.omittedHosts.length) lines.push('Orca 未覆盖主机 ' + coverage.omittedHosts.join('、'))
    for (const { code, paths, detail } of coverage.issues) {
      const more = paths.length > 3 ? ' 等 ' + paths.length + ' 项' : ''
      lines.push([code, paths.slice(0, 3).join('、') + more, detail].filter(Boolean).join(' · '))
    }
  }
  lines.push('', '| 分级 | 对象 | 依据 | 确认后执行 |', '| --- | --- | --- | --- |')
  function row(tier, target, reason, command) {
    const cells = [tier, target, reason, command].map(value => {
      if (!value) return '—'
      const fence = '`'.repeat(1 + Math.max(0, ...(value.match(/`+/g) || []).map(s => s.length)))
      return fence + value.replaceAll('|', '\\|').replaceAll('\n', '\\n') + fence
    })
    lines.push('| ' + cells.join(' | ') + ' |')
  }
  for (const t of report.worktrees) row(t.tier, t.path + ' (' + (t.branch || 'detached') + ')', t.reasons.join('、'), t.command)
  for (const b of report.branches) row('TIER1', b.branch, '已合入且未检出 · ' + b.repo, b.command)
  for (const d of report.leftovers) row(d.tier, d.path, '未注册目录 · ' + (d.reasons.join('、') || '核对归属'))
  for (const c of report.docker?.candidates ?? []) row(c.tier, c.name, c.reason, c.command)
  for (const d of report.tempDirs) row(d.tier, d.path, d.mb.toFixed(1) + ' MB · ' + (d.reasons.join('、') || '核对用途'))
  if (report.docker?.protectedVolumes != null) lines.push('', 'Docker 受保护卷（全局）' + report.docker.protectedVolumes + ' 个')
  return lines.join('\n')
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      root: { type: 'string' }, base: { type: 'string' }, all: { type: 'boolean' },
      'min-mb': { type: 'string', default: '100' }, json: { type: 'boolean' }
    } })
    const minMB = Number(values['min-mb'])
    if (!Number.isFinite(minMB) || minMB < 0 || !values['min-mb'].trim()) throw new Error('--min-mb 需要非负数')
    const report = auditWorkspace({ ...values, minMB })
    console.log(values.json ? JSON.stringify(report, null, 2) : formatMarkdown(report))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
