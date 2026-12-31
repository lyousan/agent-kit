import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzeDocker, analyzeTempDirs, classifyWorktree, formatMarkdown } from '../skills/jsk-tidy-workspace/scripts/audit-workspace.mjs'

const script = fileURLToPath(new URL('../skills/jsk-tidy-workspace/scripts/audit-workspace.mjs', import.meta.url))
const clean = { path: '/repo/tree', base: 'main', merged: true, dirty: 0 }

test('each blocker independently suppresses removal, including active vs historical agents', () => {
  const cases = [
    [{ main: true }], [{ current: true }], [{ dirty: 1 }], [{ dirty: null }], [{ locked: true }],
    [{ merged: null }], [{ merged: false, contains: [] }],
    [{}, { childWorktreeIds: ['child'] }], [{}, { liveTerminalCount: 1 }],
    [{}, { agents: [{ state: 'done' }, { state: 'working' }] }], [{}, { isPinned: true }],
    [{}, null, [{ name: 'app', path: '/repo/tree/src', running: true }]]
  ]
  for (const [facts, meta, references] of cases) {
    const result = classifyWorktree({ ...clean, ...facts }, meta, references)
    assert.equal(result.tier, 'BLOCKED', JSON.stringify([facts, meta, references]))
    assert.equal(result.command, undefined)
  }
  const agents = ['done', 'idle', 'error', 'failed', 'stopped', 'cancelled'].map(state => ({ state }))
  assert.equal(classifyWorktree(clean, { agents }).tier, 'TIER1')
  assert.equal(classifyWorktree(clean, null, [{ path: '/repo/tree2', running: true }]).tier, 'TIER1')
})

function container(name, status, project, dir, mounts = [], files) {
  return {
    Name: '/' + name, State: { Status: status, Running: status === 'running' }, Mounts: mounts,
    Config: { Labels: {
      'com.docker.compose.project': project,
      'com.docker.compose.project.working_dir': dir,
      'com.docker.compose.project.config_files': files
    } }
  }
}

test('protects mounted and stopped stack volumes, limits dead stacks to missing directories', () => {
  const containers = [
    container('unused', 'created', 'abandoned', '/gone'),
    container('old-app', 'exited', 'old', '/gone'),
    container('sleep', 'exited', 'dev', '/repo/tree', [{ Type: 'volume', Name: 'attached' }]),
    container('web', 'running', 'ui', '/app'),
    container('worker', 'exited', 'ui', '/gone'),
    container('new', 'created', 'ui', '/app')
  ]
  const volumes = [
    { Name: 'attached', Labels: 'com.docker.compose.project=other' },
    { Name: 'db', Labels: 'com.docker.compose.project=dev' },
    { Name: 'cache', Labels: { 'com.docker.compose.project': 'ui' } },
    { Name: 'orphan', Labels: 'x=y,com.docker.compose.project=gone,foo=bar' },
    { Name: 'anonymous', Labels: 'com.docker.compose.project=gone,com.docker.volume.anonymous=' },
    { Name: 'unknown', Labels: '' }
  ]
  const docker = analyzeDocker(containers, volumes, new Set(['/gone']))
  assert.equal(docker.protectedVolumes, 3)
  assert.deepEqual(docker.candidates.map(c => [c.tier, c.command]), [
    ['TIER1', 'docker rm unused'], ['TIER2', 'docker rm old-app'], ['TIER2', 'docker volume rm orphan']
  ])
  assert.equal(classifyWorktree(clean, null, docker.references).tier, 'TIER2')
  assert.deepEqual(analyzeDocker(containers, volumes, new Set(['/gone']), ['/repo/tree']).candidates, [])
})

test('a matching Compose name cannot bring another checkout or its volumes into local scope', () => {
  const local = container('local', 'exited', 'web', '/current/web/old')
  const other = container('other', 'exited', 'web', '/other/web')
  const missing = new Set(['/current/web/old', '/other/web'])
  const scope = ['/current/web']
  const volume = { Name: 'web_db', Labels: 'com.docker.compose.project=web' }
  assert.deepEqual(analyzeDocker([other], [], missing, scope).candidates, [])
  assert.deepEqual(analyzeDocker([local, other], [], missing, scope).candidates.map(c => c.name), ['local'])
  assert.deepEqual(analyzeDocker([], [volume], missing, scope).candidates, [])
  assert.equal(analyzeDocker([], [volume], missing).candidates[0].name, 'web_db')
})

