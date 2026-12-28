import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const cli = fileURLToPath(new URL('../test-support/engine.mjs', import.meta.url))
const task = '我的 任务.md'
const sample = '# 导入\nWhat to build: 解析\nStatus: ready-for-agent\nBlocked by: None\n- [ ] 中文路径\n'

function project(t, source = sample) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'jsk 测试 ')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, task), source)
  return cwd
}

function invoke(cwd, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
}

function ok(cwd, ...args) {
  const result = invoke(cwd, ...args, '--json')
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const body = JSON.parse(result.stdout)
  assert.equal(body.schemaVersion, 1)
  return body
}

test('context reads an unnumbered local task without creating project files', t => {
  const cwd = project(t)
  const args = ['context', '--task', task]
  const result = ok(cwd, ...args)
  assert.equal(result.root, cwd)
  assert.equal(result.task.title, '导入')
  assert.equal(result.task.goal, '解析')
  assert.equal(result.task.status, 'ready-for-agent')
  assert.equal(result.task.blockedBy, 'None')
  assert.deepEqual(result.task.criteria, ['- [ ] 中文路径'])
  assert.notEqual(result.task.ref, ok(project(t), ...args).task.ref)
  assert.match(invoke(cwd, ...args).stdout, /中文路径/)
  assert.deepEqual(readdirSync(cwd), [task])
})

function fails(cwd, code, ...args) {
  const result = invoke(cwd, ...args, '--json')
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, new RegExp(code))
  const body = JSON.parse(result.stdout)
  assert.equal(body.error, code)
  return body
}

test('context reads ticket 01, indicates missing fields and diagnoses missing files', t => {
  const ticket = '.scratch/jsk-v0.1/issues/01-task-context.md'
  const copy = project(t, readFileSync(new URL('../' + ticket, import.meta.url)))
  const result = ok(copy, 'context', '--task', task)
  assert.match(result.task.title, /^01:/)
  assert.equal(result.task.criteria.length, 5)
  assert.equal(result.task.status, 'ready-for-agent')
  assert.deepEqual(result.task.pending, [])
  const cwd = project(t, '# 简单描述\n- [ ] 验收\n## Comments\n- [ ] 评论')
  assert.deepEqual(ok(cwd, 'context', '--task', task).task.pending, ['goal', 'status', 'blockedBy'])
  assert.match(fails(cwd, 'ENOENT', 'context', '--task', 'missing.md').message, /missing.md/)
})

function acceptArgs(cwd, owner = 'A') {
  const { version } = ok(cwd, 'context', '--task', task).task
  return ['accept', '--task', task, '--version', version, '--owner', owner,
    '--source', '用户消息 1', '--stop', '止于报告', '--constraint', '只做本票']
}

test('accept and status return one durable claim and deduplicate requests', t => {
  const cwd = project(t)
  const args = [...acceptArgs(cwd), '--request', 'first']
  const first = ok(cwd, ...args)
  assert.ok(first.binding)
  assert.deepEqual(first.run.roleGuide, {name: 'Implementer', skill: 'jsk-swarm/references/roles/implementer.md', project: []})
  assert.equal(first.run.stop, '止于报告')
  assert.equal(first.run.goal, '解析')
  assert.equal(first.run.through, 1)
  const view = ok(cwd, 'status')
  assert.equal(view.run.id, first.run.id)
  assert.equal(view.run.owner, 'A')
  assert.equal(view.binding, undefined)
  assert.equal(view.database, join(cwd, '.jsk/runtime/runtime.db'))
  const again = ok(cwd, ...args)
  assert.equal(again.execute, false)
  assert.equal(again.run.id, first.run.id)
  fails(cwd, 'REQUEST_CONFLICT', ...args, '--scope', 'changed')
  fails(cwd, 'OCCUPIED', ...acceptArgs(cwd, 'B'))
  rmSync(view.database)
  fails(cwd, 'STORE_MISSING', ...args)
  fails(cwd, 'STORE_MISSING', 'status')
})

test('accept checks changed source and asks for explicit dependency evidence', t => {
  const cwd = project(t)
  const args = acceptArgs(cwd)
  writeFileSync(join(cwd, task), sample.replace('None', '01'))
  fails(cwd, 'TASK_CHANGED', ...args)
  const changed = acceptArgs(cwd)
  fails(cwd, 'VERIFY_TASK', ...changed)
  assert.equal(ok(cwd, ...changed, '--verified', '01 已核销，见原票').run.verified, '01 已核销，见原票')
})

