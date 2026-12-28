import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

const cli = fileURLToPath(new URL('../bin/jsk.mjs', import.meta.url))
const repo = 'lyousan/bodapi'
const spec = ['spec', '--task', 'spec.md']
const remote = [...spec, '--refresh', '--repo', repo]
const wave = `## Wave 施工与交付计划
T01 和 T02 按序整合，执行 node --test
### 进度与证据
| Wave | 状态 | 负责人 / 分支 / SHA | PR / 审查 / CI / 联验 | 合并提交 | 阻塞与下一步 |
| --- | --- | --- | --- | --- | --- |
| 1 | 待开始 | - | - | - | - |`

function github() {
  const fs = require('node:fs')
  const db = JSON.parse(fs.readFileSync('remote.json'))
  const [, hostFlag, host, methodFlag, method, url, ...flags] = process.argv.slice(2)
  if (hostFlag !== '--hostname' || host !== 'github.com' || methodFlag !== '--method' ||
      !url.startsWith('/repos/lyousan/bodapi/')) throw Error(url)
  fs.appendFileSync('requests', method + ' ' + url + '\n')
  const path = url.split('?')[0].slice('/repos/lyousan/bodapi/'.length)
  const [resource, id, sub] = path.split('/')
  const issue = db.issues.find(row => row.number === Number(id))
  const list = flags.includes('--paginate')
  let result
  if (method === 'GET') {
    if (resource === 'pulls') result = id ? db.pulls.find(p => p.number === Number(id)) : db.pulls
    else if (path.startsWith('git/ref/heads/')) {
      const name = path.slice('git/ref/heads/'.length)
      if (db.refs[name]) result = {ref: 'refs/heads/' + name, object: {sha: db.refs[name]}}
    } else if (path.startsWith('git/commits/')) result = db.commit
    else if (resource === 'commits') result = {check_runs: db.checks}
    else if (resource === 'compare') result = {base_commit: {sha: db.commit.sha}, status: db.compare}
    else if (path === 'issues' && url.includes('state=all')) {
      const query = new URLSearchParams(url.split('?')[1])
      const offset = (Number(query.get('page')) - 1) * 100
      const rows = [...db.issues]
      if (!query.has('since') && process.env.LARGE_REPO) {
        for (let number = 1000; number < 2244; number++) {
          rows.push({number, id: number, state: 'closed', title: '旧票 ' + number})
        }
      }
      result = rows.slice(offset, offset + 100)
    }
    else if (resource === 'issues' && id === 'comments') result = db.comments.find(c => c.id === Number(sub))
    else if (sub === 'comments') result = issue === db.issues[0] ? db.comments : []
    else if (sub === 'parent') result = db.issues.find(i => i.id === issue.parent)
    else if (sub === 'sub_issues') result = db.issues.filter(i => i.parent === issue.id)
    else if (sub === 'dependencies') result = db.issues.filter(i => issue.dependencies?.includes(i.id))
    else if (resource === 'issues') {
      if (process.env.DELAY_READ && !fs.existsSync('delayed')) fs.writeFileSync('delayed', 'once')
      else result = issue
    }
    if (!result) {
      console.error('(HTTP 404)')
      process.exit(1)
    }
  } else {
    const data = JSON.parse(fs.readFileSync(0))
    if (process.env.REJECT_WRITE) {
      console.error('gh: Validation Failed (HTTP 422) do-not-store')
      process.exit(1)
    }
    db.writes.push({path, method, data})
    if (path === 'pulls' && method === 'POST') {
      const ref = name => ({ref: name, sha: db.refs[name], repo: {full_name: 'lyousan/bodapi'}})
      db.pulls.push({...data, number: 42, head: ref(data.head), base: ref(data.base),
        merge_commit_sha: db.commit.sha, state: 'open', merged: false, draft: false})
    } else if (path === 'pulls/42' && method === 'PATCH') Object.assign(db.pulls[0], data)
    else if (path === 'pulls/42/merge' && method === 'PUT' && data.sha === db.pulls[0].head.sha) {
      Object.assign(db.pulls[0], {state: 'closed', merged: true})
      if (!process.env.DELAY_CLOSE) {
        for (const row of db.issues.slice(1)) Object.assign(row, {state: 'closed', state_reason: 'completed'})
      }
    } else if (path === 'issues') db.issues.push({...data, repository_url: 'https://api.github.com/repos/lyousan/bodapi', number: (db.issues.at(-1)?.number ?? 0) + 1, id: 101 + db.issues.length, state: 'open'})
    else if (sub === 'sub_issues') db.issues.find(i => i.id === data.sub_issue_id).parent = issue.id
    else if (sub === 'dependencies') (issue.dependencies ??= []).push(data.issue_id)
    else if (sub === 'comments') db.comments.push({...data, id: 555})
    else if (id === 'comments') Object.assign(db.comments.find(c => c.id === Number(sub)), data)
    else throw Error(path)
    if (process.env.EDIT_PARENT && db.writes.length === 2) db.issues[0].body += '\n人工修订'
    fs.writeFileSync('remote.json', JSON.stringify(db))
    if (process.env.KILL_AFTER_WRITE) process.kill(process.ppid, 'SIGKILL')
    if (process.env.LOST_REPLY) process.exit(1)
    result = path === 'issues' ? db.issues.at(-1) : sub === 'comments' ? db.comments.at(-1) : {}
  }
  console.log(JSON.stringify(list ? [result, Array.isArray(result) ? [] : {check_runs: []}] : result))
}

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'jsk-publication-'))
  t.after(() => rmSync(cwd, {force: true, recursive: true}))
  const write = (path, body) => writeFileSync(join(cwd, path), body)
  const read = path => readFileSync(join(cwd, path), 'utf8')
  const save = db => write('remote.json', JSON.stringify(db))
  const state = () => JSON.parse(read('remote.json'))
  writeFileSync(join(cwd, 'gh'), '#!/usr/bin/env node\n(' + github.toString() + ')()', {mode: 0o755})
  const env = {...process.env, CODEX_THREAD_ID: 'sender', PATH: cwd + ':' + process.env.PATH}
  const raw = (args, extra, input) => spawnSync(process.execPath, [cli, ...args, '--json'],
    {cwd, env: {...env, ...extra}, encoding: 'utf8', input})
  const run = (...args) => {
    const result = raw(args)
    assert.equal(result.status, 0, result.stderr + result.stdout.slice(0, 200))
    return JSON.parse(result.stdout)
  }
  const fails = (code, ...args) => {
    const result = raw(args)
    assert.equal(JSON.parse(result.stdout).error, code, result.stderr)
  }
  write('requests', '')
  save({issues: [], comments: [], writes: []})
  write('spec.md', '# 规划\n\nP01 首次读取\nP02 继续读取')
  mkdirSync(join(cwd, 'issues'))
  for (const n of ['01', '02']) write('issues/' + n + '.md', '# ' + n + ': 读取' + n +
    '\n**What to build:** 读取\n**Status:** ready-for-agent\n**Blocked by:** ' +
    (n === '01' ? 'None' : '01') + '\n- [ ] P' + n + ' 读取成功\nVerification: node --test\n## Comments\n私有材料')
  write('wave-plan.md', wave)
  function accept(file = 'spec.md', ...args) {
    const {task} = run('context', '--task', file)
    return run('accept', '--task', file, '--version', task.version, '--verified', 'verified', '--owner', 'A',
      '--source', 'owner', '--stop', 'wave', ...args)
  }
  const apply = (args, plan = run(...args)) => [...args, '--yes', '--version', plan.version,
    '--source', 'owner']
  return {env, write, read, raw, run, fails, save, state, accept, apply, cwd}
}