test('Created containers need a missing working directory across the entire abandoned stack', () => {
  const containers = [
    container('staged', 'created', 'new', '/repo/tree'),
    container('standalone', 'created'),
    container('old', 'created', 'mixed', '/gone'),
    container('pending', 'created', 'mixed', '/live'),
    container('abandoned', 'created', 'lost', '/gone')
  ]
  const { candidates } = analyzeDocker(containers, [], new Set(['/gone']))
  assert.deepEqual(candidates.map(c => [c.name, c.tier]), [['abandoned', 'TIER1']])
})

test('bind sources, Compose files, open handles and directory boundaries protect temp paths', () => {
  const tmp = realpathSync('/tmp')
  const dirs = ['build', 'config', 'open', 'build-2'].map(name => ({ path: join(tmp, name), mb: 110 }))
  const containers = [
    container('app', 'running', 'demo', '/repo', [{ Type: 'bind', Source: '/tmp/build/source' }]),
    container('db', 'exited', 'dev', '/dev', [], '/dev/base.yml,/tmp/config/test.yml')
  ]
  const { references } = analyzeDocker(containers, [])
  assert.deepEqual(analyzeTempDirs(dirs, [join(tmp, 'open/file')], references).map(d => d.tier),
    ['BLOCKED', 'BLOCKED', 'BLOCKED', 'TIER2'])
  assert.equal(analyzeTempDirs(dirs, null)[3].tier, 'BLOCKED')
})

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-tidy-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const repo = join(home, 'sample')
  const parent = join(home, 'orca/workspaces/sample')
  const bin = join(home, 'bin')
  mkdirSync(bin)
  symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git'))
  git(home, 'init', '-b', 'main', repo)
  git(repo, 'commit', '--allow-empty', '-m', 'init')
  function tree(branch, path = join(parent, branch)) {
    git(repo, 'worktree', 'add', '-b', branch, path, 'main')
    return path
  }
  function tool(name, code) {
    const path = join(bin, name)
    writeFileSync(path, '#!' + process.execPath + '\n' + code, { mode: 0o755 })
    return path
  }
  const env = { ...process.env, HOME: home, PATH: bin, ORCA_CLI_COMMAND: 'missing', ORCA_USER_DATA_PATH: home }
  function cli(...args) {
    const result = spawnSync(process.execPath, [script, '--root', repo, ...args], { cwd: home, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    return result.stdout
  }
  const audit = (...args) => JSON.parse(cli('--json', ...args))
  return { home, repo, parent, env, tree, tool, audit, cli }
}

test('a clean break in a real interactive rebase and other ongoing Git operations block removal', t => {
  const { tree, audit, tool } = fixture(t)
  const path = tree('paused')
  git(path, 'commit', '--allow-empty', '-m', 'pending')
  git(path, 'tag', 'snapshot')
  const editor = tool('pause', [
    "const fs = require('node:fs')",
    'const file = process.argv[2]',
    "fs.writeFileSync(file, 'break\\n' + fs.readFileSync(file))"
  ].join('\n'))
  git(path, '-c', 'sequence.editor=' + editor, 'rebase', '-i', 'main')
  assert.equal(git(path, 'status', '--porcelain'), '')
  const markers = ['rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_START']
  for (const marker of markers) {
    const dir = tree('op-' + marker)
    const location = git(dir, 'rev-parse', '--git-path', marker)
    if (['rebase-apply', 'sequencer'].includes(marker)) mkdirSync(location)
    else writeFileSync(location, git(dir, 'rev-parse', 'HEAD') + '\n')
  }
  const report = audit('--base', 'refs/tags/snapshot')
  const linked = report.worktrees.filter(w => !w.main)
  assert.equal(linked.find(w => w.path === path).rebasingBranch, 'paused')
  assert.ok(!report.branches.some(b => b.branch === 'paused'))
  assert.equal(linked.length, markers.length + 1)
  for (const worktree of linked) {
    assert.equal(worktree.tier, 'BLOCKED', worktree.path)
    assert.equal(worktree.command, undefined)
    assert.ok(worktree.operation)
  }
})

test('ambiguous short refs cannot override branch defaults or put the selected base up for deletion', t => {
  const { repo, tree, audit } = fixture(t)
  const release = tree('release')
  tree('merged')
  git(release, 'commit', '--allow-empty', '-m', 'private')
  git(release, 'tag', 'main')
  git(repo, 'config', 'core.warnAmbiguousRefs', 'false')
  const byName = (report, name) => report.worktrees.find(w => w.branch === name)
  assert.deepEqual(byName(audit(), 'release').reasons, ['孤立提交'])
  const ambiguous = audit('--base', 'main')
  assert.ok(ambiguous.worktrees.every(w => w.tier === 'BLOCKED' && !w.command))
  assert.deepEqual(ambiguous.branches, [])
  assert.match(formatMarkdown(ambiguous), /歧义/)
  assert.equal(byName(audit('--base', 'refs/heads/main'), 'merged').tier, 'TIER1')
  assert.equal(byName(audit('--base', git(repo, 'rev-parse', 'HEAD')), 'merged').tier, 'TIER1')
  for (const ref of ['release', 'refs/heads/release', 'origin/release']) {
    if (ref === 'origin/release') git(release, 'update-ref', 'refs/remotes/origin/release', 'HEAD')
    const base = byName(audit('--base', ref), 'release')
    assert.equal(base.tier, 'BLOCKED')
    assert.equal(base.command, undefined)
  }
})

test('symlink aliases protect pinned trees, Docker mounts, missing Compose files and open scratch files', t => {
  const { home, env, tree, tool, audit } = fixture(t)
  const pinned = tree('pinned')
  const mounted = tree('mounted')
  const config = tree('config')
  const scratch = join(home, 'chat-scratch', 'in-use')
  mkdirSync(scratch, { recursive: true })
  const alias = join(home, 'alias')
  symlinkSync(home, alias)
  const viaAlias = path => path.replace(home, alias)
  env.ORCA_DATA = JSON.stringify({ worktrees: [{ workspaceKind: 'git', path: viaAlias(pinned), isPinned: true }] })
  env.ORCA_CLI_COMMAND = tool('orca', 'console.log(process.env.ORCA_DATA)')
  env.CONTAINERS = JSON.stringify([container('busy', 'running', 'web', home + '/other',
    [{ Type: 'bind', Source: viaAlias(mounted) }], join(viaAlias(config), 'removed', 'compose.yml'))])
  tool('docker', "if (process.argv[2] === 'ps') console.log('id'); if (process.argv[2] === 'inspect') console.log(process.env.CONTAINERS)")
  env.OPEN = join(viaAlias(scratch), 'file')
  tool('lsof', "console.log('n' + process.env.OPEN)")
  tool('du', "for (const d of process.argv.slice(3)) console.log((d.endsWith('/in-use') ? 200000 : 0) + '\\t' + d)")
  const report = audit('--all')
  assert.equal(report.worktrees.length, 4)
  assert.ok(report.worktrees.every(w => w.tier === 'BLOCKED' && !w.command))
  assert.deepEqual(report.worktrees.find(w => w.path === pinned).reasons, ['已固定'])
  for (const path of [mounted, config]) {
    assert.deepEqual(report.worktrees.find(w => w.path === path).reasons, ['运行中容器 busy'])
  }
  assert.deepEqual(report.tempDirs.find(d => d.path === scratch).reasons, ['打开的文件或目录'])
})

test('Orca host order cannot override local protection or pull remote paths into --all', t => {
  const { home, env, tree, tool, audit } = fixture(t)
  const path = tree('local')
  const local = { workspaceKind: 'git', path, hostId: 'local', isPinned: true }
  const remote = { workspaceKind: 'git', path, hostId: 'ssh:build' }
  const remoteOnly = { workspaceKind: 'git', path: join(home, 'remote'), identity: { executionHostId: 'ssh:build' } }
  env.ORCA_CLI_COMMAND = tool('orca', 'console.log(process.env.ORCA_DATA)')
  for (const worktrees of [[local, remote, remoteOnly], [remoteOnly, remote, local]]) {
    env.ORCA_DATA = JSON.stringify({ result: { worktrees, hostScope: { hostIds: ['local', 'ssh:build'], omittedHostIds: ['ssh:offline'] } } })
    const report = audit('--all')
    assert.equal(report.worktrees.length, 2)
    assert.equal(report.worktrees.find(w => w.path === path).tier, 'BLOCKED')
    assert.deepEqual(report.coverage.omittedHosts.sort(), ['ssh:build', 'ssh:offline'])
    assert.match(formatMarkdown(report), /ssh:offline/)
  }
  env.ORCA_DATA = JSON.stringify({ worktrees: [remote], hostScope: { hostIds: ['ssh:build'], omittedHostIds: ['local'] } })
  const partial = audit('--all')
  assert.equal(partial.coverage.orca, 'partial')
  assert.equal(partial.worktrees.find(w => w.path === path).tier, 'BLOCKED')
})

test('partial and failed disk scans keep measured rows and surface missing coverage in both formats', t => {
  const { home, tool, audit, cli } = fixture(t)
  for (const name of ['small', 'large', 'unreadable']) mkdirSync(join(home, 'chat-scratch', name), { recursive: true })
  tool('du', [
    'for (const dir of process.argv.slice(3)) {',
    "  if (dir.endsWith('/unreadable')) { process.exitCode = 1; continue }",
    "  const kb = dir.endsWith('/large') ? 97657 : 97656",
    "  console.log(kb + '\\t' + dir)",
    '}'
  ].join('\n'))
  const partial = audit('--all')
  assert.deepEqual(partial.tempDirs.map(d => d.path), [join(home, 'chat-scratch', 'large')])
  assert.equal(partial.coverage.directories, 'partial')
  assert.match(cli('--all'), /unreadable/)
  tool('du', 'process.exit(1)')
  const failed = audit('--all')
  assert.deepEqual(failed.tempDirs, [])
  assert.equal(failed.coverage.directories, 'failed')
  assert.match(formatMarkdown(failed), /目录扫描.*失败/)
  tool('du', "for (const dir of process.argv.slice(3)) console.log('0\\t' + dir)")
  assert.equal(audit('--all').coverage.directories, 'ok')
  writeFileSync(join(home, 'agy-sessions'), 'not a directory')
  const unreadable = audit('--all')
  assert.equal(unreadable.coverage.directories, 'partial')
  assert.match(formatMarkdown(unreadable), /ENOTDIR/)
})

test('CLI reports missing, failed and successful probes, including a separate volume query failure', t => {
  const { env, tree, tool, audit, cli } = fixture(t)
  tree('clean')
  const missing = audit()
  for (const key of ['orca', 'docker', 'lsof']) assert.equal(missing.coverage[key], 'missing')
  assert.match(cli(), /Orca.*缺失.*Docker.*缺失.*lsof.*缺失/)
  tool('docker', 'process.exit(1)')
  tool('lsof', 'process.exit(1)')
  const failed = audit()
  assert.equal(failed.coverage.docker, 'failed')
  assert.equal(failed.coverage.lsof, 'failed')
  assert.match(formatMarkdown(failed), /Docker.*失败/)
  assert.ok(failed.worktrees.every(w => !w.command))
  tool('docker', "if (process.argv[2] === 'ps') console.log('id'); else process.exit(1)")
  assert.equal(audit().coverage.docker, 'failed')
  tool('docker', "if (process.argv[2] === 'volume') process.exit(1)")
  const partial = audit()
  assert.equal(partial.coverage.docker, 'partial')
  assert.equal(partial.docker.protectedVolumes, null)
  assert.match(formatMarkdown(partial), /卷.*失败/)
  env.ORCA_CLI_COMMAND = tool('orca', "console.log('[]')")
  tool('docker', 'process.exit(0)')
  tool('lsof', "console.log('n/elsewhere')")
  const ok = audit()
  for (const key of ['orca', 'docker', 'lsof']) assert.equal(ok.coverage[key], 'ok')
  assert.equal(ok.docker.protectedVolumes, 0)
})

test('CLI falls back to Git and distinguishes isolated, remote and local history with real worktrees', t => {
  const { repo, parent, tree, audit } = fixture(t)
  git(repo, 'branch', 'release')
  git(repo, 'branch', 'master')
  git(repo, 'branch', 'done')
  const merged = tree('merged')
  const untracked = tree('dirty')
  writeFileSync(join(untracked, 'new'), 'dirty\n')
  for (const branch of ['isolated', 'published', 'ancestor']) {
    const path = tree(branch)
    git(path, 'commit', '--allow-empty', '-m', branch)
    if (branch === 'published') git(path, 'update-ref', 'refs/remotes/origin/published', 'HEAD')
    if (branch === 'ancestor') {
      git(path, 'branch', 'dependent')
      git(path, 'switch', 'dependent')
      git(path, 'commit', '--allow-empty', '-m', 'next')
      git(path, 'switch', 'ancestor')
    }
  }
  mkdirSync(join(parent, 'residue'))
  const report = audit('--base', 'release', '--min-mb', '999999')
  assert.equal(report.orca, false)
  assert.equal(report.docker, null)
  const byBranch = Object.fromEntries(report.worktrees.map(tree => [tree.branch, tree]))
  assert.equal(byBranch.main.tier, 'BLOCKED')
  assert.equal(byBranch.merged.tier, 'TIER1')
  assert.equal(byBranch.merged.command, 'git worktree remove -- ' + merged)
  assert.equal(byBranch.dirty.tier, 'BLOCKED')
  assert.deepEqual(byBranch.isolated.reasons, ['孤立提交'])
  assert.equal(byBranch.published.tier, 'TIER2')
  assert.equal(byBranch.ancestor.tier, 'TIER2')
  assert.deepEqual(report.branches.map(b => b.branch), ['done'])
  assert.deepEqual(report.leftovers.map(d => d.path), [join(parent, 'residue')])
  assert.equal(report.leftovers[0].tier, 'BLOCKED')
  assert.ok(formatMarkdown(report).includes(byBranch.merged.command))
  assert.ok(audit('--base', 'absent').worktrees.every(t => t.tier === 'BLOCKED'))
  assert.equal(audit('--root', merged).worktrees.find(t => t.path === merged).tier, 'BLOCKED')
})

test('default scope finds removed worktrees via Compose labels and protects occupied leftovers', t => {
  const { parent, env, tool, audit } = fixture(t)
  const residue = join(parent, 'unregistered')
  mkdirSync(residue, { recursive: true })
  env.CONTAINERS = JSON.stringify([
    container('old', 'exited', 'old-project', join(parent, 'deleted')),
    container('unrelated', 'exited', 'other-project', join(parent + '-other', 'deleted')),
    container('dev', 'running', 'dev-project', residue)
  ])
  tool('docker', [
    "if (process.argv[2] === 'ps') console.log('a b c')",
    "if (process.argv[2] === 'inspect') console.log(process.env.CONTAINERS)"
  ].join('\n'))
  tool('lsof', "console.log('n/elsewhere')")
  const report = audit()
  assert.deepEqual(report.docker.candidates.map(c => c.name), ['old'])
  assert.deepEqual(report.leftovers, [{ path: residue, tier: 'BLOCKED', reasons: ['dev'] }])
})

test('CLI probes Orca, Docker and lsof once, includes scratch and other Git repos only with --all', t => {
  const { home, repo, env, tree, tool, audit } = fixture(t)
  const path = tree('feature', join(home, "team's feature"))
  writeFileSync(join(repo, 'orca.yaml'), 'hooks:\n  archive: ./cleanup\n')
  const other = join(home, 'other')
  git(home, 'init', '-b', 'main', other)
  git(other, 'commit', '--allow-empty', '-m', 'other')
  const trees = [
    { workspaceKind: 'git', path, agents: [{ state: 'done' }] },
    { workspaceKind: 'git', path: other, isMainWorktree: true },
    { workspaceKind: 'git', path: join(home, 'stale') },
    { workspaceKind: 'folder', path: '/ignored' }
  ]
  const scratch = join(home, 'chat-scratch', 'large')
  const session = join(home, 'agy-sessions', 'large')
  for (const dir of [scratch, session]) mkdirSync(dir, { recursive: true })
  const record = "require('node:fs').appendFileSync('calls', process.argv.slice(2).join(' ') + '\\n')\n"
  env.ORCA_DATA = JSON.stringify({ result: { worktrees: trees } })
  env.ORCA_CLI_COMMAND = tool('custom-orca', record + 'console.log(process.env.ORCA_DATA)')
  env.CONTAINERS = JSON.stringify([container('build', 'exited', 'app', repo, [{ Type: 'bind', Source: session }])])
  tool('docker', record + [
    "if (process.argv[2] === 'ps') console.log('id')",
    "if (process.argv[2] === 'inspect') console.log(process.env.CONTAINERS)"
  ].join('\n'))
  tool('du', "for (const dir of process.argv.slice(3)) console.log((dir.endsWith('/large') ? 102400 : 0) + '\\t' + dir)")
  env.OPEN = scratch + '/file'
  tool('lsof', record + "console.log('n' + process.env.OPEN)")
  const local = audit()
  assert.equal(local.worktrees.length, 2)
  assert.deepEqual(local.tempDirs, [])
  const managed = local.worktrees.find(t => t.path === path)
  assert.equal(managed.tier, 'TIER1')
  assert.equal(managed.command, "orca worktree rm --worktree 'path:" + path.replace("'", "'\\''") + "' --delete-branch --run-hooks")
  const all = audit('--all')
  assert.equal(all.worktrees.length, 4)
  assert.equal(all.worktrees.find(t => t.path === join(home, 'stale')).tier, 'BLOCKED')
  assert.equal(all.tempDirs.length, 2)
  assert.ok(all.tempDirs.every(t => t.tier === 'BLOCKED'))
  const calls = readFileSync(join(home, 'calls'), 'utf8').trim().split('\n')
  const expected = ['worktree ps --json', 'ps -aq', 'inspect id', 'volume ls --format {{json .}}', '-nP -F n']
  assert.deepEqual(calls, [...expected, ...expected])
  assert.deepEqual(audit('--all', '--min-mb', '110').tempDirs, [])
})