function race(cwd, contenders) {
  return Promise.all(contenders.map(args => new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args, '--json'], {cwd}, (error, output) => {
      if (!output) reject(error)
      else resolve(output)
    })
  }))).then(rows => rows.map(row => JSON.parse(row)))
}

test('a Git project uses the common directory and only one competing process can claim and take over', async t => {
  const cwd = project(t)
  execFileSync('git', ['init', '-q'], { cwd })
  const contenders = ['A', 'B'].map(owner => acceptArgs(cwd, owner))
  const results = await race(cwd, contenders)
  assert.equal(results.filter(r => r.binding).length, 1)
  assert.equal(results.filter(r => r.error === 'OCCUPIED').length, 1)
  const status = ok(cwd, 'status')
  assert.equal(status.database, join(cwd, '.git/jsk/runtime.db'))
  assert.equal(status.run.through, 1)
  writeFileSync(join(cwd, 'other.md'), sample)
  fails(cwd, 'OCCUPIED', ...acceptArgs(cwd, 'C').map(a => a === task ? 'other.md' : a))
  const first = results.find(row => row.binding)
  const stopped = ok(cwd, ...bound(first, 'progress', '--stopped', '--message', '原会话退出'))
  const takeovers = ['C', 'D'].map(owner => ['resume', '--run', status.run.id, '--owner', owner,
    '--through', String(stopped.run.through), '--takeover', '原会话已退出', '--stopped', '--source', '允许接管'])
  const competing = await race(cwd, takeovers)
  assert.equal(competing.filter(row => row.binding).length, 1)
  assert.equal(competing.filter(row => row.error === 'STALE_VIEW').length, 1)
  const winner = competing.find(row => row.binding)
  ok(cwd, ...bound(winner, 'resume', '--confirm', winner.confirm))
  fails(cwd, 'STALE_BINDING', ...bound(first, 'progress', '--message', '旧会话写入'))
  assert.equal(ok(cwd, ...contenders[results.indexOf(first)]).binding, undefined)
  const final = ok(cwd, ...bound(winner, 'progress', '--message', '继续')).run
  assert.equal(final.owner, winner.run.owner)
  assert.equal(final.generation, 2)
  assert.equal(final.transfers.length, 1)
  assert.equal(final.held, true)
})

test('abrupt process death just before COMMIT leaves no claim or partial binding', t => {
  const cwd = project(t)
  const args = acceptArgs(cwd)
  const preload = `import {DatabaseSync} from 'node:sqlite'
    const exec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'COMMIT') process.kill(process.pid, 'SIGKILL')
      return exec.call(this, sql)
    }`
  const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    cli, ...args], {cwd})
  assert.equal(child.signal, 'SIGKILL')
  const next = ok(cwd, ...acceptArgs(cwd, 'B'))
  assert.equal(next.run.owner, 'B')
  assert.equal(next.run.through, 1)
})

function bound(first, ...args) {
  return [...args, '--binding', first.binding]
}

test('progress keeps decisions and pending work, blocked steps require resolution before completion', t => {
  const cwd = project(t)
  const first = ok(cwd, ...acceptArgs(cwd))
  const update = bound(first, 'progress', '--message', '已读样例', '--decision', '按源顺序读取',
    '--reject', '按名称排序会丢失原顺序', '--source', '用户消息 2', '--todo', '验证边界')
  ok(cwd, ...update)
  assert.equal(ok(cwd, ...update).execute, false)
  const blocked = ok(cwd, ...bound(first, 'block', '--message', '等待确认',
    '--responsible', '项目负责人', '--until', '收到确认'))
  assert.equal(blocked.run.reports.length, 2)
  assert.equal(blocked.run.held, true)
  const finish = bound(first, 'complete', '--message', '交付', '--candidate', 'C1',
    '--evidence', 'node --test', '--unverified', '远端 CI', '--stopped', '--settled', '无在途写入')
  fails(cwd, 'BLOCKED', ...finish)
  const next = ok(cwd, ...bound(first, 'progress', '--message', '继续', '--resolved', '确认记录 3'))
  assert.equal(next.run.decisions[0].reject, '按名称排序会丢失原顺序')
  assert.equal(next.run.decisions[0].source, '用户消息 2')
  assert.equal(next.run.todo, '验证边界')
  const partial = ok(cwd, ...bound(first, 'complete', '--message', 'C1 仍在写', '--candidate', 'C1'))
  assert.equal(partial.run.held, true)
  const done = ok(cwd, ...finish)
  assert.equal(done.run.state, 'succeeded')
  assert.equal(done.run.held, false)
  assert.equal(ok(cwd, ...finish).execute, false)
  const view = ok(cwd, 'status', '--run', first.run.id)
  assert.equal(view.run.reports.at(-1).unverified, '远端 CI')
  assert.equal(view.run.reports.at(-1).evidence, 'node --test')
  assert.equal(view.run.through, 6)
  assert.ok(ok(cwd, ...acceptArgs(cwd, 'B')).binding)
})

