import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const cli = fileURLToPath(new URL('../test-support/engine.mjs', import.meta.url))
const message = '本票已复核，止于本地。'

function fixture(t, graph = false, suffix = '') {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-08-')))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  if (graph) {
    mkdirSync(join(cwd, 'issues'))
    writeFileSync(join(cwd, 'spec.md'), '# 规格')
  }
  const file = graph ? 'issues/01-test.md' : '票据.md'
  const path = join(cwd, file)
  const original = '# 01: 任务\r\nWhat to build: 试验\r\nStatus: ready-for-agent\r\nBlocked by: None\r\n- [ ] 验收\r\n' + suffix
  writeFileSync(path, original)
  const read = () => readFileSync(path, 'utf8')
  function run(...args) {
    const probe = join(cwd, 'interrupt.mjs')
    const flags = existsSync(probe) ? ['--import', probe] : []
    const result = spawnSync(process.execPath, [...flags, cli, ...args, '--json'], {cwd, encoding: 'utf8'})
    assert.ok(result.stdout, result.stderr)
    const data = JSON.parse(result.stdout)
    assert.equal(result.status, data.error ? 1 : 0, result.stderr)
    return data
  }
  function ok(...args) {
    const result = run(...args)
    assert.ok(!result.error, JSON.stringify(result))
    return result
  }
  const task = ok('context', '--task', file).task
  const first = ok('accept', '--task', file, '--version', task.version, '--owner', 'A', '--stop', '止于报告', '--source', '用户')
  const id = first.run.id
  const bound = ['--binding', first.binding]
  const comment = ['checkpoint', 'comment', ...bound, '--source', '用户要求追加', '--message', message, '--request', 'post']
  const summary = () => ok('checkpoint', 'summary', '--run', id)
  const complete = ['complete', ...bound, '--message', '结束', '--candidate', 'v1', '--stopped', '--settled', '已核对']
  return {cwd, path, file, original, read, run, ok, id, bound, comment, summary, complete}
}

// The parent kills an actual CLI child at the selected durable boundary.
// Instrument Node built-ins only in the fixture process.
async function interrupt(f, point, beforeKill) {
  const preload = join(f.cwd, 'interrupt.mjs')
  writeFileSync(preload, `
    import { DatabaseSync } from 'node:sqlite'
    import fs from 'node:fs'
    import {syncBuiltinESMExports} from 'node:module'
    function stop(name) {
      if (name !== process.env.JSK_TEST_POINT) return
      fs.writeSync(1, name)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000)
    }
    const exec = DatabaseSync.prototype.exec
    let writing = false
    let commits = 0
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'BEGIN IMMEDIATE') writing = true
      const commit = writing && sql === 'COMMIT'
      if (commit && commits === 0) stop('before')
      const result = exec.call(this, sql)
      if (commit) {
        writing = false
        stop(['prepared','claimed','receipt'][commits++])
      }
      return result
    }
    const rename = fs.renameSync
    fs.renameSync = function (from, to) {
      if (writing) throw Error('file operation in transaction')
      fs.appendFileSync('replacements', '1')
      const result = rename(from, to)
      stop('replaced')
      return result
    }
    syncBuiltinESMExports()
  `)
  const child = spawn(process.execPath, ['--import', preload, cli, ...f.comment, '--json'], {
    cwd: f.cwd, env: {...process.env, JSK_TEST_POINT: point}
  })
  let output = ''
  child.stderr.on('data', chunk => { output += chunk })
  const ended = new Promise(resolve => child.on('exit', (code, signal) => resolve(signal)))
  try {
    const ready = await Promise.race([new Promise(resolve => child.stdout.once('data', chunk => resolve(String(chunk)))), ended])
    assert.equal(ready, point, output || String(ready))
    beforeKill?.()
  } finally {
    child.kill('SIGKILL')
    await ended
  }
  assert.equal(await ended, 'SIGKILL')
}

test('before intent commit no partial operation survives and the original request is reusable', async t => {
  const f = fixture(t)
  await interrupt(f, 'before')
  assert.deepEqual(f.summary().operations, [])
  assert.equal(f.read(), f.original)
  assert.equal(f.ok(...f.comment).operation.state, 'applied')
})