function githubProject(t) {
  const f = fixture(t)
  for (const name of ['spec.md', 'issues', 'wave-plan.md']) rmSync(join(f.cwd, name), {recursive: true})
  const git = (...args) => execFileSync('git', args, {cwd: f.cwd, encoding: 'utf8'})
  git('init', '-q')
  mkdirSync(join(f.cwd, 'docs/agents'), {recursive: true})
  f.write('docs/agents/issue-tracker.md', 'GitHub Issues（lyousan/bodapi）')
  f.write('.git/info/exclude', '/gh\n/requests\n/remote.json\n')
  git('add', 'docs')
  const status = () => git('status', '--porcelain', '-uall')
  const before = status()
  return {...f, checkTree() {
    assert.equal(status(), before)
    assert.equal(existsSync(join(f.cwd, '.scratch')), false)
  }}
}

function report(ids) {
  return JSON.stringify({
    spec: '# 规划\n' + ids.map(id => 'P' + id).join(' '),
    issues: ids.map(id => '# ' + id + ': 任务' + id + '\n**What to build:** 实现\n**Status:** ready-for-agent\n' +
      '**Blocked by:** ' + (id === '04' ? '01, 02' : 'None') + '\n- [ ] P' + id + ' 验收\n## Comments\n私有材料'),
    waves: ids.length > 1 ? wave.replace('T01 和 T02', 'T01 T02 T03，随后 T04') +
      '\n| 2 | 待开始 | - | - | - | - |' : undefined
  })
}