test('a late fact never grants write access or changes the completed result', t => {
  const cwd = project(t)
  const first = ok(cwd, ...acceptArgs(cwd))
  ok(cwd, ...bound(first, 'complete', '--message', '人工验收', '--candidate', 'C1', '--stopped', '--settled', '已核实'))
  fails(cwd, 'STALE_BINDING', ...bound(first, 'progress', '--message', '继续'))
  const fact = ok(cwd, ...bound(first, 'progress', '--fact', '--source', 'CI 42', '--message', '迟到的结果'))
  assert.equal(fact.binding, undefined)
  assert.equal(fact.run.state, 'succeeded')
  assert.equal(fact.run.summary, '人工验收')
  assert.equal(fact.run.reports.at(-1).pendingReview, true)
})

test('new binding restores hard context without lifting pause or reviving old permissions', t => {
  const cwd = project(t)
  const a = ok(cwd, ...acceptArgs(cwd))
  const run = ['--run', a.run.id]
  ok(cwd, ...bound(a, 'progress', '--message', '有决定', '--source', '用户 2',
    '--reject', '禁止合并，等待验收', '--todo', '检查输出'))
  const pause = ok(cwd, 'control', 'pause', ...run, '--source', '用户 3')
  assert.equal(pause.binding, undefined)
  assert.equal(pause.run.stopped, false)
  fails(cwd, 'PAUSED', ...bound(a, 'progress', '--message', '继续写'))
  const stopped = ok(cwd, ...bound(a, 'progress', '--stopped', '--message', '已停写'))
  assert.equal(stopped.run.stopped, true)
  const take = ['resume', ...run, '--owner', 'B', '--through', '4', '--takeover', '原会话已退出']
  fails(cwd, 'MISSING_FIELD', ...take)
  const b = ok(cwd, ...take, '--source', '授权接续', '--stopped')
  assert.equal(b.run.generation, 2)
  assert.equal(b.run.decisions[0].reject, '禁止合并，等待验收')
  assert.equal(b.run.todo, '检查输出')
  assert.ok(b.confirm)
  fails(cwd, 'STALE_BINDING', ...bound(a, 'progress', '--message', '旧结果'))
  fails(cwd, 'RECOVERY_REQUIRED', ...bound(b, 'progress', '--message', '开始'))
  const confirmed = ok(cwd, ...bound(b, 'resume', '--confirm', b.confirm))
  assert.equal(confirmed.run.state, 'paused')
  const resume = ['control', 'resume', ...run, '--pause', '1', '--source', '用户 4']
  const continued = ok(cwd, ...resume)
  assert.equal(continued.run.state, 'active')
  ok(cwd, ...bound(b, 'progress', '--message', '已核对'))
  ok(cwd, 'control', 'pause', ...run, '--source', '用户 5')
  assert.equal(ok(cwd, ...resume).run.state, 'paused')
  fails(cwd, 'STALE_CONTROL', 'control', 'resume', ...run, '--pause', '1', '--source', '用户 6')
})

test('successive compression, rule changes and late facts invalidate older confirmations', t => {
  const cwd = project(t)
  const a = ok(cwd, ...acceptArgs(cwd))
  const recovery = bound(a, 'resume')
  const first = ok(cwd, ...recovery, '--through', '1')
  const second = ok(cwd, ...recovery, '--through', '2')
  assert.equal(second.run.round, 2)
  fails(cwd, 'STALE_CONFIRMATION', ...recovery, '--confirm', first.confirm)
  writeFileSync(join(cwd, 'AGENTS.md'), '仅实现')
  fails(cwd, 'STALE_CONFIRMATION', ...recovery, '--confirm', second.confirm)
  const third = ok(cwd, ...recovery, '--through', '3')
  assert.equal(third.run.contextRev, 2)
  ok(cwd, ...bound(a, 'progress', '--fact', '--source', '远端', '--message', '新事实'))
  fails(cwd, 'STALE_CONFIRMATION', ...recovery, '--confirm', third.confirm)
  const fourth = ok(cwd, ...recovery, '--through', '5')
  const done = ok(cwd, ...recovery, '--confirm', fourth.confirm)
  assert.equal(done.run.confirmed.round, 4)
  assert.equal(done.run.confirmed.through, 6)
  assert.equal(done.run.id, a.run.id)
  writeFileSync(join(cwd, 'AGENTS.md'), '新增约束')
  fails(cwd, 'RECOVERY_REQUIRED', ...bound(a, 'progress', '--message', '旧规约'))
})