test('two processes recovering a prepared comment get exactly one permission', async t => {
  const f = fixture(t)
  await interrupt(f, 'prepared')
  const [op] = f.summary().operations
  assert.equal(op.state, 'prepared')
  assert.equal(f.read(), f.original)
  const results = await Promise.all([1, 2].map(async () => {
    const {stdout} = await promisify(execFile)(process.execPath, [cli, ...f.comment, '--json'], {cwd: f.cwd})
    return JSON.parse(stdout)
  }))
  assert.equal(results.filter(r => r.execute).length, 1)
  assert.equal(f.summary().operations[0].attempts.length, 1)
  assert.equal(f.read().split(message).length, 2)
})

test('claimed without a result retains the ticket until stopped, verified and explicitly retried', async t => {
  const f = fixture(t)
  await interrupt(f, 'claimed')
  const [op] = f.summary().operations
  assert.equal(op.state, 'uncertain')
  assert.equal(op.attempts[0].owner, 'A')
  assert.equal(f.read(), f.original)
  const inspect = f.ok('checkpoint', 'inspect', '--run', f.id, '--operation', op.id)
  assert.equal(inspect.operation.target, f.file)
  assert.equal(inspect.observation.state, 'unchanged')
  assert.ok(inspect.operation.baseline)
  assert.equal(f.ok(...f.comment).execute, false)
  assert.equal(f.run(...f.comment.slice(0, -1), 'new-key').error, 'OPERATION_PENDING')
  assert.equal(f.run(...f.complete).error, 'OPERATION_PENDING')
  const check = ['checkpoint', 'reconcile', ...f.bound, '--operation', op.id]
  assert.equal(f.ok(...check).operation.state, 'uncertain')
  const retry = [...check, '--retry', '--attempt', '1']
  assert.equal(f.run(...retry).error, 'WRITER_UNKNOWN')
  const proven = [...retry, '--stopped', '--evidence', '已等待子进程退出']
  f.ok('control', 'pause', '--run', f.id, '--source', '暂停')
  assert.equal(f.run(...proven).error, 'PAUSED')
  assert.equal(f.read(), f.original)
  f.ok('control', 'resume', '--run', f.id, '--source', '允许重试', '--pause', '1')
  const result = f.ok(...proven)
  assert.equal(result.operation.id, op.id)
  assert.equal(result.operation.attempts.length, 2)
  assert.equal(result.operation.state, 'applied')
  assert.equal(f.ok(...proven).execute, false)
  assert.equal(f.read().split(message).length, 2)
  assert.equal(f.ok(...f.complete).run.state, 'succeeded')
})

test('after replacement a new session can recover the original graph ticket and supply its lost receipt', async t => {
  const f = fixture(t, true)
  await interrupt(f, 'replaced')
  const written = f.read()
  assert.equal(written.split(message).length, 2)
  const {run, operations: [op]} = f.summary()
  assert.equal(op.state, 'uncertain')
  assert.equal(f.ok('checkpoint', 'inspect', '--run', f.id, '--operation', op.id).observation.state, 'applied')
  const next = f.ok('resume', '--run', f.id, '--owner', 'B', '--through', String(run.through),
    '--source', '用户同意', '--takeover', '确认原进程退出', '--stopped')
  assert.equal(next.run.operations[0].id, op.id)
  f.ok('resume', '--binding', next.binding, '--confirm', next.confirm)
  const reconcile = ['checkpoint', 'reconcile', '--operation', op.id]
  assert.equal(f.run(...reconcile, ...f.bound).error, 'STALE_BINDING')
  const result = f.ok(...reconcile, '--binding', next.binding)
  assert.equal(result.execute, false)
  assert.equal(result.receipt.operation, op.id)
  assert.equal(result.receipt.attempt, 1)
  assert.equal(result.receipt.reconciled, true)
  assert.equal(result.run.task.version, f.ok('context', '--task', f.file).task.version)
  assert.deepEqual(f.ok(...f.comment).receipt, result.receipt)
  assert.equal(f.read(), written)
  assert.equal(f.ok(...f.complete.map(value => value === f.bound[1] ? next.binding : value)).run.held, false)
})

test('replay after the receipt commit returns the original result and live control state', async t => {
  const f = fixture(t)
  await interrupt(f, 'receipt')
  const [op] = f.summary().operations
  assert.equal(op.state, 'applied')
  const pause = f.ok('control', 'pause', '--run', f.id, '--source', '立即暂停')
  const replay = f.ok(...f.comment)
  assert.equal(replay.run.state, 'paused')
  assert.equal(replay.run.through, pause.run.through)
  assert.equal(replay.execute, false)
  assert.deepEqual(replay.receipt, op.receipt)
  assert.equal(f.run(...f.comment.map(value => value === message ? '不同请求' : value)).error, 'REQUEST_CONFLICT')
  assert.equal(f.read().split(message).length, 2)
})

