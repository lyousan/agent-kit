import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const cli = fileURLToPath(new URL('../bin/jsk.mjs', import.meta.url))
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
if (verb !== 'api' || host !== '--hostname' || domain !== 'github.com' ||
    method !== '--method' || get !== 'GET') process.exit(2)
const [path, query] = url.split('?')
if (query && (query !== 'per_page=100' || flags.join(' ') !== '--paginate --slurp')) process.exit(3)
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
