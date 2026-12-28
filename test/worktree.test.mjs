import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { cpSync, readFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../test-support/engine.mjs', import.meta.url))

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

function team(t, limit = 2) {
  const {base, main, peer} = workspace(t)
  const other = join(base, 'second')
  git(main, 'worktree', 'add', '-q', '-b', 'second', other)
  const options = ['--task', 'a.md', '--coordinate', String(limit)]
  const {task} = ok(main, 'context', ...options)
  const coordinator = ok(main, 'accept', ...options, '--version', task.version,
    '--owner', 'A', '--stop', '等用户确认', '--source', '团队测试')
  const bound = ['--binding', coordinator.binding]
  function reserve(step = 'API', tree = peer, path = 'src', through = 1) {
    return ['dispatch', ...bound, '--through', String(through), '--step', step, '--worker', 'W-' + step,
      '--tree', tree, '--write', path, '--goal', '完成 ' + step]
  }
  return {base, main, peer, other, coordinator, bound, reserve, run: ['--run', coordinator.run.id]}
}

test('coordinator reserves one step, board is read-only and omits credentials and materials', async t => {
  const {main, peer, other, coordinator, bound, reserve, run} = team(t)
  assert.equal(coordinator.run.role, 'Coordinator')
  assert.equal(coordinator.run.roleGuide.name, 'Coordinator')
  assert.deepEqual(coordinator.run.write.targets, [])
  assert.equal(invoke(main, 'checkpoint', 'comment', ...bound, '--source', 'test', '--message', 'x').error, 'COORDINATOR_ONLY')
  const results = await race(...[1, 2].map(() => ({cwd: main, args: reserve()})))
  const first = results.find(r => r.receipt && r.execute !== false)
  const replay = results.find(r => r.execute === false)
  assert.ok(first.receipt.dispatch)
  assert.equal(first.receipt.dispatch, replay.receipt.dispatch)
  const board = ok(peer, 'board')
  assert.deepEqual(board, ok(other, 'board', ...run))
  const [view] = board.runs
  assert.equal(view.next, 'await_accept')
  assert.equal(view.steps[0].state, 'reserved')
  assert.equal(view.through, 2)
  assert.doesNotMatch(JSON.stringify(board), /binding|materials|reports|团队测试/)
  const text = execFileSync(process.execPath, [cli, 'board'], {cwd: peer, encoding: 'utf8'})
  for (const word of ['W-API', '完成 API', '等用户确认', '尚未接手', 'src']) assert.ok(text.includes(word))
  assert.equal(ok(peer, 'status').reservation.dispatch, first.receipt.dispatch)
  assert.equal(plan(other, 'b.md', 'src/data').preview.busy.resource, 'path')
  assert.equal(invoke(main, 'complete', ...bound, '--message', 'done', '--candidate', 'v1',
    '--stopped', '--settled', 'ok').error, 'OPEN_DISPATCH')
  ok(main, 'withdraw', ...bound, '--dispatch', first.receipt.dispatch, '--source', '撤回')
  assert.equal(ok(main, ...reserve()).run.dispatches[0].state, 'cancelled')
  assert.equal(ok(main, 'status').claims.length, 1)
  assert.ok(ok(peer, ...plan(peer, 'b.md', 'src').args).binding)
})

test('dispatch rejects wrong project, stale views, step and scope conflicts, full capacity and pause', t => {
  const {base, main, peer, other, reserve, run} = team(t)
  assert.equal(invoke(main, ...reserve('x', base)).error, 'WRONG_PROJECT')
  assert.equal(invoke(main, ...reserve('x', peer, 'a.md')).error, 'OCCUPIED')
  ok(main, ...reserve())
  assert.equal(invoke(main, ...reserve('B', other)).error, 'STALE_VIEW')
  assert.equal(invoke(main, ...reserve('API', other, 'spec', 2)).error, 'STEP_BUSY')
  assert.equal(invoke(main, ...reserve('B', other, 'SRC/sub', 2)).error, 'OCCUPIED')
  assert.equal(invoke(main, ...reserve('C', peer, 'spec', 2)).error, 'OCCUPIED')
  assert.equal(ok(main, 'status').claims.length, 2)
  ok(main, ...reserve('B', other, 'spec', 2))
  assert.equal(invoke(main, ...reserve('C', peer, 'test', 3)).error, 'LIMIT_REACHED')
  ok(main, 'control', 'pause', ...run, '--source', '暂停')
  assert.equal(invoke(main, ...reserve('C', peer, 'test', 4)).error, 'PAUSED')
  assert.equal(ok(peer, 'board').runs[0].next, 'paused')
  assert.equal(ok(main, 'status').claims.length, 3)
})

test('recovery retains reservations and cancellation releases only after settlement', t => {
  const {main, peer, bound, reserve, run} = team(t)
  ok(main, ...reserve())
  const {confirm} = ok(main, 'resume', ...bound, '--through', '2')
  assert.equal(invoke(main, ...reserve('B', peer, 'test', 3)).error, 'RECOVERY_REQUIRED')
  ok(main, 'resume', ...bound, '--confirm', confirm)
  ok(main, 'control', 'cancel', ...run, '--source', '取消')
  assert.equal(ok(peer, 'status').claims.length, 2)
  ok(main, 'progress', ...bound, '--message', '停写', '--stopped', '--settled', '已核对')
  assert.deepEqual(ok(peer, 'board').runs, [])
  assert.equal(ok(peer, 'board', ...run).runs[0].steps[0].state, 'cancelled')
  assert.deepEqual(ok(main, 'status').claims, [])
})

function joinArgs(result, request) {
  const step = result.run.dispatches.find(d => d.id === result.receipt.dispatch)
  return ['accept', '--run', result.run.id, '--dispatch', step.id, '--invite', result.invite,
    '--owner', step.owner, '--request', request]
}

test('workers accept from an identical skill in their own tree and reject different scripts', t => {
  const {main, peer} = workspace(t)
  const folder = '.agents/skills/jsk-swarm'
  for (const root of [main, peer]) {
    cpSync(new URL('../skills/jsk-swarm/', import.meta.url), join(root, folder), {recursive: true})
  }
  function run(cwd, ...args) {
    const env = {...process.env, CODEX_THREAD_ID: cwd}
    const result = spawnSync(process.execPath, [join(folder, 'jsk.mjs'), ...args, '--json'], {cwd, env, encoding: 'utf8'})
    assert.ok(result.stdout, result.stderr)
    return JSON.parse(result.stdout)
  }
  const options = ['--task', 'a.md', '--coordinate', '1']
  const {task} = run(main, 'context', ...options)
  const lead = run(main, 'accept', ...options, '--version', task.version, '--owner', 'A',
    '--stop', '交还', '--source', '同库工作树')
  const invite = run(main, 'dispatch', '--recipient', run(peer, 'status').session, '--through', '1', '--step', 'one',
    '--worker', 'W', '--tree', peer, '--write', 'src', '--goal', '验证接手')
  const worker = run(peer, 'accept', '--run', lead.run.id, '--dispatch', invite.receipt.dispatch, '--owner', 'W')
  assert.equal(worker.run.state, 'active')
  const guide = join(peer, folder, 'scripts/session.mjs')
  writeFileSync(guide, readFileSync(guide, 'utf8') + '\n')
  assert.equal(run(peer, 'progress', '--message', '变化').error, 'MATERIAL_MISMATCH')
})

function workerTeam(t) {
  const group = team(t)
  const {main, peer, other, reserve} = group
  const first = ok(main, ...reserve())
  const second = ok(main, ...reserve('UI', other, 'ui', 2))
  const a = ok(peer, ...joinArgs(first, 'session1'))
  const b = ok(other, ...joinArgs(second, 'session2'))
  return {...group, first, second, a: ['--binding', a.binding], b: ['--binding', b.binding]}
}

test('worker invitation is directed, single-use, scoped to the correct tree and replayable by original request', async t => {
  const {main, peer, other, reserve, bound} = team(t)
  const first = ok(main, ...reserve())
  const join = joinArgs(first, 'session1')
  assert.equal(invoke(other, ...join).error, 'WRONG_ROOT')
  assert.equal(invoke(peer, ...join.map(x => x === first.invite ? 'fake' : x)).error, 'WRONG_RECIPIENT')
  assert.equal(invoke(peer, ...join.map(x => x === 'W-API' ? 'W-UI' : x)).error, 'WRONG_RECIPIENT')
  const calls = [join, joinArgs(first, 'session2')].map(args => ({cwd: peer, args}))
  const results = await race(...calls)
  assert.equal(results.filter(r => r.error === 'NOT_RESERVED').length, 1)
  const index = results.findIndex(r => r.binding)
  const accepted = results[index]
  const retry = ok(peer, ...calls[index].args)
  assert.equal(retry.binding, accepted.binding)
  assert.equal(retry.execute, false)
  assert.equal(retry.run.role, 'Worker')
  assert.equal(retry.run.roleGuide.name, 'Implementer')
  assert.equal(retry.run.stop, '等用户确认')
  assert.equal(retry.run.scope, 'src')
  assert.equal(ok(peer, 'status').run.dispatch, first.receipt.dispatch)
  assert.equal(ok(main, ...reserve()).invite, undefined)
  assert.equal(invoke(main, 'withdraw', ...bound, '--dispatch', first.receipt.dispatch, '--source', '迟到').error, 'NOT_RESERVED')
  for (const view of [ok(main, 'status'), ok(peer, 'status'), ok(other, 'board')]) {
    for (const secret of [accepted.binding, first.binding, first.invite]) assert.ok(!JSON.stringify(view).includes(secret))
  }
  git(peer, 'switch', '-qc', 'changed')
  assert.equal(invoke(peer, 'progress', '--binding', accepted.binding, '--message', 'changed').error, 'CLAIM_CHANGED')
})

test('unrelated worker progress permits confirmation, pause from worker revokes it, resume needs fresh acknowledgement', t => {
  const {main, peer, other, run, a, b} = workerTeam(t)
  const {confirm} = ok(peer, 'resume', ...a, '--through', '5')
  ok(other, 'progress', ...b, '--message', 'UI进展')
  ok(peer, 'resume', ...a, '--confirm', confirm)
  const second = ok(peer, 'resume', ...a, '--through', '8')
  ok(other, 'control', 'pause', ...run, '--source', '用户指令')
  assert.equal(invoke(peer, 'resume', ...a, '--confirm', second.confirm).error, 'STALE_CONFIRMATION')
  assert.equal(invoke(other, 'progress', ...b, '--message', '暂停后').error, 'RECOVERY_REQUIRED')
  ok(other, 'progress', ...b, '--message', '已停', '--stopped')
  const [view] = ok(main, 'board').runs
  assert.deepEqual(view.steps.map(d => d.next), ['stop', 'stopped'])
  assert.deepEqual(view.awaitingStop, [view.steps[0].id])
  assert.equal(view.steps[1].summary, '已停')
  const text = execFileSync(process.execPath, [cli, 'board'], {cwd: main, encoding: 'utf8'})
  assert.match(text, /已暂停.*核实停写/)
  assert.match(text, /待确认停写 W-API/)
  assert.doesNotMatch(text, /UI进展/)
  ok(main, 'control', 'resume', ...run, '--source', '授权', '--pause', '1')
  assert.equal(invoke(other, 'progress', ...b, '--message', '直接继续').error, 'RECOVERY_REQUIRED')
  const retry = ok(other, 'resume', ...b, '--through', '12')
  ok(other, 'resume', ...b, '--confirm', retry.confirm)
  assert.equal(ok(other, 'progress', ...b, '--message', '重新继续').run.needsRecovery, false)
})

test('worker returns candidate once, coordinator checks it before releasing the original scope', t => {
  const {main, peer, other, first, second, a, b, bound} = workerTeam(t)
  for (const [cwd, worker, assigned] of [[peer, a, first], [other, b, second]]) {
    const args = ['complete', ...worker, '--candidate', 'v1', '--stopped', '--settled', 'done',
      '--message', '交回', '--evidence', '验证通过']
    const reported = ok(cwd, ...args)
    assert.equal(reported.binding, undefined)
    assert.equal(reported.run.phase, 'reported')
    assert.equal(ok(main, 'board').runs[0].next, 'review')
    assert.equal(invoke(cwd, 'progress', ...worker, '--message', '迟到').error, 'STALE_BINDING')
    const close = ['close', ...bound, '--dispatch', assigned.receipt.dispatch, '--evidence', '已核对', '--candidate']
    assert.equal(invoke(main, ...close, 'old').error, 'VERIFY_RESULT')
    ok(main, ...close, 'v1')
    const replay = ok(cwd, ...args)
    assert.equal(replay.execute, false)
    assert.equal(replay.binding, undefined)
    assert.equal(replay.run.phase, 'closed')
  }
  ok(main, 'complete', ...bound, '--candidate', 'both', '--message', '完成', '--settled', 'ok', '--stopped')
  assert.deepEqual(ok(peer, 'status').claims, [])
})

test('withdrawn invitation stays invalid, cancellation keeps live workers until each settles', t => {
  const {main, peer, bound, run, reserve} = team(t)
  const first = ok(main, ...reserve())
  ok(main, 'withdraw', ...bound, '--dispatch', first.receipt.dispatch, '--source', '换人')
  assert.equal(invoke(peer, ...joinArgs(first, 'old')).error, 'NOT_RESERVED')
  const next = ok(main, ...reserve('API', peer, 'src', 3))
  const worker = ok(peer, ...joinArgs(next, 'new'))
  ok(peer, 'control', 'cancel', ...run, '--source', '取消')
  const stop = ['progress', ...bound, '--message', '确认', '--stopped', '--settled', '核清']
  assert.equal(invoke(main, ...stop).error, 'OPEN_DISPATCH')
  assert.equal(ok(main, 'status').claims.length, 2)
  ok(peer, 'progress', '--binding', worker.binding, '--message', '取消', '--stopped', '--settled', '核清')
  ok(main, ...stop)
  assert.deepEqual(ok(main, 'status').claims, [])
})

test('coordinator reads while workers progress, common decisions invalidate only affected confirmation', t => {
  const {main, peer, other, bound, a, b} = workerTeam(t)
  const first = ok(main, 'resume', ...bound, '--through', '5')
  ok(other, 'progress', ...b, '--message', '独立开发')
  ok(main, 'resume', ...bound, '--confirm', first.confirm)
  const current = ok(peer, 'resume', ...a, '--through', '5')
  ok(main, 'progress', ...bound, '--constraint', '范围收窄', '--source', '用户', '--message', '更新约束')
  assert.equal(invoke(peer, 'resume', ...a, '--confirm', current.confirm).error, 'STALE_CONFIRMATION')
  assert.equal(invoke(other, 'progress', ...b, '--message', '继续').error, 'RECOVERY_REQUIRED')
  const retry = ok(peer, 'resume', ...a, '--through', '9')
  assert.equal(retry.run.sharedDecisions.at(-1).constraint, '范围收窄')
  ok(peer, 'resume', ...a, '--confirm', retry.confirm)
  assert.equal(ok(peer, 'progress', ...a, '--message', '已读').run.needsRecovery, false)
})

test('legacy release cannot drop live dispatches even during cancellation', t => {
  const {main, coordinator, run} = workerTeam(t)
  ok(main, 'control', 'cancel', ...run, '--source', '用户')
  const db = new DatabaseSync(coordinator.database)
  try {
    assert.throws(() => db.prepare('UPDATE runs SET held=0 WHERE id=?').run(coordinator.run.id), /OPEN_DISPATCH/)
  } finally {
    db.close()
  }
  assert.equal(ok(main, 'status').claims.length, 3)
})

function orcaFixture(t) {
  const group = team(t)
  const {base, peer} = group
  const script = join(base, 'host.mjs')
  const log = join(base, 'calls')
  const previous = process.env.ORCA_CLI_COMMAND
  t.after(() => {
    if (previous === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = previous
  })
  process.env.ORCA_CLI_COMMAND = script
  writeFileSync(script, `#!/usr/bin/env node
import {appendFileSync,readFileSync,existsSync,writeFileSync} from 'node:fs'
const args = process.argv.slice(2)
const cmd = args[1]
if (!args.includes('local')) process.exit(2)
const log = ${JSON.stringify(log)}
appendFileSync(log,cmd+'\\n')
const root = ${JSON.stringify(peer)}
let result
if(cmd==='installed') result={agents:[{id:'codex'}]}
if(cmd==='show') result={worktree:{id:'tree',path:root,identity:{key:'wt'},hostId:'local'}}
if(cmd==='worker-start'){
  const spec = readFileSync(0, 'utf8')
  if (spec.includes('--invite') || !spec.includes('--dispatch')) process.exit(2)
  writeFileSync(log + '.spec', spec)
  if(existsSync(log+'.crash')) process.kill(process.ppid, 'SIGKILL')
  if(existsSync(log+'.lost')) process.exit(1)
  if(existsSync(log+'.timeout')){console.log(JSON.stringify({ok:false,error:{requestId:'Q'}}));process.exit(0)}
  result={runId:'R',taskId:'T',dispatchId:'D',mutation:{requestId:'Q'},effects:[
    {kind:'worktree',id:'tree'},{kind:'terminal',role:'agent',action:'created',sessionId:'S'},
    {kind:'dispatch_input',state:'accepted'}]}
}
if(cmd==='request-show'){
  const state=readFileSync(log+'.state','utf8')
  const receipt={runId:'R',taskId:'T',dispatchId:'D',mutation:{requestId:'Q'},effects:[
    {kind:'worktree',id:'tree'},{kind:'terminal',role:'agent',action:'created',sessionId:'S'},
    {kind:'dispatch_input',state:'accepted'}]}
  result={state,requestId:'Q',method:'orchestration.workerStart',receipt}
}
const stateFile = log + '.orca'
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile)) : {}
const run = {id: 'R', consumer_generation: state.generation}
if (cmd === 'worker-show') result = {dispatch: {id: 'D', taskId: 'T', runId: 'R'},
  worker: {worktreeId: state.wrongTree ? 'other' : 'tree', state: 'ready'}}
if (cmd === 'run-current') result = {run: state.busy ? {id: 'other'} : state.bound ? run : null}
if (cmd === 'run-show') result = {run}
if (cmd === 'task-list') result = {tasks: [{id: 'T', run_id: 'R', status: 'dispatched'}]}
if (cmd === 'inbox') result = {messages: Array.from({length: state.gap ? 100 : 1}, (_, index) => ({
  id: 'M' + index, to_handle: 'run:R', run_id: 'R', sequence: state.sequence + index, read: state.unread ? 0 : 1
}))}
if (cmd === 'check' && args.includes('--peek')) result = {messages: state.extra ? [{id: 'late'}] : []}
if (cmd === 'run-use' && args.includes('R')) {
  state.bound = true
  state.generation++
  writeFileSync(stateFile, JSON.stringify(state))
  if (state.crash) process.kill(process.ppid, 'SIGKILL')
  result = {run}
}
console.log(JSON.stringify({ok:true,_meta:{runtimeId:'host'},result}))
`,{mode:0o755})
  return {...group, log, start: [...group.reserve(), '--orca', 'codex']}
}

test('Orca separates native start, delivery, local acceptance and read-only inspection', async t => {
  const {main, peer, start, log, run} = orcaFixture(t)
  writeFileSync(join(peer, 'AGENTS.md'), '[Implementer](build.md) [Reviewer](audit.md)')
  writeFileSync(join(peer, 'build.md'), '执行本树验证')
  writeFileSync(join(peer, 'audit.md'), '只读核对')
  const calls = await race(...[0, 1].map(() => ({cwd: main, args: start})))
  const fresh = calls.find(row => row.execute !== false)
  assert.ok(fresh.receipt)
  assert.equal(calls.filter(row => row.execute === false).length, 1)
  const {steps: [step]} = ok(main, 'board').runs[0]
  assert.equal(step.state, 'reserved')
  assert.equal(step.host.delivered, true)
  assert.equal(step.host.launched, true)
  assert.equal(step.host.requestId, 'Q')
  assert.equal(step.host.sessionId, 'S')
  assert.equal(ok(peer, 'inspect', ...run, '--dispatch', step.id).exact, true)
  assert.equal(readFileSync(log, 'utf8').split('worker-start').length, 2)
  const prompt = readFileSync(log + '.spec', 'utf8')
  assert.match(prompt, /Implementer .*references\/roles\/implementer.md .*build.md/)
  assert.doesNotMatch(prompt, /audit.md/)
  assert.doesNotMatch(readFileSync(log, 'utf8'), /send/)
})

test('unknown external effect retains reservation across replay and cancellation', t => {
  const {main, start, log, run, bound} = orcaFixture(t)
  writeFileSync(log + '.lost', '')
  const result = ok(main, ...start)
  assert.equal(result.run.dispatches[0].host.state, 'uncertain')
  assert.equal(ok(main, ...start).execute, false)
  assert.equal(invoke(main, 'withdraw', ...bound, '--dispatch', result.receipt.dispatch, '--source', 'x').error, 'OPERATION_PENDING')
  ok(main, 'control', 'cancel', ...run, '--source', '撤回')
  assert.equal(invoke(main, 'progress', ...bound, '--stopped', '--message', 'test', '--settled', 'done').error, 'OPERATION_PENDING')
  assert.equal(ok(main, 'status').claims.length, 2)
  assert.equal(readFileSync(log, 'utf8').split('worker-start').length, 2)
})

test('lost response: pending and absent retain the claim, exact receipt is restored without any relaunch', t => {
  const {main, start, log, bound, run} = orcaFixture(t)
  writeFileSync(log + '.timeout', '')
  const d = ok(main, ...start).receipt.dispatch
  const op = ['--dispatch', d]
  assert.equal(ok(main, 'board').runs[0].next, 'verify_launch')
  for (const state of ['pending', 'absent']) {
    writeFileSync(log + '.state', state)
    assert.equal(ok(main, 'inspect', ...run, ...op).state, state)
    assert.equal(invoke(main, 'reconcile', ...bound, ...op).error, 'OPERATION_PENDING')
    assert.equal(ok(main, 'status').claims.length, 2)
  }
  writeFileSync(log + '.state', 'completed')
  assert.equal(ok(main, 'reconcile', ...bound, ...op).run.dispatches[0].host.dispatchId, 'D')
  assert.equal(ok(main, 'reconcile', ...bound, ...op).execute, false)
  assert.equal(ok(main, ...start).execute, false)
  assert.equal(readFileSync(log, 'utf8').split('worker-start').length, 2)
})

test('missing request id requires explicit stop evidence before withdrawal', t => {
  const {main, start, log, bound, run} = orcaFixture(t)
  writeFileSync(log + '.lost', '')
  const op = ['--dispatch', ok(main, ...start).receipt.dispatch]
  assert.equal(ok(main, 'inspect', ...run, ...op).state, 'missing')
  assert.equal(invoke(main, 'reconcile', ...bound, ...op, '--stopped').error, 'OPERATION_PENDING')
  ok(main, 'reconcile', ...bound, ...op, '--stopped', '--evidence', '已确认替身退出，无工作进程')
  ok(main, 'withdraw', ...bound, ...op, '--source', '已核实')
  assert.equal(ok(main, 'status').claims.length, 1)
})

test('Orca mutation reached host before coordinator SIGKILL, two retries never create a second worker', t => {
  const {main, start, log} = orcaFixture(t)
  writeFileSync(log + '.crash', '')
  const launcher = spawnSync(process.execPath, [cli, ...start, '--json'], {cwd: main})
  assert.equal(launcher.signal, 'SIGKILL')
  rmSync(log + '.crash')
  for (let retry = 0; retry < 2; retry++) {
    const replay = ok(main, ...start)
    assert.equal(replay.execute, false)
    assert.equal(replay.run.dispatches[0].host.state, 'uncertain')
    assert.equal(ok(main, 'board').runs[0].steps.length, 1)
  }
  assert.equal(readFileSync(log, 'utf8').split('worker-start').length, 2)
})

test('isolated worker is replaced in place, old grant cannot advance, receiver must recover', t => {
  const {main, peer, other, bound, first, a, b} = workerTeam(t)
  const args = ['reassign', ...bound, '--dispatch', first.receipt.dispatch, '--worker', 'new',
    '--source', '授权', '--evidence', '旧进程隔离']
  const old = joinArgs(first, 'session1')
  ok(peer, 'progress', ...a, '--message', '已完成接口', '--todo', '补验', '--pending', '写入待核实')
  assert.equal(invoke(main, ...args, '--through', '6').error, 'WRITER_UNKNOWN')
  assert.equal(invoke(main, ...args, '--through', '6', '--isolated').error, 'OPERATION_PENDING')
  ok(peer, 'progress', ...a, '--message', '核清', '--settled', '已核实', '--stopped')
  const reissue = [...args, '--through', '7', '--isolated']
  const changed = ok(main, ...reissue)
  assert.ok(changed.invite && changed.invite !== first.invite)
  assert.equal(ok(main, ...reissue).execute, false)
  assert.equal(invoke(peer, ...old).error, 'STALE_BINDING')
  assert.equal(invoke(peer, 'progress', ...a, '--message', '迟到').error, 'STALE_BINDING')
  const next = ok(peer, ...joinArgs(changed, 'session3'))
  assert.equal(next.run.todo, '补验')
  assert.equal(next.run.generation, 2)
  assert.ok(next.run.needsRecovery)
  const receiver = ['--binding', next.binding]
  assert.equal(invoke(peer, 'progress', ...receiver, '--message', '跳步').error, 'RECOVERY_REQUIRED')
  const {confirm} = ok(peer, 'resume', ...receiver, '--through', '9')
  ok(other, 'progress', ...b, '--message', '无关消息')
  ok(peer, 'resume', ...receiver, '--confirm', confirm)
  ok(peer, 'progress', ...receiver, '--message', '继续')
  const delta = ok(peer, 'status', '--since', '10')
  assert.deepEqual(delta.reports.map(r => r.message), ['继续'])
  assert.equal(delta.through, 13)
  assert.equal(ok(main, 'status').claims.length, 3)
})

test('direct questions assign responsibility, other workers and board omit the text', t => {
  const {main, peer, other, a, b, bound} = workerTeam(t)
  const asked = ok(peer, 'ask', ...a, '--message', '采用哪个接口？')
  const q = asked.run.questions[0]
  assert.equal(ok(main, 'board').runs[0].next, 'answer')
  assert.doesNotMatch(JSON.stringify(ok(main, 'board')), /采用哪个/)
  assert.deepEqual(ok(other, 'status').run.questions, [])
  assert.equal(invoke(other, 'answer', ...b, '--reply', q.id, '--message', 'x').error, 'WRONG_RECIPIENT')
  assert.equal(invoke(peer, 'complete', ...a, '--message', '假定已答', '--stopped', '--settled', 'x',
    '--evidence', 'x', '--candidate', 'v1').error, 'ANSWER_PENDING')
  const args = ['answer', ...bound, '--reply', q.id, '--message', '沿用原接口']
  ok(main, ...args)
  assert.equal(ok(main, ...args).execute, false)
  assert.equal(ok(peer, 'status', '--since', '6').questions[0].answer, '沿用原接口')
  assert.equal(ok(main, 'status').run.contextRev, 1)
})

test('waits handle early delivery, revision, stale results, cycles and single consumption', t => {
  const {main, peer, other, bound, reserve, first, second, a, b} = workerTeam(t)
  const wait = (step, after, n) => ['wait', ...bound, '--step', step, '--after', after, '--through', String(n)]
  function deliver(cwd, binding, version) {
    return ok(cwd, 'complete', ...binding, '--message', '提交', '--candidate', version,
      '--stopped', '--settled', 'ok', '--evidence', version)
  }
  function close(item, version) {
    return ['close', ...bound, '--dispatch', item.receipt.dispatch, '--candidate', version, '--evidence', version]
  }
  deliver(other, b, 'ui')
  ok(main, ...close(second, 'ui'))
  const waiting = ok(main, ...wait('merge', 'API,UI', 7))
  assert.deepEqual(waiting.run.waits[0].missing, ['API'])
  assert.equal(invoke(main, ...wait('cycle', 'cycle', 8)).error, 'CYCLE')
  assert.equal(invoke(main, ...reserve('merge', other, 'merge', 8)).error, 'WAITING')
  deliver(peer, a, 'old')
  const revision = ok(main, 'revise', ...bound, '--through', '9', '--dispatch', first.receipt.dispatch,
    '--candidate', 'old', '--evidence', '缺回归')
  assert.equal(invoke(main, ...close(first, 'old')).error, 'VERIFY_RESULT')
  const revised = ok(peer, ...joinArgs(revision, 'new-round'))
  assert.equal(revised.run.feedback, '缺回归')
  deliver(peer, ['--binding', revised.binding], 'fixed')
  const accepted = ok(main, ...close(revision, 'fixed'))
  assert.equal(accepted.run.waits[0].readyAt, 13)
  assert.deepEqual(accepted.run.waits[0].results.map(r => r.candidate), ['fixed', 'ui'])
  assert.equal(ok(main, ...close(revision, 'fixed')).execute, false)
  const args = reserve('merge', other, 'merge', 13)
  const selected = ok(main, ...args)
  assert.equal(selected.run.waits[0].consumedBy, selected.receipt.dispatch)
  assert.equal(ok(main, ...args).execute, false)
  assert.equal(selected.run.dispatches.length, 4)
})

test('cross-ticket dispatch checks scope, current frontier, ticket ownership and source version', t => {
  const {main, peer} = workspace(t)
  mkdirSync(join(main, 'issues'))
  writeFileSync(join(main, 'spec.md'), '# 图')
  for (const id of ['01','02','03','04']) {
    const deps = id === '03' ? '01, 02' : 'None'
    writeFileSync(join(main, 'issues', id + '.md'), '# ' + id + ': 实施\nWhat to build: 工作\nStatus: ready-for-agent\nBlocked by: ' + deps + '\n- [ ] 完成')
  }
  const common = ['--only', '01,02,03', '--coordinate', '2']
  const target = id => ['--task', 'issues/' + id + '.md']
  const preview = id => ok(main, 'context', ...target(id), ...common).task.version
  const teamRun = ok(main, 'accept', ...target('01'), ...common, '--version', preview('01'),
    '--owner', 'A', '--source', '授权', '--stop', '结束')
  const dispatch = id => ['dispatch', '--binding', teamRun.binding, '--step', 'work', '--tree', peer,
    '--worker', 'W', '--write', 'src', '--goal', '实现', '--through', '1', ...target(id), '--version', preview(id)]
  for (const id of ['03', '04']) assert.equal(invoke(main, ...dispatch(id)).error, 'NOT_READY')
  const selected = ok(main, ...dispatch('02'))
  assert.equal(ok(main, 'context', ...target('02'), ...common).tickets[0].reasons[0].resource, 'ticket')
  const joined = ok(peer, ...joinArgs(selected, 'worker'))
  assert.equal(joined.run.task.file, 'issues/02.md')
  const child = join(main, 'issues/02.md')
  const before = readFileSync(child)
  writeFileSync(child, '# 变化')
  assert.equal(invoke(peer, 'progress', '--binding', joined.binding, '--message', 'test').error, 'TASK_CHANGED')
  writeFileSync(child, before)
  writeFileSync(join(peer, 'src'), 'v1')
  ok(peer, 'complete', '--binding', joined.binding, '--message', '完成', '--candidate', 'v1',
    '--evidence', '已验', '--stopped', '--settled', '已清')
  const review = ok(main, 'review', 'prepare', '--binding', teamRun.binding, '--dispatch', selected.receipt.dispatch,
    '--candidate', 'v1', '--base', 'main', '--reviewer', 'independent', '--scope', 'AC', '--evidence', 'test', '--unverified', '无')
  const ref = ['--review', review.receipt.review]
  writeFileSync(child, before + '\n- [ ] 新增验收')
  assert.equal(invoke(main, 'review', 'show', '--run', teamRun.run.id, ...ref).error, 'TASK_CHANGED')
  assert.equal(invoke(main, 'review', 'record', '--binding', teamRun.binding, ...ref, '--report', '{}',
    '--source', '原报告').error, 'TASK_CHANGED')
})

test('handoff: concurrent claim, worker pause, changed cursor, replay and fencing of former coordinator', async t => {
  const {main, peer, other, bound, run, a, b, reserve} = workerTeam(t)
  const source = ['--source', '交接演练']
  const prepared = ok(main, 'handoff', 'prepare', ...bound, '--through', '5', ...source)
  const handoff = ['--handoff', prepared.run.handoff.id, ...source]
  const attempts = ['B','C'].map(owner => ({cwd: main, args: ['handoff','claim',...run,...handoff,
    '--through','6','--owner',owner,'--request','unique-' + owner]}))
  const results = await race(...attempts)
  const claimed = results.find(r => r.claim)
  assert.equal(results.filter(r => r.claim).length, 1)
  assert.ok(!claimed.binding)
  assert.ok(!JSON.stringify(ok(main, 'board')).includes(claimed.claim))
  assert.equal(invoke(main, ...reserve('x', peer, 'x', 7)).error, 'HANDOFF_FROZEN')
  ok(other, 'control', 'pause', ...run, ...source)
  const confirm = ['handoff','confirm',...run,...handoff,'--claim',claimed.claim,'--through']
  assert.equal(invoke(main, ...confirm, '7').error, 'STALE_VIEW')
  ok(other, 'progress', ...b, '--message', '已停', '--stopped')
  ok(peer, 'progress', ...a, '--message', '已停', '--stopped')
  ok(main, 'control', 'resume', ...run, '--pause', '1', '--source', '允许继续')
  assert.equal(invoke(main, ...confirm, '7').error, 'STALE_VIEW')
  const next = ok(main, ...confirm, '11')
  assert.equal(next.run.generation, 2)
  assert.equal(next.run.owner, claimed.run.handoff.owner)
  assert.deepEqual(next.run.dispatches.map(d => d.generation), [1,1])
  assert.equal(ok(main, ...confirm, '11').execute, false)
  assert.equal(invoke(main, 'progress', ...bound, '--message', '旧协调者').error, 'STALE_BINDING')
  assert.ok(ok(peer, 'resume', ...a, '--through', '12').confirm)
})

test('handoff recovery requires exit evidence, replacement of lost claimant stays frozen', t => {
  const {main, run, bound} = team(t)
  const prepare = ['handoff', 'prepare', ...run, '--source', '恢复', '--through', '1']
  assert.equal(invoke(main, ...prepare, '--evidence', '未知').error, 'WRITER_UNKNOWN')
  const first = ok(main, ...prepare, '--stopped', '--evidence', '原进程退出')
  const id = ['--handoff', first.run.handoff.id]
  const claim = ok(main, 'handoff', 'claim', ...id, ...run, '--through', '2', '--owner', 'B',
    '--request', 'claim-b', '--source', '授权')
  const replaced = ok(main, 'handoff', 'prepare', ...run, ...id, '--through', '3', '--source', '接替',
    '--isolated', '--evidence', '已隔离 B')
  assert.notEqual(replaced.run.handoff.id, first.run.handoff.id)
  assert.equal(invoke(main, 'handoff', 'confirm', ...id, ...run, '--through', '4', '--source', '迟到',
    '--claim', claim.claim).error, 'STALE_HANDOFF')
  assert.equal(invoke(main, 'complete', ...bound, '--message', '旧交还', '--candidate', 'v1').error, 'HANDOFF_FROZEN')
})

test('handoff cancel rotates binding, unclaimed preparation retains pause', t => {
  const {main, run, bound} = team(t)
  const prepared = ok(main, 'handoff', 'prepare', ...bound, '--through', '1', '--source', '交接')
  ok(main, 'control', 'pause', ...run, '--source', '暂停')
  const next = ok(main, 'handoff', 'cancel', ...bound, '--through', '3', '--source', '撤销',
    '--handoff', prepared.run.handoff.id)
  assert.equal(next.run.state, 'paused')
  assert.equal(next.run.generation, 2)
  assert.notEqual(next.binding, bound[1])
})

test('handoff after coordinator exit during recovery can reconcile a missing launch receipt under pause', t => {
  const {main, start, log, bound, run} = orcaFixture(t)
  writeFileSync(log + '.lost', '')
  const launched = ok(main, ...start)
  const dispatch = ['--dispatch', launched.receipt.dispatch]
  const source = ['--source', '恢复演练']
  const recovery = ok(main, 'resume', ...bound, '--through', String(launched.run.through))
  ok(main, 'control', 'pause', ...run, ...source)
  const prepare = ok(main, 'handoff', 'prepare', ...run, '--through', String(recovery.run.through + 1),
    ...source, '--stopped', '--evidence', '原进程已退出')
  const handoff = [...run, ...source, '--handoff', prepare.run.handoff.id]
  const claim = ok(main, 'handoff', 'claim', ...handoff, '--owner', 'B', '--request', 'B',
    '--through', String(prepare.run.through))
  const clear = ['reconcile', ...run, ...dispatch, '--stopped', '--evidence', '核实替身无在途', '--claim']
  assert.equal(invoke(main, ...clear, 'wrong').error, 'STALE_BINDING')
  const cleared = ok(main, ...clear, claim.claim)
  assert.ok(!cleared.binding)
  assert.equal(cleared.run.state, 'paused')
  const active = ok(main, 'control', 'resume', ...run, '--pause', '1', ...source)
  const next = ok(main, 'handoff', 'confirm', ...handoff, '--claim', claim.claim, '--through', String(active.run.through))
  assert.equal(next.run.owner, 'B')
  ok(main, 'withdraw', '--binding', next.binding, ...dispatch, ...source)
})

test('Insighter board reopens offline, separates session inference from dispatch identity and never wakes', t => {
  const {main, peer, start, log, run} = orcaFixture(t)
  ok(main, ...start)
  const original = ok(main, 'board')
  const before = readFileSync(log, 'utf8')
  const node = {kind: 'dispatch', children: [], workspacePath: peer, sessionId: 'provider', tokens: 321,
    title: 'private-title', confidence: 'inferred', linkEvidence: {
      runRecord: {runId: 'R', taskId: 'T', dispatchId: 'D', assigneeOrcaSessionId: 'S'},
      identityEvidence: {status: 'inferred', confidence: 'inferred'}
    }}
  const graph = {generatedAt: 12345, run: {source: 'orca', runId: 'R'}, tree: {kind: 'run', children: [node]}}
  const args = ['board', ...run, '--insighter', 'export.json']
  const compare = () => {
    writeFileSync(join(peer, 'export.json'), JSON.stringify(graph))
    const board = ok(peer, ...args)
    assert.equal(board.boardVersion, 1)
    assert.equal(board.instance, original.instance)
    assert.doesNotMatch(JSON.stringify(board), /private-title|binding|invite|selector/)
    return board.runs[0].steps[0].insighter
  }
  assert.deepEqual(compare(), {at: 12345, dispatch: 'exact', session: 'inferred', providerSessionId: 'provider'})
  assert.match(execFileSync(process.execPath, [cli, ...args], {cwd: peer, encoding: 'utf8'}), /推测会话/)
  node.confidence = 'exact'
  node.linkEvidence.identityEvidence = {status: 'bound_exact', confidence: 'exact'}
  assert.equal(compare().tokens, 321)
  node.linkEvidence.runRecord.assigneeOrcaSessionId = 'other'
  assert.equal(compare().dispatch, 'conflict')
  node.linkEvidence.runRecord.assigneeOrcaSessionId = 'S'
  graph.tree.children.push(node)
  assert.equal(compare().dispatch, 'conflict')
  graph.run.runId = 'other'
  assert.equal(compare().dispatch, 'unlinked')
  writeFileSync(join(peer, 'export.json'), '{')
  assert.equal(invoke(peer, ...args).error, 'INVALID_GRAPH')
  assert.deepEqual(ok(peer, 'board'), original)
  assert.equal(readFileSync(log, 'utf8'), before)
})

test('R07 coordinator and first writer die, pause fences both grants until takeover and one integration', t => {
  const {main, peer, other, run, bound, a, b, first, second} = workerTeam(t)
  const source = ['--source', 'R07 演练']
  function dieAfter(root, args) {
    const script = `
      import {execFileSync} from 'node:child_process'
      execFileSync(process.execPath, process.argv.slice(1))
      process.kill(process.pid, 'SIGKILL')
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, cli, ...args, '--json'], {cwd: root})
    assert.equal(result.signal, 'SIGKILL', result.stderr.toString())
  }
  const cursor = () => ['--through', String(ok(main, 'status').run.through)]
  dieAfter(main, ['wait', ...bound, '--step', '03', '--after', 'API,UI', ...cursor()])
  dieAfter(peer, ['progress', ...a, '--candidate', 'C1', '--message', '原始候选'])
  const prepared = ok(main, 'handoff', 'prepare', ...run, ...source, ...cursor(), '--stopped', '--evidence', 'A 已退出')
  const h = [...run, '--handoff', prepared.run.handoff.id, ...source]
  const receiver = ok(main, 'handoff', 'claim', ...h, '--owner', 'B', '--request', 'R7-B', ...cursor())
  ok(other, 'control', 'pause', ...run, ...source)
  ok(other, 'progress', ...b, '--stopped', '--message', 'W2 暂停')
  assert.equal(ok(main, 'status').claims.length, 3)
  const paused = ok(main, 'board').runs[0]
  assert.deepEqual(paused.awaitingStop, [first.receipt.dispatch])
  assert.deepEqual(paused.waits[0].missing, ['API', 'UI'])
  ok(main, 'control', 'resume', ...run, '--pause', '1', ...source)
  const confirm = ['handoff', 'confirm', ...h, '--claim', receiver.claim, ...cursor()]
  const next = ['--binding', ok(main, ...confirm).binding]
  assert.equal(ok(main, ...confirm).execute, false)
  assert.equal(invoke(main, 'progress', ...bound, '--message', 'A').error, 'STALE_BINDING')
  const replacement = ok(main, 'reassign', ...next, ...cursor(), ...source, '--dispatch', first.receipt.dispatch,
    '--stopped', '--worker', 'W1-next', '--evidence', 'SIGKILL 已确认')
  const accepted = ok(peer, ...joinArgs(replacement, 'new-writer'))
  assert.equal(accepted.run.candidate, 'C1')
  assert.equal(invoke(peer, 'progress', ...a, '--message', '迟到').error, 'STALE_BINDING')
  for (const [root, worker, candidate, dispatch] of [
    [peer, ['--binding', accepted.binding], 'C1', first.receipt.dispatch],
    [other, b, 'C2', second.receipt.dispatch]
  ]) {
    const resume = ok(root, 'resume', ...worker, ...cursor())
    const ack = ['resume', ...worker, '--confirm', resume.confirm]
    ok(root, ...ack)
    assert.equal(ok(root, ...ack).execute, false)
    ok(root, 'complete', ...worker, '--message', '完成', '--settled', '核清', '--stopped',
      '--evidence', '核实', '--candidate', candidate)
    const close = ['close', ...next, '--dispatch', dispatch, '--candidate', candidate, '--evidence', '通过']
    const closed = ok(main, ...close)
    assert.equal(ok(main, ...close).execute, false)
    if (candidate === 'C1') {
      assert.deepEqual(closed.run.waits[0].missing, ['UI'])
      const text = execFileSync(process.execPath, [cli, 'board'], {cwd: main, encoding: 'utf8'})
      assert.match(text, /03 · 等待 UI · 已采纳 API/)
    }
  }
  const integrate = ['dispatch', ...next, ...cursor(), '--step', '03', '--worker', 'merge', '--tree', peer,
    '--write', 'output', '--goal', '核对结果']
  const result = ok(main, ...integrate)
  assert.equal(result.run.waits[0].consumedBy, result.receipt.dispatch)
  assert.deepEqual(result.run.dispatches.map(s => s.generation), [2, 1, undefined])
  assert.equal(ok(main, ...integrate).execute, false)
  assert.equal(ok(main, 'board').runs[0].steps.length, 3)
})

test('R14 missing worker tree preserves the report and blocks adoption until restored', t => {
  const {main, peer, first, bound, a} = workerTeam(t)
  ok(peer, 'complete', ...a, '--candidate', 'C1', '--evidence', '核对', '--message', '完成', '--stopped', '--settled', '核清')
  rmSync(peer, {recursive: true})
  const close = ['close', ...bound, '--dispatch', first.receipt.dispatch, '--candidate', 'C1', '--evidence', '核对']
  assert.equal(invoke(main, ...close).error, 'WORKTREE_MISSING')
  const snapshot = ok(main, 'status')
  assert.equal(snapshot.claims.length, 3)
  assert.equal(snapshot.run.dispatches[0].candidate, 'C1')
  assert.equal(snapshot.run.dispatches[0].state, 'reported')
})

test('R16 two observers of the same lost receipt can record the effect only once', async t => {
  const {main, start, log, bound} = orcaFixture(t)
  writeFileSync(log + '.timeout', '')
  writeFileSync(log + '.state', 'completed')
  const reservation = ok(main, ...start)
  const args = ['reconcile', ...bound, '--dispatch', reservation.receipt.dispatch]
  const result = await race(...['one', 'two'].map(id => ({cwd: main, args: [...args, '--request', id]})))
  assert.equal(result.filter(r => r.receipt).length, 1)
  assert.equal(result.find(r => r.error).error, 'STALE_VIEW')
  assert.equal(ok(main, 'status').run.through, reservation.run.through + 1)
  assert.equal(readFileSync(log, 'utf8').split('worker-start').length, 2)
})

test('handoff preserves exactly the directed package already in transit', t => {
  const {main, peer, run, bound, reserve} = team(t)
  const delivery = ok(main, ...reserve())
  const source = ['--source', '交接']
  const prepared = ok(main, 'handoff', 'prepare', ...bound, ...source, '--through', '2')
  const h = [...run, ...source, '--handoff', prepared.run.handoff.id]
  const claim = ok(main, 'handoff', 'claim', ...h, '--through', '3', '--owner', 'B', '--request', 'B')
  ok(main, 'handoff', 'confirm', ...h, '--through', '4', '--claim', claim.claim)
  const worker = ok(peer, ...joinArgs(delivery, 'in-flight'))
  assert.equal(worker.run.phase, 'active')
  assert.equal(invoke(peer, ...joinArgs(delivery, 'duplicate')).error, 'NOT_RESERVED')
})

test('R12 a cancelled run retains a missing writer until explicit exit evidence and settlement', t => {
  const {main, peer, other, a, b, first, bound, run} = workerTeam(t)
  const source = ['--source', '取消演练']
  const withdraw = ['withdraw', ...bound, ...source, '--dispatch', first.receipt.dispatch, '--evidence', '进程退出']
  assert.equal(invoke(main, ...withdraw, '--stopped', '--through', '5').error, 'NOT_RESERVED')
  ok(peer, 'progress', ...a, '--message', '待核实', '--pending', '写入')
  ok(other, 'control', 'cancel', ...run, ...source)
  assert.equal(invoke(main, ...withdraw, '--through', '7').error, 'WRITER_UNKNOWN')
  assert.equal(invoke(main, ...withdraw, '--through', '7', '--isolated').error, 'OPERATION_PENDING')
  ok(peer, 'progress', ...a, '--message', '已清', '--stopped', '--settled', '回执确认')
  const second = ok(main, 'status').run.dispatches[1]
  const exit = ['withdraw', ...bound, ...source, '--dispatch', second.id, '--evidence', '进程退出', '--through', '8']
  assert.equal(ok(main, 'status').claims.length, 2)
  ok(main, ...exit, '--stopped')
  assert.equal(invoke(other, 'progress', ...b, '--stopped', '--message', '旧绑定').error, 'STALE_BINDING')
  ok(main, 'progress', ...bound, '--stopped', '--message', '结束', '--settled', '两位已退出')
  assert.deepEqual(ok(main, 'status').claims, [])
})

function setSession(t, key, value) {
  const previous = process.env[key]
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  process.env[key] = value
}

test('session hook locates a bound Codex, Pi or agy session without granting or resuming work', t => {
  const {main, peer, base} = workspace(t)
  setSession(t, 'CODEX_THREAD_ID', 'thread')
  setSession(t, 'ANTIGRAVITY_CONVERSATION_ID', 'agy')
  setSession(t, 'PI_SESSION_ID', 'pi-session')
  const {binding, run} = ok(main, ...plan(main, 'a.md').args)
  const hook = event => JSON.parse(execFileSync(process.execPath, [cli, 'hook'], {
    cwd: base, input: JSON.stringify(event), encoding: 'utf8'
  }))
  const codex = {cwd: main, hook_event_name: 'SessionStart', session_id: 'thread', source: 'compact'}
  assert.deepEqual(hook({...codex, cwd: peer}), {})
  assert.deepEqual(hook({...codex, session_id: 'old'}), {})
  assert.deepEqual(hook({...codex, source: 'startup'}), {})
  assert.match(hook(codex).hookSpecificOutput.additionalContext, /重读/)
  const pi = {cwd: main, client: 'pi', source: 'compact', session_id: 'pi-session'}
  assert.equal(hook(pi).issue, run.id)
  assert.match(hook(pi).additionalContext, /重读/)
  assert.deepEqual(hook({...pi, session_id: 'old'}), {})
  assert.deepEqual(hook({...pi, source: 'startup'}), {})
  const paused = ok(main, 'control', 'pause', '--run', run.id, '--source', '暂停')
  assert.match(hook({...codex, source: 'resume'}).systemMessage, /paused/)
  const reminder = hook({...codex, source: 'resume'}).hookSpecificOutput.additionalContext
  assert.ok(reminder.includes(run.id) && reminder.includes('paused') && !reminder.includes(binding))
  assert.match(hook({...pi, source: 'resume'}).systemMessage, /paused/)
  const agy = {cwd: main, hookEventName: 'SessionStart', conversationId: 'agy'}
  assert.match(JSON.stringify(hook(agy).injectSteps), /paused/)
  const event = {...agy, hookEventName: 'PreInvocation', transcriptPath: join(base, 'session.jsonl')}
  const checkpoint = date => writeFileSync(event.transcriptPath, JSON.stringify({
    type: 'CHECKPOINT', step_index: 4, created_at: date.toISOString()
  }))
  checkpoint(new Date(0))
  assert.deepEqual(hook(event), {})
  checkpoint(new Date())
  const hint = JSON.stringify(hook(event))
  assert.ok(hint.includes(run.id) && !hint.includes(binding))
  assert.equal(ok(main, 'status').run.through, paused.run.through)
  const recovery = ok(main, 'resume', '--binding', binding, '--through', String(paused.run.through))
  const restored = ok(main, 'resume', '--binding', binding, '--confirm', recovery.confirm)
  assert.equal(restored.run.state, 'paused')
  assert.deepEqual(hook(event), {})
  ok(main, 'control', 'resume', '--run', run.id, '--pause', '1', '--source', '已授权')
  ok(main, 'complete', '--binding', binding, '--message', '完成', '--candidate', 'v', '--settled', '已验', '--stopped')
  assert.deepEqual(hook(codex), {})
  assert.deepEqual(hook(pi), {})
})

test('Orca handoff recovers once after SIGKILL with a lost coordinator, interrupted worker, pause and unread messages', t => {
  const {main, peer, other, start, reserve, bound, run, log} = orcaFixture(t)
  setSession(t, 'ORCA_AGENT_SESSION_ID', 'receiver')
  const first = ok(main, ...start)
  const packageArgs = JSON.parse(readFileSync(log + '.spec', 'utf8').split('\n').find(line => line.startsWith('[')))
  assert.ok(!packageArgs.includes('--invite'))
  setSession(t, 'ORCA_AGENT_SESSION_ID', 'S')
  const joined = sessionCli(peer, 'S')(...packageArgs.slice(1, -1))
  process.env.ORCA_AGENT_SESSION_ID = 'receiver'
  assert.equal(joined.run.state, 'active')
  sessionCli(peer, 'S')('progress', '--candidate', 'saved', '--message', '留下候选后中断')
  const position = () => ['--through', String(ok(main, 'status').run.through)]
  const second = ok(main, ...reserve('UI', other, 'ui', position()[1]))
  const w2 = ['--binding', ok(other, ...joinArgs(second, 'worker2')).binding]
  const stateFile = log + '.orca'
  function host(changes) {
    writeFileSync(stateFile, JSON.stringify({...JSON.parse(readFileSync(stateFile)), ...changes}))
  }
  writeFileSync(stateFile, JSON.stringify({generation: 1, sequence: 20, crash: true, wrongTree: true}))
  const source = ['--source', '经授权接管协调权']
  const prepare = ['handoff', 'prepare', ...run, ...position(), ...source, '--stopped', '--evidence', '原协调进程退出']
  assert.equal(invoke(main, ...prepare).error, 'ORCA_MISMATCH')
  host({wrongTree: false, busy: true})
  const prepared = ok(main, ...prepare)
  const handoff = [...run, ...source, '--handoff', prepared.run.handoff.id]
  const claim = ['handoff', 'claim', ...handoff, ...position(), '--owner', 'B', '--request', 'B', '--sequence', '20']
  assert.equal(invoke(main, ...claim).error, 'ORCA_BUSY')
  host({busy: false})
  const killed = spawnSync(process.execPath, [cli, ...claim, '--json'], {cwd: main, encoding: 'utf8'})
  assert.equal(killed.signal, 'SIGKILL', killed.stderr)
  const recovered = ok(main, ...claim)
  assert.ok(recovered.claim && recovered.execute === false && !recovered.binding)
  ok(other, 'control', 'pause', ...run, '--source', '用户暂停')
  host({sequence: 21, unread: true})
  const inspect = ok(main, 'handoff', 'inspect', ...run)
  assert.equal(inspect.generation, 2)
  assert.equal(inspect.bound, true)
  assert.equal(inspect.workers[0].dispatch, 'D')
  assert.deepEqual(inspect.unread, ['M0'])
  const confirm = (sequence = '21') => ['handoff', 'confirm', ...handoff, ...position(),
    '--claim', recovered.claim, '--sequence', sequence]
  assert.equal(invoke(main, ...confirm()).error, 'ORCA_UNREAD')
  assert.equal(ok(main, 'status').claims.length, 3)
  ok(other, 'progress', ...w2, '--stopped', '--message', '停写')
  ok(main, 'control', 'resume', ...run, '--pause', '1', '--source', '授权继续')
  assert.equal(invoke(main, ...confirm('20')).error, 'ORCA_CURSOR')
  assert.equal(invoke(main, ...confirm()).error, 'ORCA_UNREAD')
  host({unread: false, gap: true})
  assert.equal(invoke(main, ...confirm()).error, 'ORCA_GAP')
  host({gap: false, generation: 3})
  assert.equal(invoke(main, ...confirm()).error, 'ORCA_MISMATCH')
  host({generation: 2, extra: true})
  assert.equal(invoke(main, ...confirm()).error, 'ORCA_UNREAD')
  host({extra: false})
  process.env.ORCA_AGENT_SESSION_ID = 'stranger'
  assert.equal(invoke(main, ...confirm()).error, 'ORCA_MISMATCH')
  process.env.ORCA_AGENT_SESSION_ID = 'receiver'
  const finish = confirm()
  const next = ok(main, ...finish)
  assert.equal(ok(main, ...finish).binding, next.binding)
  assert.equal(next.run.generation, 2)
  assert.equal(readFileSync(log, 'utf8').split('run-use\n').length - 1, 1)
  assert.equal(invoke(main, 'progress', ...bound, '--message', '旧协调者').error, 'STALE_BINDING')
  const coordinator = ['--binding', next.binding]
  const replace = ['reassign', ...coordinator, '--dispatch', first.receipt.dispatch, ...position(),
    '--worker', 'replacement', ...source, '--stopped', '--evidence', '原执行进程退出']
  host({sequence: 22, unread: true})
  assert.equal(invoke(main, ...replace).error, 'ORCA_UNREAD')
  host({unread: false})
  const transfer = ok(main, ...replace)
  const replacement = ok(peer, ...joinArgs(transfer, 'replacement'))
  assert.equal(replacement.run.candidate, 'saved')
  assert.equal(sessionCli(peer, 'S')('progress', '--message', '旧 Worker'), 'STALE_BINDING')
  for (const [tree, worker, candidate] of [[peer, ['--binding', replacement.binding], 'saved'], [other, w2, 'ui']]) {
    const recovery = ok(tree, 'resume', ...worker, ...position())
    ok(tree, 'resume', ...worker, '--confirm', recovery.confirm)
    const report = ok(tree, 'complete', ...worker, '--message', '验证', '--candidate', candidate,
      '--stopped', '--settled', '已停', '--evidence', '已验')
    ok(main, 'close', ...coordinator, '--dispatch', report.run.dispatch, '--candidate', candidate, '--evidence', '采纳')
  }
  ok(main, 'complete', ...coordinator, '--message', '完成', '--candidate', 'final', '--stopped', '--settled', '已核实')
  assert.deepEqual(ok(main, 'status').claims, [])
})

function sessionCli(cwd, id) {
  const env = {...process.env, CODEX_THREAD_ID: id, ORCA_AGENT_SESSION_ID: id}
  const entry = fileURLToPath(new URL('../bin/jsk.mjs', import.meta.url))
  return (...args) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], {cwd, env, encoding: 'utf8'})
    assert.doesNotMatch(result.stdout, /"(binding|claim|invite|confirm)":/)
    const body = JSON.parse(result.stdout)
    if (body.error) return body.error
    assert.equal(result.status, 0, result.stderr)
    return body
  }
}

test('public CLI fences replaced workers, confirms the same round and hands off during pause', t => {
  const {base, main, peer} = workspace(t)
  const other = join(base, 'other')
  git(main, 'worktree', 'add', '-q', '-b', 'other', other)
  const a = sessionCli(main, 'lead')
  const b = sessionCli(main, 'replacement')
  const w1 = sessionCli(peer, 'worker')
  const w2 = sessionCli(other, 'sibling')
  const w3 = sessionCli(peer, 'substitute')
  const options = ['--task', 'a.md', '--coordinate', '2']
  const source = ['--source', '用户']
  const accept = ['accept', ...options, '--version', a('context', ...options).task.version,
    '--owner', 'A', '--stop', '核对后交还', ...source]
  const {run} = a(...accept)
  const ref = ['--run', run.id]
  const pos = () => ['--through', String(a('status').run.through)]
  assert.equal(a(...accept).execute, false)
  assert.equal(b('progress', '--message', '猜测身份'), 'STALE_BINDING')
  const reserve = (tree, worker, step) => {
    const receipt = a('dispatch', '--recipient', worker('status').session, ...pos(), '--step', step,
      '--tree', tree, '--worker', step, '--write', step, '--goal', step).receipt
    return ['accept', ...ref, '--dispatch', receipt.dispatch, '--owner', step]
  }
  assert.equal(a('dispatch', '--recipient', a('status').session, ...pos(), '--step', 'one',
    '--tree', peer, '--worker', 'alias', '--write', 'one', '--goal', 'one'), 'WRONG_RECIPIENT')
  const first = reserve(peer, w1, 'one')
  assert.equal(w3(...first), 'WRONG_RECIPIENT')
  assert.equal(w1(...first).run.generation, 1)
  const second = reserve(other, w2, 'two')
  assert.equal(w2(...second).run.generation, 1)
  w1('progress', '--message', '实现', '--candidate', 'one')
  w1('progress', '--stopped', '--message', '停写')
  const d = first[4]
  const change = a('reassign', '--dispatch', d, '--worker', 'new', ...pos(), ...source,
    '--recipient', w3('status').session, '--stopped', '--evidence', '已回读停写')
  assert.equal(change.receipt.dispatch, d)
  const next = w3('accept', ...ref, '--dispatch', d, '--owner', 'new')
  assert.equal(next.run.generation, 2)
  assert.equal(next.run.candidate, 'one')
  assert.equal(w1('progress', '--message', '越权'), 'STALE_BINDING')
  const read = w3('resume', ...pos())
  assert.equal(w2('progress', '--message', '继续', '--candidate', 'two').run.candidate, 'two')
  const confirm = ['resume', '--confirm', String(read.run.round)]
  assert.equal(w3(...confirm).run.recovering, false)
  const lead = a('resume', ...pos())
  assert.equal(w2('control', 'pause', ...ref, ...source).run.state, 'paused')
  assert.equal(a('resume', '--confirm', String(lead.run.round)), 'STALE_CONFIRMATION')
  const h = b('handoff', 'prepare', ...ref, ...pos(), ...source, '--isolated', '--evidence', '原协调者已隔离')
  const transfer = [...ref, ...source, '--handoff', h.run.handoff.id]
  const claim = ['handoff', 'claim', ...transfer, ...pos(), '--owner', 'B', '--request', 'to-b']
  assert.equal(a(...claim), 'WRONG_RECIPIENT')
  assert.equal(b(...claim).run.handoff.state, 'claimed')
  const confirmed = b('handoff', 'confirm', ...transfer, ...pos())
  assert.equal(confirmed.run.state, 'paused')
  assert.ok(confirmed.run.stopped)
  assert.equal(b(...claim).execute, false)
  const lift = ['control', 'resume', ...ref, ...source, '--pause']
  assert.equal(a(...lift, '1'), 'STALE_BINDING')
  assert.equal(b(...lift, '0'), 'STALE_CONTROL')
  assert.equal(b(...lift, '1').run.state, 'active')
  for (const worker of [w2, w3]) {
    const restored = worker('resume', ...pos())
    const {candidate, dispatch} = worker('resume', '--confirm', String(restored.run.round)).run
    assert.equal(worker('complete', '--stopped', '--message', '交还', '--candidate', candidate,
      '--evidence', '已核对', '--settled', '无在途').run.state, 'reported')
    assert.ok(b('close', '--dispatch', dispatch, '--candidate', candidate, '--evidence', '采纳').receipt)
  }
  assert.equal(b('complete', '--message', '完成', '--stopped', '--settled', '无在途', '--candidate', 'final').run.held, false)
})