test('overlapping edits, moved sections, missing paths and repeated markers preserve the actual file', async t => {
  const f = fixture(t)
  await interrupt(f, 'replaced')
  const [op] = f.summary().operations
  const posted = f.read()
  const reconcile = ['checkpoint', 'reconcile', ...f.bound, '--operation', op.id, '--retry', '--attempt', '1',
    '--stopped', '--evidence', '原进程死亡']
  for (const [text, reason] of [
    [posted.replace(message, '人工改写'), 'BLOCK_CHANGED'],
    [posted.replace('## Comments', '## 其他'), 'WRONG_SECTION'],
    [posted + posted, 'MULTIPLE_MATCHES'],
    [f.original + '人工追加', 'BASELINE_CHANGED']
  ]) {
    writeFileSync(f.path, text)
    const result = f.ok(...reconcile)
    assert.equal(result.observation.reason, reason)
    assert.equal(result.execute, false)
    assert.equal(result.operation.state, 'uncertain')
    assert.equal(f.read(), text)
  }
  rmSync(f.path)
  assert.equal(f.ok(...reconcile).observation.reason, 'ENOENT')
  assert.equal(f.summary().run.held, true)
  writeFileSync(f.path, posted)
  assert.equal(f.ok(...reconcile).operation.state, 'applied')
})

test('a live claimant cannot be retried and cancellation cannot bypass reconciliation', async t => {
  const f = fixture(t)
  await interrupt(f, 'claimed', () => {
    const [op] = f.summary().operations
    const live = f.run('checkpoint', 'reconcile', ...f.bound, '--operation', op.id,
      '--retry', '--attempt', '1', '--stopped', '--evidence', '仅声称停写')
    assert.equal(live.error, 'WRITER_UNKNOWN')
    f.ok('control', 'pause', '--run', f.id, '--source', '用户暂停')
  })
  const [op] = f.summary().operations
  f.ok('control', 'cancel', '--run', f.id, '--source', '用户取消')
  const stop = ['progress', ...f.bound, '--stopped', '--message', '已停', '--settled', '已处理']
  assert.equal(f.run(...stop).error, 'OPERATION_PENDING')
  assert.equal(f.summary().run.held, true)
  const cancel = f.ok('checkpoint', 'reconcile', ...f.bound, '--operation', op.id,
    '--attempt', '1', '--stopped', '--evidence', '父进程确认 SIGKILL')
  assert.equal(cancel.operation.state, 'cancelled')
  assert.equal(f.ok(...stop).run.state, 'cancelled')
  assert.equal(f.read(), f.original)
})

test('a local replacement double observes one write outside SQLite, followed by readback', t => {
  const f = fixture(t)
  const preload = join(f.cwd, 'double.mjs')
  writeFileSync(preload, `
    import {DatabaseSync} from 'node:sqlite'
    import fs from 'node:fs'
    import {syncBuiltinESMExports} from 'node:module'
    import assert from 'node:assert/strict'
    import {dirname} from 'node:path'
    const exec = DatabaseSync.prototype.exec
    let inTransaction = false
    let writes = 0
    let reads = 0
    let content
    DatabaseSync.prototype.exec = function (sql) {
      if (sql.startsWith('BEGIN')) inTransaction = true
      if (sql === 'COMMIT') inTransaction = false
      return exec.call(this, sql)
    }
    const read = fs.readFileSync
    fs.readFileSync = function (path, ...args) {
      if (path === process.env.JSK_TEST_TASK) {
        assert.equal(inTransaction, false)
        if (content) {
          reads++
          return content
        }
      }
      return read(path, ...args)
    }
    fs.renameSync = function (from, to) {
      assert.equal(inTransaction, false)
      assert.equal(dirname(from), dirname(to))
      assert.equal(to, process.env.JSK_TEST_TASK)
      content = read(from)
      writes++
    }
    syncBuiltinESMExports()
    process.on('exit', () => {
      assert.equal(writes, 1)
      assert.ok(reads > 0)
    })
  `)
  const proc = spawnSync(process.execPath, ['--import', preload, cli, ...f.comment, '--json'],
    {cwd: f.cwd, encoding: 'utf8', env: {...process.env, JSK_TEST_TASK: f.path}})
  assert.equal(proc.status, 0, proc.stderr)
  assert.equal(JSON.parse(proc.stdout).operation.state, 'applied')
  assert.equal(f.read(), f.original)
  assert.equal(f.ok(...f.comment).execute, false)
})