test('GitHub spec creates a parent from stdin, binds the approved input and resumes without files', t => {
  const f = githubProject(t)
  const input = report(['01'])
  const preview = JSON.parse(f.raw(['spec', '--report', '-', '--refresh'], {}, input).stdout)
  assert.equal(preview.repo, repo)
  assert.equal(preview.action.key, 'spec')
  assert.doesNotMatch(JSON.stringify(preview), /私有材料/)
  assert.equal(f.state().writes.length, 0)
  const accept = ['accept', '--publish', '--report', '-', '--version', preview.claimVersion,
    '--owner', 'A', '--source', 'owner', '--verified', 'tracker', '--stop', 'spec']
  assert.equal(JSON.parse(f.raw(accept, {}, input.replace('实现', '扩大范围')).stdout).error, 'TASK_CHANGED')
  const accepted = JSON.parse(f.raw(accept, {}, input).stdout)
  assert.ok(accepted.run.held && !accepted.binding)
  const args = ['spec', '--refresh']
  f.fails('INVALID_SCOPE', ...args, '--parent', '99')
  f.fails('LOCAL_ONLY', 'checkpoint', 'comment', '--source', 'owner', '--message', 'x')
  for (const key of ['spec', 'T01']) {
    const plan = key === 'spec' ? preview : f.run(...args)
    assert.equal(plan.action.key, key)
    const write = [...args, '--yes', '--version', plan.version, '--source', 'owner']
    if (key === 'spec') f.run(...write)
    else assert.equal(f.raw(write, {KILL_AFTER_WRITE: '1'}).signal, 'SIGKILL')
  }
  const lost = f.run('status').run
  f.env.CODEX_THREAD_ID = 'receiver'
  f.run('resume', '--run', lost.id, '--through', String(lost.through), '--owner', 'B',
    '--source', 'owner', '--takeover', 'writer exited', '--stopped')
  f.run('publication', 'reconcile', '--operation', lost.publishingNow.id, '--refresh')
  const current = f.run('status').run
  const read = f.run('resume', '--through', String(current.through))
  f.run('resume', '--confirm', String(read.run.round))
  assert.equal(JSON.parse(f.raw(args, {CODEX_THREAD_ID: 'sender'}).stdout).error, 'STALE_BINDING')
  const restored = ['spec', '--refresh']
  for (const kind of ['child', 'plan']) {
    const plan = f.run(...restored)
    assert.equal(plan.action.kind, kind)
    f.run(...restored, '--yes', '--version', plan.version, '--source', 'owner')
  }
  assert.equal(f.run(...restored).action, undefined)
  assert.equal(f.state().writes.length, 4)
  assert.equal(f.run('complete', '--message', 'published', '--candidate', '#1',
    '--stopped', '--settled', 'verified').run.held, false)
  f.checkTree()
})

function startReport(f, input, root = f.cwd) {
  const source = ['--root', root, '--report', input]
  const preview = f.run('spec', ...source, '--refresh')
  const accepted = f.run('accept', '--publish', ...source, '--version', preview.claimVersion,
    '--owner', root, '--source', 'owner', '--verified', 'tracker', '--stop', 'spec')
  return {...accepted, preview}
}

