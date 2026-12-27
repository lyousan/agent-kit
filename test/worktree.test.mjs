import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/jsk.mjs', import.meta.url))

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {cwd, encoding: 'utf8'}).trim()
}

function workspace(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'jsk 工作树 ')))
  t.after(() => rmSync(base, {recursive: true, force: true}))
  const main = join(base, 'main')
  const peer = join(base, 'peer')
  git(base, 'init', '-q', '-b', 'main', main)
  for (const file of ['a.md', 'b.md']) {
    writeFileSync(join(main, file), '# ' + file + '\nStatus: ready-for-agent\nBlocked by: None\nWhat to build: 测试\n- [ ] 完成\n')
  }
  git(main, 'add', '.')
  git(main, 'commit', '-qm', 'fixtures')
  git(main, 'worktree', 'add', '-q', '-b', 'peer', peer)
  return {base, main, peer}
}

function invoke(cwd, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args, '--json'], {cwd, encoding: 'utf8'})
  assert.ok(result.stdout, result.stderr)
  const data = JSON.parse(result.stdout)
  assert.equal(result.status, data.error ? 1 : 0, result.stderr)
  return data
}

function ok(cwd, ...args) {
  const data = invoke(cwd, ...args)
  assert.ok(!data.error, JSON.stringify(data))
  return data
}

function plan(cwd, task, ...paths) {
  const args = ['--task', task, ...paths.flatMap(path => ['--write', path])]
  const preview = ok(cwd, 'context', ...args)
  return {cwd, task, preview, options: args, args: ['accept', ...args, '--version', preview.task.version,
    '--owner', task, '--source', '隔离演练', '--stop', '交还']}
}

function race(...entries) {
  return Promise.all(entries.map(({cwd, args}) => new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args, '--json'], {cwd}, (error, output) => {
      if (!output) return reject(error)
      resolve(JSON.parse(output))
    })
  })))
}

function exclusive(results, resource) {
  const granted = results.filter(row => row.binding)
  assert.equal(granted.length, 1, JSON.stringify(results.map(row => row.error)))
  const refused = results.find(row => row.error)
  assert.equal(refused.error, 'OCCUPIED')
  assert.equal(refused.id, granted[0].run.id)
  assert.equal(refused.resource, resource)
  return granted[0]
}

test('two worktrees race for the same ticket and see the same claims, a clone is independent', async t => {
  const {base, main, peer} = workspace(t)
  const winner = exclusive(await race(plan(main, 'a.md', 'src'), plan(peer, 'a.md', 'test')), 'ticket')
  for (const cwd of [main, peer]) {
    const status = ok(cwd, 'status')
    assert.equal(status.database, join(main, '.git/jsk/runtime.db'))
    assert.equal(status.instance, winner.instance)
    assert.deepEqual(status.claims.map(item => item.id), [winner.run.id])
    assert.equal(status.run?.id, winner.run.root === cwd ? winner.run.id : undefined)
    assert.equal(ok(cwd, 'status', '--run', winner.run.id).run.owner, 'a.md')
  }
  const clone = join(base, 'clone')
  git(base, 'clone', '-q', main, clone)
  const copy = ok(clone, ...plan(clone, 'a.md', 'src').args)
  assert.notEqual(copy.instance, winner.instance)
  assert.equal(copy.database, join(clone, '.git/jsk/runtime.db'))
})

test('the actual shared ref excludes another writer even on disjoint paths', async t => {
  const {main, peer} = workspace(t)
  git(peer, 'switch', '--ignore-other-worktrees', '-q', 'main')
  const winner = exclusive(await race(plan(main, 'a.md', 'src'), plan(peer, 'b.md', 'test')), 'branch')
  assert.equal(winner.run.write.branch, 'refs/heads/main')
  const other = winner.run.root === main ? peer : main
  const ticket = other === main ? 'a.md' : 'b.md'
  assert.equal(plan(other, ticket, 'other').preview.busy.resource, 'branch')
})