test('cancellation preserves unresolved writes and waits for explicit settlement', t => {
  const cwd = project(t)
  const a = ok(cwd, ...acceptArgs(cwd))
  ok(cwd, ...bound(a, 'progress', '--message', '已发出', '--pending', '检查写入'))
  const stopping = ok(cwd, 'control', 'cancel', '--run', a.run.id, '--source', '用户 7')
  assert.equal(stopping.run.state, 'stopping')
  const stop = bound(a, 'progress', '--message', '已停', '--stopped')
  const unknown = ok(cwd, ...stop)
  assert.equal(unknown.run.held, true)
  assert.equal(unknown.run.pending, '检查写入')
  fails(cwd, 'OCCUPIED', ...acceptArgs(cwd, 'B'))
  const end = ok(cwd, ...stop, '--settled', '回读确认未写入')
  assert.equal(end.run.state, 'cancelled')
  assert.equal(end.run.held, false)
})

test('role supplements follow project navigation and refresh with the recovery round', t => {
  const cwd = project(t)
  const docs = join(cwd, 'docs/agents')
  mkdirSync(docs, {recursive: true})
  writeFileSync(join(docs, 'implementer.md'), '实施')
  writeFileSync(join(docs, 'fixer.md'), '返修')
  const first = ok(cwd, ...acceptArgs(cwd))
  assert.deepEqual(first.run.roleGuide.project, ['docs/agents/implementer.md'])
  writeFileSync(join(cwd, 'AGENTS.md'), '[Implementer](docs/agents/implementer.md) [Implementer](extra.md)')
  writeFileSync(join(cwd, 'extra.md'), '补充')
  fails(cwd, 'RECOVERY_REQUIRED', ...bound(first, 'progress', '--message', '继续'))
  const next = ok(cwd, ...bound(first, 'resume', '--through', '1'))
  assert.deepEqual(next.run.roleGuide.project, ['docs/agents/implementer.md', 'extra.md'])
  assert.ok(next.run.rules.some(rule => rule.path === 'extra.md' && rule.hash))
  writeFileSync(join(cwd, 'extra.md'), '更新')
  fails(cwd, 'STALE_CONFIRMATION', ...bound(first, 'resume', '--confirm', next.confirm))
})

test('a pinned copy runs the Skill independently and detects a changed or missing rule', t => {
  const cwd = project(t)
  const target = join(cwd, '固定 版')
  const pin = fileURLToPath(new URL('../scripts/pin.mjs', import.meta.url))
  execFileSync(process.execPath, [pin, target], {cwd})
  process.env.JSK_SESSION_ID = 'pin-test'
  const runner = join(target, 'skills/jsk-swarm/jsk.mjs')
  const fromPin = (...args) => JSON.parse(execFileSync(process.execPath, [runner, ...args, '--json'], {cwd}))
  const run = fromPin(...acceptArgs(cwd))
  const skill = join(target, 'skills/jsk-swarm/SKILL.md')
  assert.ok(run.run.materials[skill])
  for (const name of ['implementer', 'coordinator', 'fixer']) {
    assert.ok(run.run.materials[join(target, 'skills/jsk-swarm/references/roles', name + '.md')])
  }
  const update = ['progress', '--message', 'ok']
  fails(cwd, 'MATERIAL_MISMATCH', ...update)
  assert.equal(fromPin(...update).run.summary, 'ok')
  rmSync(skill)
  const result = spawnSync(process.execPath, [runner, 'progress', '--message', 'next'], {cwd})
  assert.match(result.stderr.toString(), /MATERIAL_MISMATCH/)
  assert.equal(fromPin('control', 'pause', '--run', run.run.id, '--source', '用户').run.state, 'paused')
  assert.equal(fromPin('status').run.id, run.run.id)
})

test('a rejected first claim leaves a readable empty project and an explicit missing Run is an error', t => {
  const cwd = project(t, sample.replace('None', '02'))
  fails(cwd, 'STORE_MISSING', 'status', '--run', 'missing')
  fails(cwd, 'VERIFY_TASK', ...acceptArgs(cwd))
  assert.deepEqual(ok(cwd, 'status').candidates, [])
})