test('batch publishes 16 tickets and 21 dependencies with bounded discovery and targeted reads', t => {
  const f = githubProject(t)
  const ids = Array.from({length: 16}, (_, index) => String(index + 1).padStart(2, '0'))
  f.env.LARGE_REPO = '1'
  const input = JSON.parse(report(ids))
  const dependencies = [[], [1], [2], [3], [3], [4, 5], [6], [4], [8, 5], [6], [7, 10], [11], [10], [11, 13], [6], [15, 7, 10]]
  input.issues = input.issues.map((body, i) => body.replace(/Blocked by:\*\* .*/,
    'Blocked by:** ' + (dependencies[i].map(n => ids[n - 1]).join(', ') || 'None')))
  input.issues[3] = input.issues[3].replace('实现', '为 T11、T12 保留审计快照')
  const project = startReport(f, JSON.stringify(input))
  assert.deepEqual(project.run.write.targets, [])
  const args = ['spec', '--refresh']
  const first = f.apply(args, project.preview)
  f.write('requests', '')
  f.env.DELAY_READ = '1'
  const result = f.run(...first, '--all')
  assert.equal(result.receipts.length, 55)
  assert.equal(result.action, undefined)
  const db = f.state()
  assert.equal(db.issues[1].title, 'T01 任务01')
  assert.match(db.issues[4].body, /为 T11、T12 保留审计快照/)
  assert.deepEqual(db.issues.slice(1).map(i => i.dependencies || []), dependencies.map(row => row.map(n => n + 101)))
  assert.ok(db.issues.slice(1).every(i => i.parent === 101))
  assert.equal(db.comments.length, 1)
  const requests = f.read('requests').trim().split('\n')
  assert.equal(requests.filter(line => line.includes('state=all') && !line.includes('since=')).length, 26)
  assert.ok(requests.length < 420, String(requests.length))
  t.diagnostic('GET ' + requests.filter(line => line.startsWith('GET ')).length)
  assert.equal(f.run(...f.apply(args, result), '--all').receipts.length, 0)
  assert.equal(f.state().writes.length, 55)
  assert.equal(f.run('status').run.publications[0].transport.number, 1)
})

test('batch stops on a concurrent parent edit and resumes from a reviewed preview', t => {
  const f = githubProject(t)
  startReport(f, report(['01']))
  const args = ['spec', '--refresh']
  const write = [...f.apply(args), '--all']
  const result = f.raw(write, {EDIT_PARENT: '1'})
  assert.equal(JSON.parse(result.stdout).error, 'STALE_PLAN')
  assert.equal(f.state().writes.length, 2)
  f.fails('STALE_PLAN', ...write)
  assert.equal(f.run(...f.apply(args), '--all').receipts.length, 2)
  assert.match(f.state().issues[0].body, /人工修订/)
  assert.equal(f.state().writes.length, 4)
})

test('rejected GitHub mutation records a sanitized receipt and stops the batch', t => {
  const f = githubProject(t)
  startReport(f, report(['01']))
  const args = [...f.apply(['spec', '--refresh']), '--all']
  const result = f.raw(args, {REJECT_WRITE: '1'})
  assert.equal(JSON.parse(result.stdout).error, 'GITHUB_REJECTED')
  const {run} = f.run('status')
  assert.equal(run.publications[0].state, 'rejected')
  assert.equal(run.publications[0].transport.http, 422)
  assert.doesNotMatch(JSON.stringify(run), /do-not-store/)
  assert.equal(run.pending, null)
  assert.equal(f.state().writes.length, 0)
  f.fails('REQUEST_CONFLICT', ...args)
  assert.equal(f.run(...args, '--request', 'corrected').receipts.length, 4)
})

test('two worktrees publish different specs while another publication needs recovery', t => {
  const f = githubProject(t)
  const git = (...args) => execFileSync('git', args, {cwd: f.cwd, encoding: 'utf8'})
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial')
  git('worktree', 'add', '-qb', 'second', 'second')
  const other = join(f.cwd, 'second')
  const input = report(['01'])
  const a = startReport(f, input)
  const preview = f.run('spec', '--root', other, '--report', input, '--refresh')
  f.fails('OCCUPIED', 'accept', '--root', other, '--report', input, '--publish', '--version', preview.claimVersion,
    '--owner', 'second', '--source', 'owner', '--verified', 'tracker', '--stop', 'spec')
  const b = startReport(f, input.replace('规划', '另一规格'), other)
  assert.equal(a.instance, b.instance)
  const args = ['spec', '--refresh']
  assert.equal(f.raw([...f.apply(args), '--all'], {KILL_AFTER_WRITE: '1'}).signal, 'SIGKILL')
  const pending = f.run('status').run.publishingNow
  const peer = [...args, '--root', other]
  assert.equal(f.run(...f.apply(peer)).receipt.observation.number, 2)
  assert.equal(f.run('publication', 'reconcile', '--operation', pending.id, '--refresh').receipt.observation.number, 1)
  assert.equal(f.run(...f.apply(args), '--all').receipts.length, 3)
  assert.equal(f.run(...f.apply(peer)).receipt.observation.number, 4)
  assert.equal(f.run('status').claims.length, 2)
})