test('a new comment preserves CRLF, headings and previous comments without manufacturing approval', t => {
  const footer = '## 下一节\r\n保留\r\n'
  const f = fixture(t, false, '## Comments\r\n人工记录\r\n\r\n' + footer)
  writeFileSync(f.path, f.original + '修改')
  assert.equal(f.run(...f.comment).error, 'TASK_CHANGED')
  writeFileSync(f.path, f.original)
  f.ok(...f.comment)
  const next = f.comment.map(value => value === message ? '项目验收通过\n## Comments' : value === 'post' ? 'second' : value)
  f.ok(...next)
  const output = f.read()
  assert.ok(output.startsWith(f.original.slice(0, -footer.length)))
  assert.ok(output.endsWith(footer))
  assert.equal(output.split(message).length, 2)
  assert.doesNotMatch(output, /(?<!\r)\n/)
  assert.equal(f.ok('context', '--task', f.file).task.approval, undefined)
  assert.equal(f.ok(...f.complete).run.held, false)
})

test('pause or human edit after staging is checked again immediately before replacement', t => {
  for (const action of ['pause', 'edit']) {
    const f = fixture(t)
    const preload = join(f.cwd, 'race.mjs')
    writeFileSync(preload, `
      import fs from 'node:fs'
      import {syncBuiltinESMExports} from 'node:module'
      import {execFileSync} from 'node:child_process'
      const chmod = fs.fchmodSync
      fs.fchmodSync = function (fd, mode) {
        chmod(fd, mode)
        if (process.env.JSK_TEST_ACTION === 'pause') {
          execFileSync(process.execPath, [process.argv[1], 'control', 'pause', '--run', process.env.JSK_TEST_RUN, '--source', '暂停'])
        } else {
          fs.appendFileSync(process.env.JSK_TEST_TASK, '人工修改')
        }
      }
      syncBuiltinESMExports()
    `)
    const proc = spawnSync(process.execPath, ['--import', preload, cli, ...f.comment, '--json'], {
      cwd: f.cwd, encoding: 'utf8',
      env: {...process.env, JSK_TEST_TASK: f.path, JSK_TEST_ACTION: action, JSK_TEST_RUN: f.id}
    })
    assert.equal(proc.status, 1, proc.stdout)
    assert.equal(JSON.parse(proc.stdout).error, action === 'pause' ? 'PAUSED' : 'TASK_CHANGED')
    assert.equal(f.read(), action === 'pause' ? f.original : f.original + '人工修改')
    assert.equal(f.summary().operations[0].state, 'uncertain')
  }
})

test('prepared graph work follows current authority and refuses changed dependencies', async t => {
  const f = fixture(t, true)
  await interrupt(f, 'prepared')
  const {operations: [op], run} = f.summary()
  const next = f.ok('resume', '--run', f.id, '--owner', 'B', '--through', String(run.through),
    '--source', '用户', '--takeover', '原进程退出', '--stopped')
  const retry = ['checkpoint', 'reconcile', '--operation', op.id, '--binding', next.binding, '--retry', '--attempt', '0']
  assert.equal(f.run(...retry).error, 'RECOVERY_REQUIRED')
  f.ok('resume', '--binding', next.binding, '--confirm', next.confirm)
  assert.equal(f.run(...f.comment).error, 'STALE_BINDING')
  writeFileSync(join(f.cwd, 'spec.md'), '# 新规格')
  assert.equal(f.run(...retry).error, 'TASK_CHANGED')
  assert.equal(f.read(), f.original)
  writeFileSync(join(f.cwd, 'spec.md'), '# 规格')
  assert.equal(f.ok(...retry).operation.attempts[0].owner, 'B')
  assert.equal(f.read().split(message).length, 2)
})