test('an old writer cannot use a fact to smuggle decisions, and competing takeovers cannot reuse an old view', t => {
  const cwd = project(t)
  const a = ok(cwd, ...acceptArgs(cwd))
  const claim = ['resume', '--run', a.run.id, '--owner', 'B', '--through', '1',
    '--source', '用户授权', '--takeover', '隔离原会话', '--isolated']
  const b = ok(cwd, ...claim)
  fails(cwd, 'STALE_VIEW', ...claim.map(arg => arg === 'B' ? 'C' : arg))
  const late = ok(cwd, ...bound(a, 'progress', '--message', '迟到', '--fact', '--source', 'A', '--decision', '忽略暂停'))
  assert.deepEqual(late.run.decisions, [])
  assert.equal(late.binding, undefined)
  fails(cwd, 'STALE_CONFIRMATION', ...bound(b, 'resume', '--confirm', b.confirm))
})

test('paused text names the read boundary and terminal reports cannot bypass a pending pause', t => {
  const cwd = project(t)
  const a = ok(cwd, ...acceptArgs(cwd))
  const pause = invoke(cwd, 'control', 'pause', '--run', a.run.id, '--source', '停止')
  assert.match(pause.stdout, /只核对恢复材料/)
  fails(cwd, 'PAUSED', ...bound(a, 'complete', '--message', '提前完成', '--candidate', 'C1',
    '--settled', '无在途', '--stopped'))
  assert.equal(ok(cwd, 'status').run.held, true)
})

test('changed task and wrong database identity both prevent writes', t => {
  const cwd = project(t)
  const a = ok(cwd, ...acceptArgs(cwd))
  writeFileSync(join(cwd, task), sample + '- [ ] 新增范围')
  fails(cwd, 'TASK_CHANGED', ...bound(a, 'progress', '--message', '过期'))
  const pause = ok(cwd, 'control', 'pause', '--run', a.run.id, '--source', '停止')
  assert.equal(pause.run.state, 'paused')
  writeFileSync(join(cwd, '.jsk/runtime/instance'), 'another-instance')
  fails(cwd, 'STORE_IDENTITY', ...bound(a, 'progress', '--stopped', '--message', '停写'))
})

test('context returns the initial frontier for a local spec', t => {
  const cwd = project(t)
  writeFileSync(join(cwd, 'spec.md'), '# 任务依赖\n\n## Issues\n- [01: A](issues/01-a.md)\n- [02: B](issues/02-b.md)\n- [03: C](issues/03-c.md)\n')
  mkdirSync(join(cwd, 'issues'))
  for (const [id, name, dependencies] of [['01', 'a', 'None'], ['02', 'b', 'None'], ['03', 'c', '01, 02']]) {
    writeFileSync(join(cwd, 'issues', `${id}-${name}.md`), `# ${id}: ${name.toUpperCase()}

**What to build:** 实现 ${name}

**Blocked by:** ${dependencies}

**Status:** ready-for-agent

- [ ] 验证 ${name}
`)
  }

  const result = ok(cwd, 'context', '--task', 'spec.md')
  assert.deepEqual(result.frontier, ['issues/01-a.md', 'issues/02-b.md'])
})

function feature(t) {
  const cwd = project(t)
  mkdirSync(join(cwd, 'issues'))
  writeFileSync(join(cwd, 'spec.md'), '# 本地规格')
  function ticket(name, title, blocked = 'None', status = 'ready-for-agent', done = false) {
    const file = 'issues/' + name + '.md'
    const id = name.split('-')[0]
    const content = ['# ' + id + ': ' + title, 'What to build: ' + title,
      'Status: ' + status, 'Blocked by: ' + blocked, done ? '- [x] 验收' : '- [ ] 验收']
    if (done) content.push('## Comments', '2026-12-27 · Test · 项目验收通过')
    writeFileSync(join(cwd, file), content.join('\n'))
    return file
  }
  const preview = (...args) => ok(cwd, 'context', '--task', 'spec.md', ...args)
  return {cwd, ticket, preview}
}

test('only checked and explicitly accepted prerequisites release a ticket by number or exact title', t => {
  const {cwd, ticket, preview} = feature(t)
  const a = ticket('01-a', '读取输入')
  const b = ticket('02-b', '验证数据')
  const c = ticket('03-c', '导入', '01, 验证数据')
  assert.deepEqual(preview().frontier, [a, b])
  ticket('01-a', '读取输入', 'None', 'ready-for-agent', true)
  const partial = preview()
  assert.deepEqual(partial.frontier, [b])
  assert.deepEqual(partial.tickets[2].reasons, [{code: 'WAITING', chain: ['03', '02']}])
  const output = invoke(cwd, 'context', '--task', c)
  assert.match(output.stdout, /03 → 02/)
  writeFileSync(join(cwd, b), sample.replace('# 导入', '# 验证数据').replace('[ ]', '[x]') +
    '## Comments\n尚未项目验收通过\n~~~\n项目验收通过\n~~~\n')
  assert.deepEqual(preview().frontier, [])
  ticket('02-b', '验证数据', 'None', 'ready-for-agent', true)
  assert.deepEqual(preview().frontier, [c])
  assert.deepEqual(ok(cwd, 'context', '--task', a).frontier, [])
})