test('aliases and missing descendants conflict across worktrees, including case and path boundaries', async t => {
  const {main, peer} = workspace(t)
  mkdirSync(join(main, 'src'))
  symlinkSync('src', join(main, 'alias'), 'dir')
  const left = plan(main, 'a.md', 'docs', 'alias/New')
  const right = plan(peer, 'b.md', 'SRC/new/file.mjs')
  const winner = exclusive(await race(left, right), 'path')
  const loser = winner.run.root === main ? right : left
  const preview = ok(loser.cwd, 'context', ...loser.options)
  assert.equal(preview.busy.run, winner.run.id)
  assert.equal(preview.busy.resource, 'path')
  assert.ok(preview.busy.target)
  assert.equal(invoke(loser.cwd, ...plan(loser.cwd, loser.task).args).resource, 'path')
  assert.ok(ok(loser.cwd, ...plan(loser.cwd, loser.task, 'src/newer').args).binding)
})

test('ambiguous paths fail before claiming, scoped preview cannot authorize a different target', t => {
  const {main, base} = workspace(t)
  symlinkSync(base, join(main, 'outside'), 'dir')
  symlinkSync('missing', join(main, 'broken'))
  symlinkSync('loop', join(main, 'loop'))
  linkSync(join(main, 'a.md'), join(main, 'hard'))
  for (const path of ['../peer', '.git/refs', 'src/*', 'outside/item', 'broken/child', 'loop', 'hard', 'b.md/child']) {
    const result = invoke(main, 'context', '--task', 'b.md', '--write', path)
    assert.equal(result.error, 'AMBIGUOUS_TARGET', path)
    assert.match(result.message, /路径/)
  }
  const first = plan(main, 'b.md', 'here')
  const changed = first.args.map(arg => arg === 'here' ? 'there' : arg)
  assert.equal(invoke(main, ...changed).error, 'TASK_CHANGED')
  assert.deepEqual(ok(main, 'status').candidates, [])
})

test('nested worktrees compare physical targets even when repository-relative names differ', async t => {
  const {main, peer} = workspace(t)
  const nested = join(main, 'nested')
  git(main, 'worktree', 'move', peer, nested)
  const left = plan(main, 'a.md', 'nested/lib/new.mjs')
  const right = plan(nested, 'b.md', 'lib/new.mjs')
  exclusive(await race(left, right), 'path')
})

test('task graph and single-ticket previews agree with claims on future paths and ticket writes', t => {
  const {main, peer} = workspace(t)
  const file = 'issues/01-work.md'
  mkdirSync(join(peer, 'issues'))
  writeFileSync(join(peer, 'spec.md'), '# 功能')
  writeFileSync(join(peer, file), '# 01: 工作\nStatus: ready-for-agent\nBlocked by: None\nWhat to build: 试验\n- [ ] 完成\n')
  const graph = path => ok(peer, 'context', '--task', 'spec.md', '--write', path)
  const left = plan(main, 'a.md', 'src/API')
  const first = ok(main, ...left.args)
  mkdirSync(join(main, 'src/API'), {recursive: true})
  ok(main, 'progress', '--binding', first.binding, '--message', '创建目标')
  for (const path of ['src', 'src/api', 'SRC/api/child', 'a.md']) {
    const result = graph(path)
    assert.deepEqual(result.frontier, [])
    const reason = result.tickets[0].reasons[0]
    assert.equal(reason.resource, 'path')
    assert.equal(reason.run, first.run.id)
    assert.deepEqual(plan(peer, file, path).preview.tickets[0].reasons, [reason])
    assert.equal(invoke(peer, ...plan(peer, file, path).args).resource, 'path')
  }
  const free = graph('test')
  assert.deepEqual(free.frontier, [file])
  const right = plan(peer, file, 'test')
  assert.equal(free.tickets[0].version, right.preview.task.version)
  const worker = ok(peer, ...right.args)
  assert.equal(ok(peer, 'checkpoint', 'comment', '--binding', worker.binding, '--source', '原票', '--message', '完成').execute, true)
})