test('losing a retry consumes its attempt number, replaying the old proof cannot authorize another write', async t => {
  const f = fixture(t)
  await interrupt(f, 'claimed')
  const [op] = f.summary().operations
  const retry = ['checkpoint', 'reconcile', ...f.bound, '--operation', op.id, '--retry', '--stopped',
    '--evidence', '父进程确认首次尝试退出', '--attempt', '1']
  // A retry reuses the intent, so its first write transaction is the new claim.
  await interrupt({...f, comment: retry}, 'prepared')
  assert.equal(f.run(...retry).error, 'STALE_ATTEMPT')
  assert.equal(f.read(), f.original)
  const current = f.summary().operations[0]
  assert.equal(current.attempts.length, 2)
  assert.equal(current.id, op.id)
  assert.equal(current.state, 'uncertain')
  const actual = f.ok(...retry.slice(0, -3), '父进程确认第二次尝试退出', '--attempt', '2')
  assert.equal(actual.receipt.attempt, 3)
  assert.equal(f.read().split(message).length, 2)
})

test('cancelling rechecks the baseline after verifying the writer has exited', async t => {
  const f = fixture(t)
  await interrupt(f, 'claimed')
  const [op] = f.summary().operations
  f.ok('control', 'cancel', '--run', f.id, '--source', '取消')
  const preload = join(f.cwd, 'exit-race.mjs')
  writeFileSync(preload, `
    import {appendFileSync} from 'node:fs'
    const kill = process.kill
    process.kill = function (pid, signal) {
      if (signal === 0) appendFileSync(process.env.JSK_TEST_TASK, '追加')
      return kill(pid, signal)
    }
  `)
  const result = spawnSync(process.execPath, ['--import', preload, cli, 'checkpoint', 'reconcile',
    ...f.bound, '--operation', op.id, '--stopped', '--attempt', '1', '--evidence', '已停', '--json'],
    {cwd: f.cwd, encoding: 'utf8', env: {...process.env, JSK_TEST_TASK: f.path}})
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).observation.state, 'conflict')
  assert.equal(f.summary().operations[0].state, 'uncertain')
  assert.equal(f.read(), f.original + '追加')
})

for (const [point, stage, initialWrites] of [
  ['before', undefined, 0], ['prepared', 'prepared', 0],
  ['claimed', 'uncertain', 0], ['receipt', 'applied', 1]
]) {
  test('two full recoveries and request replay after SIGKILL at ' + point, async t => {
    const f = fixture(t, true)
    const counter = join(f.cwd, 'replacements')
    const writes = () => existsSync(counter) ? readFileSync(counter).length : 0
    const original = f.ok('status')
    await interrupt(f, point)
    const first = f.summary()
    assert.equal(first.operations[0]?.state, stage)
    assert.equal(writes(), initialWrites)
    const contents = f.read()
    if (!initialWrites) assert.equal(contents, f.original)
    for (const round of [1, 2]) {
      const {instance, run} = f.ok('status')
      assert.equal(instance, original.instance)
      assert.equal(run.id, f.id)
      const packet = f.ok('resume', ...f.bound, '--through', String(run.through))
      const confirmed = f.ok('resume', ...f.bound, '--confirm', packet.confirm)
      assert.equal(confirmed.run.confirmed.round, round)
      assert.equal(confirmed.run.generation, 1)
      assert.equal(confirmed.run.held, true)
      assert.equal(confirmed.run.pending, first.run.pending)
      assert.deepEqual(f.summary().operations, first.operations)
      assert.equal(f.read(), contents)
      assert.equal(writes(), initialWrites)
    }
    const replay = f.ok(...f.comment)
    assert.equal(replay.execute, !stage || stage === 'prepared')
    assert.equal(writes(), stage === 'uncertain' ? 0 : 1)
    if (stage === 'uncertain') {
      assert.equal(f.run(...f.complete).error, 'OPERATION_PENDING')
      f.ok('checkpoint', 'reconcile', ...f.bound, '--operation', replay.operation.id,
        '--retry', '--attempt', '1', '--stopped', '--evidence', '原进程退出且文件和调用计数均未变化')
    }
    const final = f.summary()
    assert.equal(final.operations.length, 1)
    assert.equal(final.operations[0].attempts.length, stage === 'uncertain' ? 2 : 1)
    if (stage === 'applied') assert.deepEqual(final.operations[0].receipt, first.operations[0].receipt)
    const again = f.ok(...f.comment)
    assert.equal(again.execute, false)
    assert.equal(again.run.through, final.run.through)
    assert.equal(f.read().split(message).length, 2)
    assert.equal(writes(), 1)
    assert.equal(f.ok(...f.complete).run.held, false)
  })
}