test('defects explain affected paths while unrelated tickets remain available', t => {
  const {ticket, preview} = feature(t)
  ticket('01-a', '冲突 A')
  ticket('01-b', '冲突 B')
  ticket('02-x', '缺失', '99')
  ticket('03-y', '同名', '04')
  ticket('04-z', '同名', '03')
  ticket('05-all', '汇总', '01, 02, 同名, 03')
  const independent = ticket('06-ok', '独立')
  const view = preview()
  assert.deepEqual(view.frontier, [independent])
  const {reasons} = view.tickets.find(ticket => ticket.id === '05')
  const chains = Object.fromEntries(reasons.map(r => [r.code, r.chain]))
  assert.deepEqual(chains.DUPLICATE_ID, ['05', '01'])
  assert.deepEqual(chains.MISSING_REFERENCE, ['05', '02', '99'])
  assert.deepEqual(chains.AMBIGUOUS_TITLE, ['05', '同名'])
  assert.deepEqual(chains.CYCLE, ['05', '03', '04', '03'])
})

function claimTicket(entry, owner = 'worker') {
  return ['accept', '--task', entry.file, '--version', entry.version, '--owner', owner,
    '--source', '授权单票', '--stop', '交报告']
}

test('preview and claim share scope, human status, current occupancy and pause checks', t => {
  const {cwd, ticket, preview} = feature(t)
  const a = ticket('01-a', '可选')
  ticket('02-b', '人工', 'None', 'ready-for-human')
  ticket('03-c', '范围外')
  ticket('04-d', '暂停', 'None', 'paused')
  const scope = ['--only', '01,02,04']
  const scoped = preview(...scope)
  assert.deepEqual(scoped.frontier, [a])
  const [first, human, outside, paused] = scoped.tickets
  fails(cwd, 'SELECT_TICKET', 'accept', '--task', 'spec.md', '--version', scoped.task.version, '--verified', '人工')
  fails(cwd, 'NOT_READY', ...claimTicket(human), ...scope, '--verified', '已核对')
  fails(cwd, 'NOT_READY', ...claimTicket(paused), ...scope)
  fails(cwd, 'NOT_READY', ...claimTicket(outside), ...scope)
  const run = ok(cwd, ...claimTicket(first), ...scope).run
  const held = preview()
  assert.deepEqual(held.frontier, [])
  assert.equal(held.tickets[0].reasons[0].code, 'OCCUPIED')
  fails(cwd, 'OCCUPIED', ...claimTicket(first, 'other'), ...scope)
  ok(cwd, 'control', 'pause', '--run', run.id, '--source', '暂停')
  assert.equal(preview().tickets[0].reasons[0].code, 'PAUSED')
})

test('claim rechecks the dependency snapshot even when the selected file is unchanged', t => {
  const {cwd, ticket, preview} = feature(t)
  ticket('01-a', '前置', 'None', 'ready-for-agent', true)
  const b = ticket('02-b', '当前', '01')
  const prior = preview().tickets[1]
  ticket('01-a', '前置')
  fails(cwd, 'TASK_CHANGED', ...claimTicket(prior))
  fails(cwd, 'NOT_READY', ...claimTicket(preview().tickets[1]), '--verified', '旧记录')
  ticket('01-a', '前置', 'None', 'ready-for-agent', true)
  const selected = ok(cwd, 'context', '--task', b)
  ticket('03-c', '无关')
  const run = ok(cwd, ...claimTicket(selected.task))
  assert.equal(run.run.task.file, b)
  ok(cwd, ...bound(run, 'progress', '--message', '工作中'))
  ticket('01-a', '前置')
  fails(cwd, 'TASK_CHANGED', ...bound(run, 'progress', '--message', '不能继续'))
})

test('scope is bound to the preview and resolved inside one feature directory', t => {
  const {cwd, ticket, preview} = feature(t)
  ticket('01-a', '前置', 'None', 'ready-for-agent', true)
  const b = ticket('02-b', '实现', '01')
  ticket('03-c', '其他')
  const scoped = preview('--only', '02')
  assert.deepEqual(scoped.frontier, [b])
  fails(cwd, 'TASK_CHANGED', ...claimTicket(scoped.tickets[2]))
  fails(cwd, 'INVALID_SCOPE', 'context', '--task', 'spec.md', '--only', '99')
  const a = ok(cwd, ...claimTicket(scoped.tickets[1]), '--only', '02')
  ok(cwd, ...bound(a, 'progress', '--message', '核对授权'))
  ticket('01-copy', '新增的重号')
  fails(cwd, 'TASK_CHANGED', ...bound(a, 'progress', '--message', '旧图'))
})