test('GitHub #1238 reuses the parent and preserves human progress across two waves', t => {
  const f = githubProject(t)
  const input = report(['01', '02', '03', '04'])
  const parent = {number: 1238, id: 101, state: 'open', title: '原票', body: '原验收'}
  f.save({...f.state(), issues: [parent]})
  const source = ['--report', input, '--parent', '1238']
  const preview = f.run('spec', ...source, '--refresh')
  assert.equal(preview.action.key, 'T01')
  assert.equal(f.state().writes.length, 0)
  f.run('accept', '--publish', ...source, '--version', preview.claimVersion,
    '--owner', 'A', '--source', 'owner', '--verified', 'tracker', '--stop', 'spec')
  const args = ['spec', '--refresh']
  for (let index = 0; index < 11; index++) {
    const plan = f.run(...args)
    assert.ok(plan.action)
    f.run(...args, '--yes', '--version', plan.version, '--source', 'owner')
  }
  const db = f.state()
  assert.deepEqual(db.issues[0], parent)
  assert.deepEqual(db.issues.slice(1).map(i => i.parent), [101, 101, 101, 101])
  assert.deepEqual(db.issues.at(-1).dependencies, [102, 103])
  assert.match(db.comments[0].body, /T04 #1242/)
  assert.match(db.comments[0].body, /\| 2 \| 待开始/)
  db.comments[0].body = db.comments[0].body.replace('待开始', '人工进度')
  db.issues[1].state = 'closed'
  db.issues[1].body = '<!-- jsk:0123456789abcdef:T01 -->\n原有票据'
  f.save(db)
  const repeated = f.run('spec', ...source, '--map', 'T01=1239', '--refresh')
  assert.equal(repeated.action, undefined)
  assert.equal(repeated.matches[1].state, 'closed')
  assert.deepEqual(f.state(), db)
  f.checkTree()
})

test('GitHub spec resolves tracker ambiguity before reading and validates the in-memory graph', t => {
  const f = githubProject(t)
  f.write('docs/agents/issue-tracker.md', 'GitHub Issues github.com/lyousan/bodapi github.com/lyousan/other')
  const input = report(['01'])
  f.fails('VERIFY_REPOSITORY', 'spec', '--report', input, '--refresh')
  f.fails('INVALID_GRAPH', 'spec', '--report', input.replace('None', '01'), '--repo', repo)
  f.fails('SCENARIO_GAP', 'spec', '--report', input.replace('P01', 'P02'), '--repo', repo)
  f.fails('INVALID_SPEC', 'spec', '--report', '{', '--repo', repo)
  assert.equal(f.read('requests'), '')
})

test('spec validates scenarios and direct edges offline before publishing', t => {
  const f = fixture(t)
  const draft = f.run(...spec)
  assert.deepEqual(draft.tickets[1].dependencies, ['T01'])
  assert.match(draft.waves, /按序整合/)
  assert.doesNotMatch(JSON.stringify(draft), /私有材料/)
  f.write('spec.md', f.read('spec.md') + '\nP03')
  f.fails('SCENARIO_GAP', ...remote)
  f.write('issues/01.md', f.read('issues/01.md').replace('None', '02'))
  f.fails('INVALID_GRAPH', ...spec)
  assert.equal(f.read('requests'), '')
})

test('spec resumes after process death, verifies each write and publishes a single complete graph', t => {
  const f = fixture(t)
  const {run} = f.accept('spec.md', '--publish')
  const first = f.apply(remote)
  assert.equal(f.state().writes.length, 0)
  assert.equal(f.raw(first, {KILL_AFTER_WRITE: '1'}).signal, 'SIGKILL')
  const lost = f.run('status').run
  assert.equal(lost.publishingNow.kind, 'issue')
  f.fails('OPERATION_PENDING', 'progress', '--message', 'x', '--settled', 'x')
  f.run('control', 'pause', '--run', run.id, '--source', 'pause')
  const recover = ['publication', 'reconcile', '--refresh', '--operation', lost.publishingNow.id]
  assert.equal(f.run(...recover).receipt.observation.number, 1)
  assert.equal(f.run(...recover).receipt.state, 'applied')
  f.fails('NOT_READY', ...f.apply(remote))
  f.run('control', 'resume', '--run', run.id, '--pause', '1', '--source', 'resume')
  f.fails('STALE_PLAN', ...first)
  for (const kind of ['issue', 'child', 'issue', 'child', 'dependency', 'plan']) {
    const next = f.run(...remote)
    assert.equal(next.action.kind, kind)
    const attempt = f.raw(f.apply(remote, next), {LOST_REPLY: '1'})
    assert.equal(attempt.status, 0, attempt.stderr)
    assert.equal(JSON.parse(attempt.stdout).receipt.state, 'applied')
  }
  assert.equal(f.run(...remote).action, undefined)
  const db = f.state()
  assert.equal(db.writes.length, 7)
  assert.match(db.issues[2].body, /Blocked by:\*\* #2/)
  assert.deepEqual(db.issues[2].dependencies, [102])
  assert.match(db.comments[0].body, /T02 #3/)
  assert.equal(f.run('status').run.pending, null)
})

test('spec matches closed legacy issues, checks conflicts and preserves manual progress', t => {
  const f = fixture(t)
  f.accept('spec.md', '--publish')
  const issues = [1, 2, 3].map(number => ({number, id: 100 + number, title: 'legacy ' + number,
    state: number === 2 ? 'closed' : 'open', body: '人工正文', parent: number === 3 ? 101 : undefined}))
  issues[1].title = 'T01 读取01'
  issues[2].dependencies = [102]
  f.save({issues, comments: [{id: 555, body: wave.replace('T01 和 T02', '人工').replace('待开始', '已验收')}], writes: []})
  const args = [...remote, '--parent', '1', '--map', 'T01=2,T02=3']
  f.fails('VERIFY_MATCH', ...remote)
  const prior = f.apply(args)
  const db = f.state()
  db.issues[1].parent = 103
  f.save(db)
  f.fails('VERIFY_PARENT', ...prior)
  delete db.issues[1].parent
  f.save(db)
  assert.equal(f.run(...prior).receipt.kind, 'child')
  const patch = f.apply(args)
  const edit = f.state()
  edit.comments[0].body += '\n人工补充'
  f.save(edit)
  f.fails('STALE_PLAN', ...patch)
  f.run(...f.apply(args))
  assert.equal(f.run(...args).action, undefined)
  assert.equal(f.state().writes.length, 2)
  assert.ok(f.state().comments[0].body.startsWith(edit.comments[0].body))
  assert.equal(f.state().issues[1].state, 'closed')
})

function delivery(t, limit, fromSpec = false) {
  const f = fixture(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', ...args], {cwd: f.cwd, encoding: 'utf8'}).trim()
  git('init', '-b', 'main')
  f.write('.gitignore', 'gh\nrequests\nremote.json\n')
  git('add', '.')
  git('commit', '-m', 'baseline')
  const main = git('rev-parse', 'HEAD')
  git('switch', '-qc', 'feature/w1')
  f.write('app.mjs', 'export const value = 1')
  git('add', '.')
  git('commit', '-m', 'first')
  const head = git('rev-parse', 'HEAD')
  const tree = git('rev-parse', 'HEAD^{tree}')
  if (fromSpec) {
    f.accept('spec.md', '--publish')
    for (let i = 0; i < 7; i++) f.run(...f.apply(remote))
    assert.equal(f.run(...remote).action, undefined)
    f.run('complete', '--candidate', 'spec', '--message', 'published', '--settled', 'read', '--stopped')
  }
  const db = f.state()
  if (!fromSpec) db.issues = [1, 2, 3].map(number => ({number, id: number + 100, parent: number > 1 ? 101 : null,
    repository_url: 'https://api.github.com/repos/' + repo, state: 'open'}))
  db.refs = {main, 'feature/w1': head}
  db.pulls = []
  db.commit = {sha: 'a'.repeat(40), tree: {sha: tree}, parents: [{sha: main}, {sha: head}]}
  db.checks = [{id: 777, name: 'test', status: 'completed', conclusion: 'success', head_sha: head}]
  db.compare = 'identical'
  f.save(db)
  const doc = {parent: 1, children: [2, 3], wave: '1', branch: 'feature/w1', target: 'main',
    base: 'main', head, main, title: 'Wave 1', summary: '两张票', scope: 'scope report',
    evidence: '首败 #A，重试 #B，node --test 通过', unverified: 'CI', danger: 'revert'}
  if (fromSpec) {
    const selection = ['--task', repo + '#1', '--wave', '1', '--only', '2,3', '--coordinate', '2', '--refresh']
    const preview = f.run('context', ...selection)
    assert.equal(preview.snapshot.wave.reviewFrom, '1')
    assert.deepEqual(preview.frontier, [repo + '#2'])
    f.run('accept', ...selection, '--version', preview.task.version, '--verified', 'checked',
      '--source', 'owner', '--owner', 'A', '--delivery', limit, '--stop', limit)
  } else f.accept('issues/01.md', '--delivery', limit)
  function review(reviewer = 'reader') {
    const prepared = f.run('review', 'prepare', '--reviewer', reviewer, '--base', 'main',
      '--reason', 'new candidate', '--scope', 'all', '--candidate', doc.head, '--evidence', 'test', '--unverified', 'none')
    const report = {review: prepared.receipt.review, reviewer, verdict: 'APPROVE', gaps: [], findings: [],
      axes: {spec: 'checked AC', standards: 'project', ponytail: 'minimal'}}
    f.run('review', 'record', '--review', report.review, '--source', 'session',
      '--report', JSON.stringify(report))
  }
  const preview = () => ['pr', '--refresh', '--repo', repo, '--report', JSON.stringify(doc)]
  const act = kind => [...f.apply(preview()), '--authorize', kind]
  const ready = () => Object.assign(doc, {ci: [{name: 'test', id: 777, sha: head}], mergeTree: tree, acceptance: 'wave verified'})
  const finish = () => f.run('complete', '--candidate', doc.head,
    '--message', 'done', '--settled', 'checked', '--stopped')
  return {...f, doc, git, review, preview, act, ready, finish}
}

test('PR draft and native push preserve authorization, remote ownership and the PR stop', t => {
  const f = delivery(t, 'pr')
  const local = f.run('pr', '--report', JSON.stringify(f.doc))
  assert.match(local.body, /^Closes #2\nCloses #3/)
  assert.doesNotMatch(local.body, /Closes #1/)
  assert.equal(f.read('requests'), '')
  f.doc.summary = 'Fixes #1'
  f.fails('INVALID_SCOPE', ...f.preview())
  f.doc.summary = 'new'
  const db = f.state()
  delete db.refs[f.doc.branch]
  f.save(db)
  f.fails('REVIEW_REQUIRED', ...f.act('push'))
  f.review()
  f.fails('DELIVERY_LIMIT', ...f.act('pr'))
  const push = f.act('push')
  const permit = f.run(...push)
  f.fails('NOT_READY', ...push)
  assert.equal(f.state().writes.length, 0)
  const recover = ['publication', 'reconcile', '--operation', permit.operation, '--refresh']
  f.fails('UNCERTAIN', ...recover)
  db.refs[f.doc.branch] = permit.native.head
  f.save(db)
  assert.equal(f.run(...recover).receipt.state, 'applied')
  assert.equal(f.raw(f.act('pr'), {KILL_AFTER_WRITE: '1'}).signal, 'SIGKILL')
  const interrupted = f.run('status').run
  const lost = interrupted.publishingNow
  const round = f.run('resume', '--through', String(interrupted.through))
  assert.equal(round.run.delivery, 'pr')
  assert.equal(round.run.publishingNow.id, lost.id)
  f.run('resume', '--confirm', String(round.run.round))
  assert.equal(f.run('publication', 'reconcile', '--operation', lost.id,
    '--refresh').receipt.observation.number, 42)
  assert.equal(f.run(...f.preview()).action, undefined)
  assert.equal(f.run('pr', '--repo', repo, '--pull', '42', '--refresh').pull.head, f.doc.head)
  f.ready()
  f.fails('DELIVERY_LIMIT', ...f.act('merge'))
  assert.equal(f.state().writes.length, 1)
  assert.equal(f.finish().run.held, false)
})

test('PR refuses stale reviews, duplicate PRs and overwrites, then refreshes the original PR with prior evidence', t => {
  const f = delivery(t, 'pr')
  f.review()
  f.run(...f.act('pr'))
  const db = f.state()
  db.pulls.push({...db.pulls[0], number: 43})
  f.save(db)
  f.fails('VERIFY_PR', ...f.preview())
  db.pulls.pop()
  f.save(db)
  f.write('app.mjs', 'export const value = 2')
  f.fails('STALE_CANDIDATE', ...f.preview())
  f.git('commit', '-am', 'second')
  f.fails('STALE_CANDIDATE', ...f.preview())
  f.doc.head = f.git('rev-parse', 'HEAD')
  f.doc.evidence = 'second attempt OK'
  f.fails('STALE_REVIEW', ...f.act('push'))
  db.pulls[0].head.sha = f.doc.head
  db.refs[f.doc.branch] = f.doc.head
  f.save(db)
  f.fails('VERIFY_BODY', ...f.preview())
  f.doc.previousBody = db.pulls[0].body
  const patch = f.act('pr')
  db.pulls[0].body += '\n人工更新'
  f.save(db)
  f.fails('VERIFY_BODY', ...patch)
  f.doc.previousBody = db.pulls[0].body
  f.doc.summary += '\n人工更新'
  f.review('reader2')
  assert.equal(f.run(...f.act('pr')).receipt.observation.number, 42)
  assert.match(f.state().pulls[0].body, /首败[\s\S]+second attempt OK/)
  assert.equal(f.state().pulls.length, 1)
  assert.equal(f.run(...f.preview()).action, undefined)
})

test('PR complete Wave from local spec through GitHub coordinator checks merge tree, current CI and ticket closure', t => {
  const f = delivery(t, 'merge', true)
  f.review()
  f.run(...f.act('pr'))
  f.ready()
  const db = f.state()
  db.commit.parents.reverse()
  f.save(db)
  f.fails('VERIFY_TREE', ...f.preview())
  db.commit.parents.reverse()
  db.checks[0].conclusion = 'failure'
  f.save(db)
  f.fails('VERIFY_CI', ...f.preview())
  db.checks[0].conclusion = 'success'
  f.save(db)
  const merge = f.act('merge')
  db.refs.main = 'b'.repeat(40)
  f.save(db)
  f.fails('STALE_CANDIDATE', ...merge)
  db.refs.main = f.doc.main
  f.save(db)
  const attempt = f.raw(merge, {DELAY_CLOSE: '1'})
  assert.equal(JSON.parse(attempt.stdout).error, 'UNCERTAIN', attempt.stderr)
  const op = f.run('status').run.publishingNow
  assert.equal(f.run(...f.preview()).delivered, false)
  const after = f.state()
  after.compare = 'behind'
  for (const item of after.issues.slice(1)) Object.assign(item, {state: 'closed', state_reason: 'completed'})
  f.save(after)
  const recover = ['publication', 'reconcile', '--operation', op.id, '--refresh']
  f.fails('UNCERTAIN', ...recover)
  after.compare = 'ahead'
  f.save(after)
  assert.deepEqual(f.run(...recover).receipt.observation.closed, [2, 3])
  assert.equal(f.run(...f.preview()).delivered, true)
  assert.equal(f.state().issues[0].state, 'open')
  assert.equal(f.state().writes.filter(w => w.method === 'PUT').length, 1)
  assert.equal(f.finish().run.held, false)
  f.git('branch', '-f', 'main', 'HEAD')
  f.git('switch', '-q', 'main')
  f.git('branch', '-D', f.doc.branch)
  assert.equal(f.run(...f.preview()).delivered, true)
})