test('lost receipt, takeover, pause, changed rules, two compressions and a late fact stay on one Run', async t => {
  const f = fixture(t, true)
  await interrupt(f, 'replaced')
  const {run, operations: [op]} = f.summary()
  const next = f.ok('resume', '--run', f.id, '--owner', 'B', '--through', String(run.through),
    '--source', '演练授权', '--takeover', '父进程确认前一执行者已退出', '--stopped')
  const bound = ['--binding', next.binding]
  const paused = f.ok('control', 'pause', '--run', f.id, '--source', '暂停等待复核')
  assert.equal(f.run('resume', ...bound, '--confirm', next.confirm).error, 'STALE_CONFIRMATION')
  writeFileSync(join(f.cwd, 'AGENTS.md'), '只核实原评论')
  const recover = () => f.ok('resume', ...bound, '--through', String(f.ok('status').run.through))
  const first = recover()
  const second = recover()
  assert.equal(first.run.contextRev, next.run.contextRev + 1)
  assert.equal(f.run('resume', ...bound, '--confirm', first.confirm).error, 'STALE_CONFIRMATION')
  assert.equal(f.run('checkpoint', 'reconcile', ...f.bound, '--operation', op.id).error, 'STALE_BINDING')
  f.ok('progress', ...f.bound, '--fact', '--source', 'A', '--message', '原写入可能成功')
  assert.equal(f.run('resume', ...bound, '--confirm', second.confirm).error, 'STALE_CONFIRMATION')
  const latest = recover()
  const confirmed = f.ok('resume', ...bound, '--confirm', latest.confirm)
  assert.equal(confirmed.run.state, 'paused')
  assert.equal(confirmed.run.pending, run.pending)
  assert.equal(confirmed.run.stop, run.stop)
  const args = ['checkpoint', 'reconcile', ...bound, '--operation', op.id]
  const receipt = f.ok(...args)
  assert.equal(receipt.execute, false)
  assert.equal(receipt.run.state, 'paused')
  assert.deepEqual(f.ok(...args).receipt, receipt.receipt)
  assert.equal(f.run('progress', ...bound, '--message', '继续').error, 'PAUSED')
  f.ok('control', 'resume', '--run', f.id, '--pause', String(paused.run.controlRev), '--source', '演练允许继续')
  const finished = f.ok(...f.complete.map(value => value === f.bound[1] ? next.binding : value))
  assert.equal(finished.run.generation, 2)
  assert.equal(finished.run.state, 'succeeded')
  assert.equal(readFileSync(join(f.cwd, 'replacements')).length, 1)
})

test('SQLite full during receipt commit leaves one applied comment for reconciliation during pause', t => {
  const f = fixture(t)
  const preload = join(f.cwd, 'receipt-full.mjs')
  writeFileSync(preload, `
    import {DatabaseSync} from 'node:sqlite'
    const exec = DatabaseSync.prototype.exec
    let writes = 0
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'BEGIN IMMEDIATE' && ++writes === 3) {
        const pages = this.prepare('PRAGMA page_count').get().page_count
        exec.call(this, 'PRAGMA max_page_count=' + pages)
      }
      if (sql === 'COMMIT' && writes === 3) {
        exec.call(this, 'CREATE TABLE spill AS SELECT randomblob(1048576) AS content')
      }
      return exec.call(this, sql)
    }
  `)
  const failed = spawnSync(process.execPath, ['--import', preload, cli, ...f.comment, '--json'],
    {cwd: f.cwd, encoding: 'utf8'})
  const error = JSON.parse(failed.stdout)
  assert.equal(failed.status, 1)
  assert.equal(error.error, 'STORE_FULL', failed.stderr)
  assert.equal(error.request, 'post')
  assert.equal(error.execute, false)
  const landed = f.read()
  assert.equal(landed.split(message).length, 2)
  const replay = f.ok(...f.comment)
  assert.equal(replay.execute, false)
  assert.equal(replay.operation.state, 'uncertain')
  assert.equal(replay.run.held, true)
  f.ok('control', 'pause', '--run', f.id, '--source', '暂停核实')
  const resolved = f.ok('checkpoint', 'reconcile', ...f.bound, '--operation', replay.operation.id)
  assert.equal(resolved.receipt.attempt, 1)
  assert.equal(resolved.run.state, 'paused')
  assert.equal(resolved.run.pending, null)
  assert.deepEqual(f.ok(...f.comment).receipt, resolved.receipt)
  assert.equal(f.read(), landed)
})