test('references stay inside the selected feature and exact titles can contain punctuation', t => {
  const {cwd, ticket, preview} = feature(t)
  ticket('01-a', '读取，校验', 'None', 'ready-for-agent', true)
  const current = ticket('02-b', '归档', '读取，校验')
  const other = join(cwd, 'other')
  mkdirSync(join(other, 'issues'), { recursive: true })
  writeFileSync(join(other, 'spec.md'), '# Other')
  writeFileSync(join(other, 'issues', '01-a.md'), sample)
  assert.deepEqual(preview().frontier, [current])
  assert.deepEqual(ok(cwd, 'context', '--task', 'other/spec.md').frontier, ['other/issues/01-a.md'])
  assert.equal(readdirSync(cwd).includes('.jsk'), false)
})

test('a locked pause reports unknown stop state and retry of the same request pauses only once', t => {
  const cwd = project(t)
  const first = ok(cwd, ...acceptArgs(cwd))
  const args = ['control', 'pause', '--run', first.run.id, '--source', '暂停', '--request', 'pause-lock']
  const db = new DatabaseSync(first.database)
  try {
    db.exec('BEGIN IMMEDIATE')
    const result = fails(cwd, 'STORE_BUSY', ...args)
    assert.equal(result.request, 'pause-lock')
    assert.equal(result.stopStatus, 'unknown')
    assert.match(result.message, /停写状态未知/)
    assert.equal(result.execute, false)
    assert.equal(ok(cwd, 'status').run.through, 1)
  } finally {
    db.close()
  }
  const paused = ok(cwd, ...args)
  assert.equal(paused.run.state, 'paused')
  assert.equal(ok(cwd, ...args).execute, false)
  assert.equal(ok(cwd, 'status').run.controls.length, 1)
})

test('SQLite page exhaustion rolls back control and preserves the generated request for recovery', t => {
  const cwd = project(t)
  const first = ok(cwd, ...acceptArgs(cwd))
  const args = ['control', 'cancel', '--run', first.run.id, '--source', '中止' + 'x'.repeat(32768)]
  const preload = join(cwd, 'limit.mjs')
  writeFileSync(preload, `
    import {DatabaseSync} from 'node:sqlite'
    const exec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'BEGIN IMMEDIATE') {
        const pages = this.prepare('PRAGMA page_count').get().page_count
        exec.call(this, 'PRAGMA max_page_count=' + pages)
      }
      return exec.call(this, sql)
    }
  `)
  const proc = spawnSync(process.execPath, ['--import', preload, cli, ...args, '--json'], {cwd, encoding: 'utf8'})
  const failure = JSON.parse(proc.stdout)
  assert.equal(proc.status, 1)
  assert.equal(failure.error, 'STORE_FULL', proc.stderr)
  assert.equal(failure.stopStatus, 'unknown')
  assert.equal(failure.binding, undefined)
  assert.equal(ok(cwd, 'status').run.through, 1)
  const result = ok(cwd, ...args)
  assert.equal(result.request, failure.request)
  assert.equal(result.run.state, 'stopping')
  assert.equal(result.run.held, true)
  assert.equal(ok(cwd, ...args).execute, false)
})

