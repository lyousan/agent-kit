import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const cli = fileURLToPath(new URL('../test-support/engine.mjs', import.meta.url))
const repo = 'lyousan/bodapi'
const other = 'lyousan/prismitm'

function fixture(t, repos = [repo]) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-gh-')))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  mkdirSync(join(cwd, 'docs/agents'), {recursive: true})
  const tracker = join(cwd, 'docs/agents/issue-tracker.md')
  writeFileSync(tracker, repos.map(name => 'GitHub 主仓 github.com/' + name).join('\n'))
  const api = {}
  writeFileSync(join(cwd, 'requests'), '')
  writeFileSync(join(cwd, 'gh'), String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync('requests', JSON.stringify(args) + '\n')
const [verb, host, domain, method, get, url, ...flags] = args
if (verb !== 'api' || host !== '--hostname' || domain !== 'github.com' || method !== '--method') process.exit(2)
if (get !== 'GET') {
  if (!fs.existsSync('allow-write') || flags.join(' ') !== '--input -') process.exit(2)
  const api = JSON.parse(fs.readFileSync('responses'))
  const parent = fs.readFileSync('allow-write', 'utf8')
  const comments = api[parent + '/comments']
  const {body} = JSON.parse(fs.readFileSync(0))
  if (get === 'PATCH') {
    const row = comments.flat().find(c => parent.replace(/128$/, 'comments/' + c.id) === url)
    row.body = body
  } else if (get === 'POST' && url === parent + '/comments') {
    api[parent].comments++
    comments.push([{id: 888, body}])
  } else process.exit(2)
  if (fs.existsSync('human')) comments[0][0].body += '\n停止点：人工停止'
  fs.writeFileSync('responses', JSON.stringify(api))
  fs.appendFileSync('writes', get + '\n')
  if (process.env.KILL_WRITER) process.kill(process.ppid, 'SIGKILL')
  process.exit(1)
}
const [path, query] = url.split('?')
if (path.includes('/compare/')) {
  if (query !== 'per_page=1' || flags.length) process.exit(3)
} else if (query && (query !== 'per_page=100' || flags.join(' ') !== '--paginate --slurp')) process.exit(3)
if (fs.existsSync('eof')) {
  fs.unlinkSync('eof')
  console.error('gh: unexpected EOF')
  process.exit(1)
}
const value = JSON.parse(fs.readFileSync('responses', 'utf8'))[path]
if (process.env.JSK_TEST_DELAY && path.endsWith('/parent')) {
  fs.writeFileSync('waiting', '')
  const deadline = Date.now() + 10000
  while (!fs.existsSync('release') && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}
if (typeof value === 'number' || value === undefined) {
  console.error('gh: unavailable (HTTP ' + (value || 500) + ')')
  process.exit(1)
}
console.log(JSON.stringify(value))
`, {mode: 0o755})
  function run(...args) {
    if (existsSync(join(cwd, 'writes'))) Object.assign(api, JSON.parse(readFileSync(join(cwd, 'responses'))))
    writeFileSync(join(cwd, 'responses'), JSON.stringify(api))
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], {
      cwd, encoding: 'utf8', env: {...process.env, PATH: cwd + ':' + process.env.PATH}
    })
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
  function issue(number, changes = {}, name = repo) {
    const path = '/repos/' + name + '/issues/' + number
    const raw = {number, repository_url: 'https://api.github.com/repos/' + name,
      title: '任务 ' + number, state: 'open', labels: [{name: 'ready-for-agent'}],
      body: '- [ ] 核对', comments: 0, ...changes}
    api[path] = raw
    api[path + '/parent'] = 404
    api[path + '/sub_issues'] = [[]]
    api[path + '/dependencies/blocked_by'] = [[]]
    return {path, raw}
  }
  function requests() {
    const log = readFileSync(join(cwd, 'requests'), 'utf8').trim()
    const rows = log ? log.split('\n').map(line => JSON.parse(line)) : []
    for (const args of rows) assert.deepEqual(args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET'])
    return rows
  }
  const refresh = (id = '#128', ...args) => ok('context', '--task', id, '--refresh', ...args)
  return {cwd, run, ok, issue, api, refresh, requests, tracker}
}

function claim(ticket) {
  return ['accept', '--task', ticket.file, '--version', ticket.version, '--owner', 'one',
    '--source', '用户', '--stop', '完成当前票']
}

test('GitHub GET retries a transient EOF once and leaves permission errors alone', t => {
  const f = fixture(t)
  const {path} = f.issue(128)
  writeFileSync(join(f.cwd, 'eof'), '')
  f.refresh()
  const count = () => f.requests().filter(row => row[5] === path).length
  assert.equal(count(), 2)
  for (const [code, expected] of [[403, 3], [503, 5]]) {
    f.api[path] = code
    assert.equal(f.run('context', '--task', '#128', '--refresh').error, 'REFRESH_FAILED')
    assert.equal(count(), expected)
  }
})

test('GitHub previews use native edges, recheck the parent and preserve single-ticket scope', t => {
  const {api, issue, refresh, run, ok, requests} = fixture(t)
  const parent = issue(128, {labels: ['type:spec'], body: 'Children: #999'})
  const first = issue(129, {body: 'Blocked by: #999\n- [ ] 核对'})
  const second = issue(130)
  api[parent.path + '/sub_issues'] = [[first.raw], [second.raw]]
  api[first.path + '/parent'] = api[second.path + '/parent'] = parent.raw
  api[second.path + '/dependencies/blocked_by'] = [[first.raw]]
  const preview = refresh()
  assert.deepEqual(preview.frontier, [repo + '#129'])
  assert.deepEqual(preview.tickets[1].reasons[0].chain, [repo + '#130', repo + '#129'])
  assert.equal(run(...claim(preview.task), '--refresh').error, 'SELECT_TICKET')
  const scoped = refresh('#128', '--only', '129')
  const args = [...claim(scoped.tickets[0]), '--refresh', '--only', '129']
  parent.raw.body = '停止点：本波后暂停'
  assert.equal(run(...args).error, 'TASK_CHANGED')
  const updated = refresh('#128', '--only', '129')
  const accepted = ok(...claim(updated.tickets[0]), '--refresh', '--only', '129')
  assert.equal(accepted.run.task.parent, repo + '#128')
  assert.equal(ok('context', '--task', '#128').tickets[0].reasons[0].code, 'OCCUPIED')
  assert.ok(requests().every(args => !args[5].includes('999')))
})

test('two repositories preserve paginated checkpoint and human plan text under the same number', t => {
  const {issue, api, run, refresh, requests, ok} = fixture(t, [repo, other])
  assert.deepEqual(run('context', '--task', '#128', '--refresh').candidates, [repo, other])
  assert.equal(requests().length, 0)
  for (const name of [repo, other]) {
    const {path} = issue(128, {comments: 3}, name)
    const project = name.split('/')[1]
    const execution = '<!-- ' + project + '-implement -->\r\n- 候选：abc123\r\n- 验收：样例通过\r\n- 下一步：停在本票'
    const plan = '<!-- ' + project + '-wave-plan -->\n### 进度与证据\n| W1 | 人工行 | 证据 A |'
    api[path + '/comments'] = [[{id: 10, body: '普通评论'}, {id: 11, body: execution}], [{id: 12, body: plan}]]
    const data = refresh('#128', '--repo', name)
    assert.deepEqual(data.frontier, [name + '#128'])
    const [, checkpoint, wave] = data.snapshot.issues[0].comments
    assert.equal(checkpoint.kind, 'implement')
    assert.match(checkpoint.revision, /^11-[a-f0-9]{16}$/)
    assert.equal(checkpoint.body, execution)
    assert.equal(wave.kind, 'wave-plan')
    assert.equal(wave.body, plan)
  }
  const a = ok('context', '--task', repo + '#128')
  const b = ok('context', '--task', other + '#128')
  assert.notEqual(a.task.ref, b.task.ref)
  assert.notEqual(a.task.version, b.task.version)
  assert.ok(requests().length > 0)
})

test('fallback reads explicit Matt fields and ignores incidental references, conflicts stay blocked', t => {
  const {issue, api, refresh, run} = fixture(t)
  const parent = issue(128, {labels: ['type:spec'], body: '子票：#129, #130'})
  const first = issue(129, {body: '## Parent\n\n#128\n\n## Blocked by\n\n- #130\n\n## Acceptance criteria\n- [ ] 参见 #500'})
  const second = issue(130, {body: 'Parent: #128\n- [ ] 核对', labels: ['ready-for-agent', 'ready-for-human']})
  api[parent.path + '/sub_issues'] = 404
  api[first.path + '/dependencies/blocked_by'] = 404
  const graph = refresh()
  assert.deepEqual(graph.frontier, [])
  assert.deepEqual(graph.tickets[0].dependencies, [repo + '#130'])
  assert.match(JSON.stringify(graph.tickets[1].reasons), /标签冲突/)
  second.raw.labels = []
  second.raw.state = 'closed'
  second.raw.state_reason = 'completed'
  const ready = refresh()
  assert.deepEqual(ready.frontier, [repo + '#129'])
  const args = [...claim(ready.tickets[0]), '--refresh']
  assert.equal(run(...args).error, 'VERIFY_TASK')
  assert.ok(run(...args, '--verified', 'PR 已合入 main').run)
})

test('unavailable dependencies, missing criteria and duplicate markers never authorize a claim', t => {
  const {issue, api, refresh, run} = fixture(t)
  const {path} = issue(128, {comments: 2, body: '说明 #300'})
  api[path + '/dependencies/blocked_by'] = 404
  api[path + '/comments'] = [[1, 2].map(id => ({id, body: '<!-- bodapi-implement -->'}))]
  const preview = refresh()
  assert.deepEqual(preview.frontier, [])
  assert.deepEqual(preview.task.pending, ['重复评论 implement', 'blockedBy', 'criteria'])
  assert.equal(run(...claim(preview.task), '--refresh', '--verified', '人工').error, 'NOT_READY')
})

test('offline continuation retains ownership, takeover requires refresh and changes freeze the original Run', t => {
  const {issue, api, refresh, run, ok, requests} = fixture(t)
  const {path} = issue(128, {comments: 1})
  const comment = {id: 8, body: '指令：完成本票\n停止点：交还'}
  api[path + '/comments'] = [[comment]]
  assert.equal(run('context', '--task', '#128').error, 'REFRESH_REQUIRED')
  assert.equal(requests().length, 0)
  const preview = refresh()
  const args = claim(preview.task)
  assert.equal(run(...args).error, 'REFRESH_REQUIRED')
  const accepted = ok(...args, '--refresh')
  const count = requests().length
  const cached = ok('context', '--task', '#128')
  assert.equal(cached.snapshot.at, accepted.run.task.at)
  assert.equal(cached.snapshot.refreshed, false)
  const bound = ['--binding', accepted.binding]
  const resumed = ok('resume', ...bound, '--through', '1')
  ok('resume', ...bound, '--confirm', resumed.confirm)
  ok('progress', ...bound, '--message', '本地工作已授权')
  ok('progress', ...bound, '--stopped', '--message', '移交')
  const takeover = ['resume', '--run', accepted.run.id, '--owner', 'two', '--source', '用户',
    '--takeover', '原写者已停', '--stopped', '--through', '5']
  assert.equal(run(...takeover).error, 'REFRESH_REQUIRED')
  assert.equal(requests().length, count)
  const next = ok(...takeover, '--refresh')
  ok('resume', '--binding', next.binding, '--confirm', next.confirm)
  comment.body = '指令：暂停\n停止点：立即'
  const changed = refresh()
  assert.deepEqual(changed.snapshot.changes[0].previous.stops, ['停止点：交还'])
  assert.deepEqual(changed.snapshot.changes[0].current.instructions, ['指令：暂停'])
  const stale = run('progress', '--binding', next.binding, '--message', '继续')
  assert.equal(stale.error, 'TASK_CHANGED')
  assert.equal(stale.previous.stop, '完成当前票')
  assert.deepEqual(stale.current.directives.issue.stops, ['停止点：立即'])
  ok('control', 'pause', '--run', accepted.run.id, '--source', '用户')
  ok('progress', '--binding', next.binding, '--stopped', '--message', '已停')
  assert.equal(ok('status').run.state, 'paused')
  requests()
})

test('partial or failed refresh keeps the last complete snapshot and rejects a new claim', t => {
  const {issue, api, refresh, run, ok, requests} = fixture(t)
  const {path, raw} = issue(128)
  const preview = refresh()
  raw.body = '变化'
  api[path + '/dependencies/blocked_by'] = 403
  assert.equal(run(...claim(preview.task), '--refresh').error, 'REFRESH_FAILED')
  raw.comments = 2
  api[path + '/comments'] = [[{id: 4, body: '缺页'}]]
  assert.equal(run('context', '--task', '#128', '--refresh').error, 'INCOMPLETE_RESPONSE')
  assert.equal(ok('context', '--task', '#128').task.version, preview.task.version)
  assert.deepEqual(ok('status').candidates, [])
  requests()
})

test('an older in-flight refresh cannot overwrite a newer snapshot', async t => {
  const {cwd, issue, refresh, ok, requests} = fixture(t)
  const {raw} = issue(128)
  refresh()
  const delayed = promisify(execFile)(process.execPath, [cli, 'context', '--task', '#128', '--refresh', '--json'], {
    cwd, env: {...process.env, PATH: cwd + ':' + process.env.PATH, JSK_TEST_DELAY: '1'}
  }).catch(error => error)
  try {
    for (let attempt = 0; attempt < 200 && !existsSync(join(cwd, 'waiting')); attempt++) await delay(25)
    assert.ok(existsSync(join(cwd, 'waiting')))
    raw.title = '新指令'
    refresh()
  } finally {
    writeFileSync(join(cwd, 'release'), '')
  }
  assert.equal(JSON.parse((await delayed).stdout).error, 'STALE_REFRESH')
  assert.equal(ok('context', '--task', '#128').task.title, '新指令')
  requests()
})

test('refreshing a different issue cannot invalidate a concurrent refresh', async t => {
  const {cwd, issue, refresh, ok} = fixture(t)
  issue(128)
  issue(228)
  refresh('#228')
  const delayed = promisify(execFile)(process.execPath, [cli, 'context', '--task', '#128', '--refresh', '--json'], {
    cwd, env: {...process.env, PATH: cwd + ':' + process.env.PATH, JSK_TEST_DELAY: '1'}
  })
  try {
    for (let attempt = 0; attempt < 200 && !existsSync(join(cwd, 'waiting')); attempt++) await delay(25)
    assert.ok(existsSync(join(cwd, 'waiting')))
    refresh('#228')
  } finally {
    writeFileSync(join(cwd, 'release'), '')
  }
  assert.equal(JSON.parse((await delayed).stdout).task.title, '任务 128')
  assert.equal(ok('context', '--task', '#228').task.title, '任务 228')
})

test('unconfirmed cross-repo references, examples and PRs cannot expand the selected graph', t => {
  const {issue, api, refresh, requests, run} = fixture(t)
  const {raw, path} = issue(128, {body: '~~~\nBlocked by: #333\n- [ ] 示例\n~~~\nBlocked by: ' + other + '#128'})
  api[path + '/dependencies/blocked_by'] = 404
  const graph = refresh()
  assert.deepEqual(graph.frontier, [])
  assert.deepEqual(graph.task.pending, ['criteria', '跨仓引用 ' + other + '#128'])
  assert.ok(requests().every(row => row[5].startsWith(path)))
  raw.pull_request = {}
  assert.equal(run('context', '--task', '#128', '--refresh').error, 'INVALID_ISSUE')
})

test('custom navigation and labels apply to refreshed and cached issues without changing remote facts', t => {
  const {cwd, issue, refresh, requests, run} = fixture(t)
  writeFileSync(join(cwd, 'AGENTS.md'), '[Issue tracker](custom.md)\n[Triage labels](labels.md)')
  writeFileSync(join(cwd, 'custom.md'), 'GitHub Issues (' + other + ')')
  const labels = ['needs-triage', 'needs-info', 'ready-for-human', 'wontfix']
    .map(name => '| ' + name + ' | ' + name + ' |').join('\n')
  const setReady = value => writeFileSync(join(cwd, 'labels.md'), labels + '\n| ready-for-agent | ' + value + ' |')
  setReady('bot')
  issue(128, {labels: ['bot']}, other)
  const preview = refresh()
  assert.equal(preview.snapshot.tracker, 'custom.md')
  assert.deepEqual(preview.frontier, [other + '#128'])
  const count = requests().length
  setReady('go')
  const cached = run('context', '--task', '#128')
  assert.deepEqual(cached.frontier, [])
  assert.deepEqual(cached.snapshot.issues[0].labels, ['bot'])
  assert.equal(requests().length, count)
  assert.equal(run(...claim(preview.task), '--refresh', '--verified', '旧表').error, 'TASK_CHANGED')
})

test('a reopened external prerequisite invalidates the preview and cycles give a witness path', t => {
  const {issue, api, refresh, run} = fixture(t)
  const task = issue(128)
  const dep = issue(131, {state: 'closed', state_reason: 'completed'})
  api[task.path + '/dependencies/blocked_by'] = [[dep.raw]]
  const preview = refresh()
  assert.deepEqual(preview.frontier, [repo + '#128'])
  dep.raw.state = 'open'
  assert.equal(run(...claim(preview.task), '--verified', '已核实', '--refresh').error, 'TASK_CHANGED')
  api[dep.path + '/dependencies/blocked_by'] = [[task.raw]]
  const cycle = refresh().tickets[0].reasons.find(reason => reason.code === 'CYCLE')
  assert.deepEqual(cycle.chain, [repo + '#128', repo + '#131', repo + '#128'])
})

const header = '| Wave | 状态 | 负责人 / 分支 / SHA | PR / 审查 / CI / 联验 | 合并提交 | 阻塞与下一步 |'
const divider = '| --- | --- | --- | --- | --- | --- |'

function legacy(t, name, marked) {
  const f = fixture(t, [name])
  const project = name.split('/')[1]
  const {raw, path} = f.issue(128, {comments: 3, labels: ['type:spec']}, name)
  const previous = f.issue(127, {state: 'closed', state_reason: 'completed'}, name)
  const child = f.issue(129, {}, name)
  const later = f.issue(130, {}, name)
  f.api[path + '/sub_issues'] = [[child.raw, later.raw, previous.raw]]
  for (const item of [child, later, previous]) f.api[item.path + '/parent'] = raw
  const execution = {id: 810, body: [
    '<!-- ' + project + '-implement -->',
    '- 范围：Wave 5 #129，停止点：止于 PR', '- 约束：仅本波', '- 派工：agy 实施，Codex 独审，修改权 W1',
    '- 候选：PR #41 HEAD aaaaaaaa', '- 验收：P1 已验，P2 待验', '- 审查：增量',
    '- 阻塞：未决操作需核实', '- 裁决：R1 后置', '- 下一步：等联验'
  ].join('\r\n')}
  const body = ['<!-- ' + project + '-wave-plan -->', '手工备注', '### 验收与交付',
    '| Wave | 联验 |', '| --- | --- |', '| 5 | 同号验收 |', '', '### 进度与证据']
  if (marked) body.push('<!-- ' + project + '-wave-progress:start -->')
  body.push(header, divider,
    '| 4 | 已合并，#127 已核销 | W0 | [PR](https://github.com/' + name + '/pull/40) | bbbbbbbb | 已验 |',
    '| 5 | 施工中 | W1 | PR #41 · A \\| B | 待合入 | 继续原候选 |',
    '| 6 | 待前波完成 | W2 | 待补 | 待合入 | 等 5 |')
  if (marked) body.push('<!-- ' + project + '-wave-progress:end -->')
  body.push('### 人工行', '保留原文')
  const plan = {id: 811, body: body.join('\r\n')}
  f.api[path + '/comments'] = [[{id: 809, body: '指令：暂停，先核对'}, execution], [plan]]
  const base = '/repos/' + name
  const merged = {number: 40, base: {repo: {full_name: name}, ref: 'main'}, head: {sha: 'c'.repeat(40)},
    state: 'closed', merged: true, merge_commit_sha: 'b'.repeat(40)}
  const open = {number: 41, base: merged.base, head: {sha: 'a'.repeat(40)}, state: 'open', merged: false}
  const compare = {base_commit: {sha: merged.merge_commit_sha}, status: 'ahead'}
  f.api[base + '/pulls/40'] = merged
  f.api[base + '/pulls/41'] = open
  f.api[base + '/compare/' + merged.merge_commit_sha + '...main'] = compare
  return {...f, open, compare, execution, plan, path, previous: previous.raw}
}

test('completed historical PRs need matching main evidence and a complete set of closed children', t => {
  const f = legacy(t, other, true)
  const closed = {state: 'closed', state_reason: 'completed'}
  for (const id of [128, 129, 130]) Object.assign(f.api[f.path.replace(/128$/, id)], closed)
  f.execution.body = '<!-- prismitm-implement -->\n- 候选：PR #40，PR #41'
  f.plan.body = f.plan.body.replace(/^\| 6 .*\r\n/m, '').replace('已合并，#127 已核销', '已合入')
    .replace('施工中', '已合入').replace('待合入', 'aaaaaaaa')
  Object.assign(f.open, {merged: true, state: 'closed', merge_commit_sha: 'a'.repeat(40)})
  f.api['/repos/' + other + '/compare/' + f.open.merge_commit_sha + '...main'] =
    {base_commit: {sha: f.open.merge_commit_sha}, status: 'identical'}
  const wave = () => f.refresh().snapshot.wave
  const ok = wave()
  assert.deepEqual(ok.rows.map(row => row.stage), ['delivered', 'delivered'])
  assert.deepEqual(ok.pending, [])
  assert.equal(ok.firstUnsettled, null)
  assert.equal(ok.reviewFrom, null)
  f.compare.status = 'behind'
  assert.equal(wave().reviewFrom, '4')
  f.compare.status = 'ahead'
  f.previous.state = 'open'
  assert.ok(wave().pending.includes('多个候选 PR'))
  f.previous.state = 'closed'
  f.plan.body = f.plan.body.replace('aaaaaaaa', '12345678')
  assert.equal(wave().firstUnsettled, '4')
})

for (const [name, marked] of [[repo, false], [other, true]]) {
  test('Wave recovery in ' + name + ' keeps source lines, role evidence and local scope through reconnect', t => {
    const f = legacy(t, name, marked)
    const args = ['#128', '--only', '129']
    const graph = f.refresh(...args)
    const {wave} = graph.snapshot
    assert.equal(wave.firstUnsettled, '5')
    assert.equal(wave.reviewFrom, '5')
    assert.deepEqual(wave.rows.map(row => row.stage), ['delivered', 'active', 'blocked'])
    assert.match(f.plan.body.split('\r\n')[wave.rows[1].line - 1], /^\| 5 \| 施工中/)
    assert.equal(wave.rows[1].evidence, 'PR #41 · A \\| B')
    assert.match(wave.values.派工, /修改权 W1/)
    assert.match(wave.values.范围, /止于 PR/)
    assert.match(wave.values.阻塞, /未决/)
    assert.equal(wave.values.裁决, 'R1 后置')
    assert.equal(wave.pulls['40'].inMain, true)
    assert.equal(wave.pulls['41'].state, 'open')
    assert.equal(wave.only, '129')
    assert.deepEqual(graph.frontier, [name + '#129'])
    assert.deepEqual(graph.task.directives.issue.instructions, ['指令：暂停，先核对', '- 约束：仅本波', '- 裁决：R1 后置'])
    assert.deepEqual(wave.notes, [{source: 809, text: '指令：暂停，先核对'}])
    assert.equal(graph.snapshot.issues[0].comments[2].body, f.plan.body)
    const requests = f.requests().length
    assert.deepEqual(f.ok('context', '--task', ...args).snapshot.wave, wave)
    const output = spawnSync(process.execPath, [cli, 'context', '--task', ...args], {cwd: f.cwd, encoding: 'utf8'})
    assert.match(output.stdout, /首个未核销 5/)
    assert.match(output.stdout, /Wave 6 · 受阻/)
    assert.match(output.stdout, /止于 PR/)
    assert.match(output.stdout, /809 · 指令：暂停，先核对/)
    assert.equal(f.requests().length, requests)
    f.previous.state = 'open'
    const reopened = f.refresh(...args).snapshot.wave
    assert.equal(reopened.firstUnsettled, '5')
    assert.equal(reopened.reviewFrom, '4')
    assert.match(reopened.pending.join(' '), /核对子票 #127/)
    f.previous.state = 'closed'
    f.open.head.sha = 'd'.repeat(40)
    const refreshed = f.refresh(...args)
    assert.notEqual(refreshed.tickets[0].version, graph.tickets[0].version)
    assert.match(refreshed.snapshot.wave.pending.join(' '), /候选变化/)
    assert.equal(refreshed.snapshot.changes[0].previous.pulls['41'].head, 'a'.repeat(40))
    assert.equal(f.run(...claim(graph.tickets[0]), '--only', '129', '--refresh').error, 'TASK_CHANGED')
    f.open.state = 'closed'
    f.compare.status = 'diverged'
    const changed = f.refresh(...args).snapshot.wave
    assert.equal(changed.reviewFrom, '4')
    assert.match(changed.pending.join(' '), /关闭原因/)
    assert.equal(changed.pulls['40'].inMain, false)
    f.open.head.sha = ''
    assert.equal(f.run('context', '--task', ...args, '--refresh').error, 'INCOMPLETE_RESPONSE')
    assert.deepEqual(f.ok('context', '--task', ...args).snapshot.wave, changed)
    f.requests()
  })
}

test('Wave conflicts never choose between plans, fields or malformed regions', t => {
  const f = legacy(t, repo, true)
  const original = f.plan.body
  f.execution.body += '\n- 裁决：重新审查\n- 未决：token=example'
  for (const body of [
    original + '\n<!-- prismitm-wave-plan -->',
    original.replace('<!-- bodapi-wave-progress:end -->', ''),
    original.replace('bodapi-wave-progress:end', 'prismitm-wave-progress:end'),
    original.replace('| 6 |', '| 5 |'),
    original.replace(header, '| Wave | 证据 |'),
    original.replace('A \\| B', 'A | B'),
    original.replace(divider, divider + '\n\n' + header)
  ]) {
    f.plan.body = body
    const {wave} = f.refresh().snapshot
    assert.ok(wave.pending.length)
    assert.equal(wave.values.裁决, undefined)
    if (wave.pending.includes('评论标记冲突 811')) assert.deepEqual(wave.values, {})
    else assert.equal(wave.values.未决, '[敏感字段已隐藏]')
    assert.equal(wave.firstUnsettled, null)
    assert.deepEqual(wave.rows, [])
  }
  f.plan.body = original
  f.api[f.path].comments++
  f.api[f.path + '/comments'].push([{...f.plan, id: 812}])
  const graph = f.refresh()
  assert.equal(graph.snapshot.wave.sources.length, 3)
  assert.deepEqual(graph.snapshot.wave.rows, [])
  assert.deepEqual(graph.frontier, [])
})

test('Wave recovery preserves unknown states, cross-repo evidence and a missing snapshot for verification', t => {
  const f = legacy(t, repo, false)
  f.api[f.path].comments--
  f.api[f.path + '/comments'][0].pop()
  f.plan.body = f.plan.body.replace(repo, other).replace('施工中', '已合并，待核销')
  const {wave} = f.refresh().snapshot
  assert.equal(wave.firstUnsettled, '5')
  assert.equal(wave.reviewFrom, '4')
  assert.equal(wave.rows[1].stage, 'verify')
  assert.match(wave.pending.join(' '), /缺少执行评论/)
  assert.match(wave.pending.join(' '), /跨仓 PR/)
  assert.ok(f.requests().every(args => !args[5].includes(other)))
})

function team(t, name = repo, only = '129,130', configure) {
  const f = legacy(t, name, true)
  configure?.(f)
  const git = (...args) => execFileSync('git', args, {cwd: f.cwd, encoding: 'utf8'})
  git('init', '-q', '-b', 'main')
  git('add', 'docs')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
  for (const tree of ['one', 'two']) git('worktree', 'add', '-q', '-b', tree, tree)
  const scope = ['--task', '#128', '--only', only, '--wave', '5', '--coordinate', '2']
  const graph = f.ok('context', ...scope, '--refresh')
  const owner = f.ok('accept', ...scope, '--refresh', '--owner', 'A', '--source', '用户授权继续 Wave 5',
    '--verified', '已核实角色与施工表', '--constraint', 'W1 实施，W2 联验', '--stop', '止于 PR', '--version', graph.task.version)
  const {binding, run: {id}} = owner
  const position = () => String(f.ok('status', '--run', id).run.through)
  function reserve(tree, number, version = graph.tickets.find(item => item.file === name + '#' + number).version) {
    return ['dispatch', '--binding', binding, '--through', position(), '--step', tree, '--worker', tree,
      '--tree', tree, '--write', tree + '.txt', '--goal', '核对 ' + number, '--task', '#' + number, '--version', version]
  }
  function joinWorker(tree, item, session = tree, request = 'join-' + session) {
    return ['accept', '--root', tree, '--run', id, '--dispatch', item.receipt.dispatch, '--invite', item.invite,
      '--owner', session, '--request', request]
  }
  function resumeWorker(tree, key) {
    const retry = ['resume', '--root', tree, '--binding', key]
    const {confirm} = f.ok(...retry, '--through', position())
    return f.ok(...retry, '--confirm', confirm)
  }
  return {...f, name, graph, owner, binding, id, scope, position, reserve, joinWorker, resumeWorker}
}

test('two GitHub parents in the same repo dispatch overlapping code paths in separate trees', t => {
  const f = team(t)
  const parent = f.issue(228, {comments: 1, labels: ['type:spec']})
  const child = f.issue(229)
  f.api[parent.path + '/sub_issues'] = [[child.raw]]
  f.api[child.path + '/parent'] = parent.raw
  f.api[parent.path + '/comments'] = [[{id: 900, body: [
    '<!-- bodapi-wave-plan -->', '### 进度与证据', header, divider, '| 1 | 待开始 | - | - | - | - |'
  ].join('\n')}]]
  const git = (...args) => execFileSync('git', args, {cwd: f.cwd})
  git('worktree', 'add', '-q', '-b', 'peer', 'peer')
  const scope = ['--root', 'peer', '--task', '#228', '--wave', '1', '--only', '229', '--coordinate', '2', '--refresh']
  const graph = f.ok('context', ...scope)
  const b = f.ok('accept', ...scope, '--owner', 'B', '--source', '第二个规格', '--stop', '完成',
    '--verified', '确认', '--version', graph.task.version)
  f.ok(...f.reserve('one', 129), '--refresh')
  const second = f.ok('dispatch', '--root', 'peer', '--binding', b.binding, '--through', '1',
    '--step', 'two', '--tree', 'two', '--worker', 'W2', '--goal', '第二个规格',
    '--task', '#229', '--version', graph.tickets[0].version, '--refresh')
  assert.deepEqual(second.run.dispatches[0].write.targets, [{path: '.', target: '.'}])
  assert.equal(f.ok('status').claims.length, 4)
})

test('GitHub Wave dispatch verifies scope, duplicates, fresh claims and changes to dependencies', t => {
  const f = team(t, other, '129')
  const task = ['context', '--task', '#128', '--only', '129', '--coordinate', '2']
  assert.equal(f.run(...task, '--wave', '6').error, 'VERIFY_WAVE')
  assert.equal(f.run(...f.reserve('one', 129)).error, 'REFRESH_REQUIRED')
  assert.equal(f.run(...f.reserve('one', 130), '--refresh').error, 'NOT_READY')
  const d = f.ok(...f.reserve('one', 129), '--refresh')
  assert.equal(f.run(...f.reserve('two', 129), '--refresh').resource, 'ticket')
  assert.equal(f.run(...f.joinWorker('one', d)).error, 'REFRESH_REQUIRED')
  f.api['/repos/' + other + '/issues/129/dependencies/blocked_by'] = [[f.api['/repos/' + other + '/issues/130']]]
  assert.equal(f.run(...f.joinWorker('one', d), '--refresh').error, 'TASK_CHANGED')
  assert.equal(f.ok('board').runs[0].steps[0].state, 'reserved')
})

test('GitHub Wave two workers recover from interruption plus pause, consume exactly once and release', t => {
  const f = team(t)
  const {ok, run, id, binding, position} = f
  const first = ok(...f.reserve('one', 129), '--refresh')
  const w1 = ok(...f.joinWorker('one', first), '--refresh')
  const second = ok(...f.reserve('two', 130), '--refresh')
  const w2 = ok(...f.joinWorker('two', second), '--refresh')
  assert.equal(w2.run.task.file, repo + '#130')
  assert.equal(w2.run.wave, '5')
  assert.equal(w2.run.stop, '止于 PR')
  assert.equal(w2.run.constraint, 'W1 实施，W2 联验')
  ok('wait', '--binding', binding, '--through', position(), '--step', 'integrate', '--after', 'one,two')
  const old = ['--root', 'one', '--binding', w1.binding]
  ok('progress', ...old, '--candidate', 'v1', '--message', '已保存候选')
  const recover = ['resume', '--root', 'two', '--binding', w2.binding]
  const interrupted = ok(...recover, '--through', position())
  const pause = ok('control', 'pause', '--root', 'two', '--run', id, '--source', '用户暂停')
  assert.equal(run(...recover, '--confirm', interrupted.confirm).error, 'STALE_CONFIRMATION')
  assert.equal(ok('status').claims.length, 3)
  ok('control', 'resume', '--run', id, '--pause', String(pause.run.controlRev), '--source', '用户继续')
  const transfer = ['reassign', '--binding', binding, '--through', position(), '--dispatch', first.receipt.dispatch,
    '--worker', 'replacement', '--source', '恢复原任务', '--evidence', '原进程已退出', '--refresh']
  assert.equal(run(...transfer).error, 'WRITER_UNKNOWN')
  const next = ok(...transfer, '--isolated')
  const replacement = ok(...f.joinWorker('one', next, 'replacement'), '--refresh')
  assert.equal(replacement.run.candidate, 'v1')
  assert.equal(replacement.run.needsRecovery, true)
  assert.equal(run('progress', ...old, '--message', '过期').error, 'STALE_BINDING')
  for (const [worker, tree, candidate] of [[replacement, 'one', 'v1'], [w2, 'two', 'v2']]) {
    f.resumeWorker(tree, worker.binding)
    const result = ok('complete', '--root', tree, '--binding', worker.binding, '--message', '已验',
      '--candidate', candidate, '--evidence', '通过', '--stopped', '--settled', '无在途')
    assert.equal(result.run.phase, 'reported')
    const close = ['close', '--binding', binding, '--dispatch', worker.run.dispatch, '--candidate', candidate, '--evidence', '采纳']
    ok(...close)
    assert.equal(ok(...close).execute, false)
  }
  const integrate = () => ['dispatch', '--binding', binding, '--through', position(), '--step', 'integrate',
    '--worker', 'one', '--tree', 'one', '--write', 'final', '--goal', '整合', '--refresh']
  const combined = ok(...integrate())
  assert.equal(run(...integrate()).error, 'WAITING')
  const writer = ok(...f.joinWorker('one', combined, 'one', 'integrate'), '--refresh')
  ok('complete', '--root', 'one', '--binding', writer.binding, '--message', '已整合', '--candidate', 'final',
    '--evidence', '核对', '--stopped', '--settled', '无在途')
  ok('close', '--binding', binding, '--dispatch', writer.run.dispatch, '--candidate', 'final', '--evidence', '采纳')
  ok('complete', '--binding', binding, '--message', '完成', '--candidate', 'final', '--stopped', '--settled', '核实')
  assert.deepEqual(ok('status').claims, [])
  f.requests()
})

function checkpointTeam(t, name = repo, customize) {
  const f = team(t, name, '129,130', customize)
  writeFileSync(join(f.cwd, 'allow-write'), f.path)
  const writes = () => readFileSync(join(f.cwd, 'writes'), 'utf8').trim().split('\n')
  const command = (kind, ...items) => {
    const revision = f.graph.snapshot.wave.sources.find(item => item.kind === kind)?.revision || 'new'
    return ['checkpoint', 'github', '--refresh', '--binding', f.binding, '--kind', kind, '--revision', revision,
      ...items.flatMap(value => ['--set', value])]
  }
  const apply = (key, ...args) => [...args, '--yes', '--source', '用户确认本条评论', '--request', key]
  return {...f, writes, command, apply}
}

test('GitHub checkpoint edits only prose fields and preserves fenced examples and CRLF', t => {
  const example = '\r\n~~~md\r\n- 下一步：示例\r\n- 停止点：示例\r\n~~~'
  const f = checkpointTeam(t, repo, fixture => { fixture.execution.body += example })
  const preview = f.ok(...f.command('implement', '下一步=复核', '停止点=等授权'))
  assert.equal(preview.operation.body, f.execution.body.replace('等联验', '复核') + '\r\n- 停止点：等授权')
  assert.equal(existsSync(join(f.cwd, 'writes')), false)
})

test('GitHub checkpoint preserves human edits and live worker after a lost PATCH response', t => {
  const f = checkpointTeam(t)
  const d = f.ok(...f.reserve('one', 129), '--refresh')
  const w = f.ok(...f.joinWorker('one', d), '--refresh')
  const args = f.command('wave-plan', '状态=联验中', '阻塞与下一步=待用户确认')
  const preview = f.ok(...args)
  assert.equal(f.run(...f.command('wave-plan', '状态=错误|列')).error, 'INVALID_UPDATE')
  const expected = f.plan.body.replace('施工中', '联验中').replace('继续原候选', '待用户确认')
  assert.equal(preview.operation.body, expected)
  assert.equal(existsSync(join(f.cwd, 'writes')), false)
  const patch = f.apply('wave', ...args)
  assert.equal(f.ok(...patch).receipt.state, 'applied')
  assert.equal(f.ok(...patch).execute, false)
  assert.deepEqual(f.writes(), ['PATCH'])
  const cached = f.ok('context', '--task', '#128')
  assert.equal(cached.snapshot.issues[0].comments[2].body, expected)
  assert.equal(cached.snapshot.wave.rows[1].status, '联验中')
  assert.equal(f.run(...args).error, 'VERIFY_COMMENT')
  f.ok('progress', '--root', 'one', '--binding', w.binding, '--message', '写回后继续')
  f.ok('progress', '--binding', f.binding, '--message', '原 Run')
  assert.equal(f.run(...f.command('implement', '裁决=越界'), '--yes').error, 'MISSING_FIELD')
})

test('GitHub checkpoint after SIGKILL finds the original POST and reconciles under pause', t => {
  const f = checkpointTeam(t, other, fixture => {
    fixture.api[fixture.path].comments--
    fixture.api[fixture.path + '/comments'][0].pop()
  })
  const args = f.apply('first', ...f.command('implement', '范围=Wave 5', '约束=止于 PR'))
  const killed = spawnSync(process.execPath, [cli, ...args, '--json'], {cwd: f.cwd, encoding: 'utf8',
    env: {...process.env, KILL_WRITER: '1', PATH: f.cwd + ':' + process.env.PATH}})
  assert.equal(killed.signal, 'SIGKILL', killed.stderr)
  const retry = f.ok(...args)
  assert.equal(retry.execute, false)
  assert.equal(retry.operation.state, 'uncertain')
  assert.equal(f.run('complete', '--binding', f.binding, '--message', '完成', '--candidate', 'v',
    '--stopped', '--settled', '无').error, 'OPERATION_PENDING')
  f.ok('control', 'pause', '--run', f.id, '--source', '用户暂停')
  const op = ['--operation', retry.operation.id, '--refresh']
  const observed = f.ok('checkpoint', 'inspect', '--run', f.id, ...op)
  assert.equal(observed.observation.state, 'applied')
  const recovery = ['--run', f.id, '--source', '原协调者失联，已授权接管']
  const prepared = f.ok('handoff', 'prepare', ...recovery, '--through', f.position(), '--stopped', '--evidence', '进程已退出')
  const transfer = [...recovery, '--handoff', prepared.run.handoff.id]
  const claim = f.ok('handoff', 'claim', ...transfer, '--owner', 'receiver', '--request', 'take', '--through', f.position())
  const reconcile = ['checkpoint', 'reconcile', '--run', f.id, ...op, '--claim']
  assert.equal(f.run(...reconcile, 'wrong').error, 'STALE_HANDOFF')
  assert.equal(f.run(...reconcile, claim.claim, '--retry').error, 'STALE_HANDOFF')
  const settled = f.ok(...reconcile, claim.claim)
  assert.equal(settled.receipt.by, 'receiver')
  f.ok('control', 'resume', '--run', f.id, '--pause', '1', '--source', '用户授权')
  const confirmed = f.ok('handoff', 'confirm', ...transfer, '--through', f.position(), '--claim', claim.claim, '--refresh')
  assert.equal(confirmed.run.owner, 'receiver')
  assert.equal(settled.run.state, 'paused')
  assert.equal(settled.run.pending, null)
  assert.ok(settled.receipt.reconciled)
  assert.deepEqual(f.writes(), ['POST'])
  const graph = f.ok('context', '--task', '#128')
  assert.equal(graph.snapshot.wave.values.范围, 'Wave 5')
  assert.equal(graph.snapshot.wave.sources.find(row => row.kind === 'implement').id, 888)
})

test('GitHub checkpoint keeps unrelated new instructions pending and never repeats a conflicting write', t => {
  const f = checkpointTeam(t)
  writeFileSync(join(f.cwd, 'human'), '')
  const args = f.apply('change', ...f.command('implement', '下一步=重新审核'))
  const failure = f.run(...args)
  assert.equal(failure.error, 'WRITE_UNCERTAIN')
  const pending = f.ok(...args)
  const check = f.ok('checkpoint', 'reconcile', '--binding', f.binding, '--operation', pending.operation.id, '--refresh')
  assert.equal(check.observation.state, 'conflict')
  assert.ok(check.run.pending)
  f.ok('control', 'cancel', '--run', f.id, '--source', '用户取消，保留远端修改')
  const settled = f.ok('checkpoint', 'reconcile', '--binding', f.binding, '--operation', pending.operation.id,
    '--refresh', '--attempt', '1', '--stopped', '--evidence', '检查原评论和人工停止指令，原进程退出')
  assert.equal(settled.receipt.state, 'reviewed_conflict')
  assert.equal(settled.run.state, 'stopping')
  f.ok('progress', '--binding', f.binding, '--stopped', '--message', '停写', '--settled', '已核实')
  assert.equal(f.ok('status').claims.length, 0)
  assert.deepEqual(f.writes(), ['PATCH'])
})