test('disjoint targets run concurrently, stale writers cannot continue and stopped claims survive until release', async t => {
  const {main, peer} = workspace(t)
  git(peer, 'switch', '--detach', '-q')
  const a = plan(main, 'a.md', 'src/api')
  const b = plan(peer, 'b.md', 'src/api-v2')
  const [left, right] = await race(a, b)
  assert.ok(left.binding && right.binding)
  assert.equal(right.run.write.branch, null)
  assert.equal(ok(main, 'status').claims.length, 2)
  const release = ['--message', '已完成', '--candidate', 'test', '--stopped', '--settled', '无在途']
  ok(peer, 'complete', '--binding', right.binding, ...release)
  const retry = plan(peer, 'b.md', 'src/api')
  assert.equal(invoke(peer, ...retry.args).resource, 'path')
  const {run} = ok(main, 'progress', '--binding', left.binding, '--message', '停写', '--stopped')
  assert.equal(invoke(peer, ...retry.args).resource, 'path')
  const next = ok(main, 'resume', '--run', run.id, '--through', String(run.through),
    '--source', '接续授权', '--takeover', '前进程已退出', '--owner', 'next', '--stopped')
  ok(main, 'resume', '--binding', next.binding, '--confirm', next.confirm)
  assert.equal(invoke(main, 'complete', '--binding', left.binding, ...release).error, 'STALE_BINDING')
  assert.equal(ok(main, ...a.args).binding, undefined)
  assert.equal(invoke(peer, ...retry.args).resource, 'path')
  ok(main, 'complete', '--binding', next.binding, ...release)
  assert.ok(ok(peer, ...retry.args).binding)
  assert.equal(invoke(main, 'progress', '--binding', next.binding, '--message', '迟到').error, 'STALE_BINDING')
})

test('branch or alias drift blocks progress and checkpoint writes but keeps the stop channel open', t => {
  const {main, peer} = workspace(t)
  mkdirSync(join(main, 'src'))
  mkdirSync(join(main, 'other'))
  symlinkSync('src', join(main, 'link'), 'dir')
  const a = plan(main, 'a.md', 'link')
  git(main, 'switch', '-qc', 'changed')
  assert.equal(invoke(main, ...a.args).error, 'TASK_CHANGED')
  git(main, 'switch', '-q', 'main')
  const {binding, run} = ok(main, ...a.args)
  git(main, 'switch', '-q', 'changed')
  assert.equal(invoke(main, ...a.args).error, 'CLAIM_CHANGED')
  assert.equal(invoke(main, 'progress', '--binding', binding, '--message', '继续').error, 'CLAIM_CHANGED')
  git(main, 'switch', '-q', 'main')
  rmSync(join(main, 'link'))
  symlinkSync('other', join(main, 'link'), 'dir')
  assert.equal(invoke(main, 'checkpoint', 'comment', '--binding', binding, '--source', '原票', '--message', '追加').error, 'CLAIM_CHANGED')
  assert.equal(invoke(main, 'resume', '--binding', binding, '--through', '1').error, 'CLAIM_CHANGED')
  assert.equal(plan(peer, 'b.md', 'src').preview.busy.resource, 'path')
  ok(main, 'control', 'cancel', '--run', run.id, '--source', '撤回')
  ok(main, 'progress', '--binding', binding, '--message', '停写', '--stopped', '--settled', '核实')
  assert.equal(ok(peer, 'status').claims.length, 0)
})

test('removing a worktree cannot silently return its write scope', t => {
  const {main, peer} = workspace(t)
  const {run} = ok(peer, ...plan(peer, 'a.md', 'src').args)
  git(main, 'worktree', 'remove', peer)
  const blocked = invoke(main, ...plan(main, 'b.md', 'src/file').args)
  assert.equal(blocked.id, run.id)
  assert.equal(blocked.resource, 'path')
  assert.equal(ok(main, 'status', '--run', run.id).run.held, true)
})

test('a legacy insert cannot bypass an active scope and an older unscoped writer blocks new claims', t => {
  const {main, peer} = workspace(t)
  const {database, binding} = ok(main, ...plan(main, 'a.md', 'src').args)
  const db = new DatabaseSync(database)
  t.after(() => db.close())
  const legacy = {id: 'previous', root: peer, task: {file: 'b.md'}, held: true, state: 'active'}
  const insert = () => db.prepare('INSERT INTO runs VALUES (?, ?, ?, 1, ?)').run(
    legacy.id, 'old-ref', peer, JSON.stringify(legacy))
  assert.throws(insert, /OCCUPIED/)
  ok(main, 'complete', '--binding', binding, '--message', '完成', '--candidate', 'test', '--stopped', '--settled', '核实')
  insert()
  const busy = plan(main, 'a.md', 'docs').preview.busy
  assert.equal(busy.run, legacy.id)
  assert.equal(busy.occupied, '.')
})