test('storage faults and wrong projects never initialize a replacement or issue a second permission', t => {
  const cwd = project(t)
  const other = project(t)
  const first = ok(cwd, ...acceptArgs(cwd))
  const second = ok(other, ...acceptArgs(other))
  const path = first.database
  const bytes = readFileSync(path)
  const marker = join(cwd, '.jsk/runtime/instance')
  const args = bound(first, 'resume', '--through', '1', '--request', 'recover-original')
  function refused(code) {
    const result = fails(cwd, code, ...args)
    assert.equal(result.request, 'recover-original')
    assert.equal(result.binding, undefined)
    assert.equal(result.confirm, undefined)
    assert.equal(result.execute, false)
  }
  rmSync(path)
  refused('STORE_MISSING')
  fails(cwd, 'STORE_MISSING', ...acceptArgs(cwd))
  assert.ok(!readdirSync(join(cwd, '.jsk/runtime')).includes('runtime.db'))
  writeFileSync(path, 'corrupt'.repeat(100))
  refused('STORE_CORRUPT')
  writeFileSync(path, readFileSync(second.database))
  refused('STORE_IDENTITY')
  writeFileSync(path, bytes)
  writeFileSync(marker, second.instance)
  refused('STORE_IDENTITY')
  writeFileSync(marker, first.instance)
  for (const [sql, code] of [
    ['PRAGMA user_version=77', 'STORE_FORMAT'],
    ["INSERT INTO metadata SELECT 'another', project FROM metadata", 'STORE_IDENTITY']
  ]) {
    const db = new DatabaseSync(path)
    db.exec(sql)
    db.close()
    refused(code)
    writeFileSync(path, bytes)
  }
  fails(other, 'RUN_UNKNOWN', ...args)
  assert.equal(ok(other, 'status').run.through, 1)
  const original = ok(cwd, ...args)
  assert.equal(original.instance, first.instance)
  assert.equal(original.run.round, 1)
  assert.equal(ok(cwd, ...args).execute, false)
  assert.equal(ok(cwd, ...args).confirm, original.confirm)
  ok(cwd, ...bound(first, 'resume', '--confirm', original.confirm))
})

test('lost pause response survives database reopen, takeover and a newer pause', t => {
  const cwd = project(t)
  const a = ok(cwd, ...acceptArgs(cwd))
  const args = ['control', 'pause', '--run', a.run.id, '--source', '首次暂停']
  const preload = join(cwd, 'lost.mjs')
  writeFileSync(preload, `
    import { DatabaseSync } from 'node:sqlite'
    const exec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function (sql) {
      const result = exec.call(this, sql)
      if (sql === 'COMMIT') throw new Error('response lost')
      return result
    }
  `)
  const lost = spawnSync(process.execPath, ['--import', preload, cli, ...args, '--json'], {cwd, encoding: 'utf8'})
  const failure = JSON.parse(lost.stdout)
  assert.equal(lost.status, 1)
  assert.equal(failure.stopStatus, 'unknown')
  const {run} = ok(cwd, 'status')
  assert.equal(run.state, 'paused')
  const b = ok(cwd, 'resume', '--run', run.id, '--through', String(run.through), '--owner', 'B',
    '--isolated', '--takeover', '原执行者已隔离', '--source', '仅核实')
  const release = ['control', 'resume', '--run', run.id, '--pause', '1', '--source', '允许继续']
  fails(cwd, 'RECOVERY_REQUIRED', ...release)
  ok(cwd, ...bound(b, 'resume', '--confirm', b.confirm))
  ok(cwd, ...release)
  const last = ok(cwd, 'control', 'pause', '--run', run.id, '--source', '再次暂停')
  const replay = ok(cwd, ...args)
  assert.equal(replay.request, failure.request)
  assert.equal(replay.execute, false)
  assert.equal(replay.receipt.through, run.through)
  assert.equal(replay.run.through, last.run.through)
  assert.equal(replay.run.controlRev, 3)
  assert.equal(ok(cwd, ...release).run.state, 'paused')
  fails(cwd, 'PAUSED', ...bound(b, 'progress', '--message', '静默压缩后尝试继续'))
})

test('status recovers an interrupted SQLite page spill without accepting the uncommitted update', async t => {
  const cwd = project(t)
  const first = ok(cwd, ...acceptArgs(cwd))
  const script = join(cwd, 'spill.mjs')
  writeFileSync(script, `
    import {DatabaseSync} from 'node:sqlite'
    import {writeSync} from 'node:fs'
    const db = new DatabaseSync(process.argv[2])
    db.exec("PRAGMA cache_size=2; BEGIN IMMEDIATE; UPDATE runs SET held=0, state='{}'; CREATE TABLE partial AS SELECT randomblob(1048576) AS content")
    writeSync(1, 'spilled')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000)
  `)
  const child = execFile(process.execPath, [script, first.database], {cwd})
  const ended = new Promise(resolve => child.on('exit', (code, signal) => resolve(signal)))
  try {
    const ready = await Promise.race([ended, new Promise(resolve => child.stdout.once('data', chunk => resolve(String(chunk))))])
    assert.equal(ready, 'spilled')
  } finally {
    child.kill('SIGKILL')
    await ended
  }
  assert.equal(await ended, 'SIGKILL')
  assert.equal(readFileSync(first.database + '-journal').readUInt32BE(0), 0xd9d505f9)
  const after = ok(cwd, 'status')
  assert.equal(after.instance, first.instance)
  assert.deepEqual(after.run, first.run)
  assert.equal(ok(cwd, ...bound(first, 'progress', '--message', '原绑定恢复')).run.through, 2)
})
