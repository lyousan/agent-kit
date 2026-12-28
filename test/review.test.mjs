import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const cli = fileURLToPath(new URL('../test-support/engine.mjs', import.meta.url))
const blocker = {id: 'R1', severity: 'Must fix', issue: '重复提交', evidence: '入口重试', close: '相同请求仅执行一次'}
const note = {id: 'R2', severity: 'Should fix', issue: '命名', evidence: '入口'}
const axes = {spec: 'AC1', standards: '项目规约', ponytail: '重试与恢复'}

function fixture(t, {team = false, plain = false} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'jsk review ')))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', ...args], {cwd: root, encoding: 'utf8'}).trim()
  const write = (file, text) => writeFileSync(join(root, file), text)
  write('task.md', '# Retry\nStatus: ready-for-agent\nBlocked by: None\nWhat to build: 避免重复提交\n- [ ] AC1\n')
  write('a.js', 'base')
  if (!plain) {
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('commit', '-qm', 'base')
    if (team) git('worktree', 'add', '-q', '-b', 'topic', 'peer')
    else git('switch', '-qc', 'topic')
  }
  function call(...args) {
    const proc = spawnSync(process.execPath, [cli, ...args, '--json'], {cwd: root, encoding: 'utf8'})
    assert.ok(proc.stdout, proc.stderr)
    return JSON.parse(proc.stdout)
  }
  function ok(...args) {
    const result = call(...args)
    assert.ok(!result.error, JSON.stringify(result))
    return result
  }
  const opts = ['--task', 'task.md', ...team ? ['--coordinate', '1'] : []]
  const accepted = ok('accept', ...opts, '--version', ok('context', ...opts).task.version,
    '--owner', 'author', '--source', '测试', '--stop', '交还')
  const bound = ['--binding', accepted.binding]
  const run = ['--run', accepted.run.id]
  const position = () => ['--through', String(ok('status').run.through)]
  const prepare = (who = 'reviewer', candidate = 'C1', ...more) => ['review', 'prepare', ...bound,
    '--reviewer', who, '--candidate', candidate, '--scope', 'AC1', '--reason', '核实完整验收', '--evidence', 'test', '--unverified', '无',
    ...plain ? ['--file', 'a.js'] : ['--base', 'main'], ...more]
  const pack = (...args) => {
    const rid = ok(...prepare(...args)).receipt.review
    return ok('review', 'show', ...run, '--review', rid)
  }
  const record = ({review, reviewer}, report = {}) => ['review', 'record', ...bound, '--review', review,
    '--source', '已核对独立会话', '--report', JSON.stringify({review, reviewer, axes, gaps: [], findings: [], verdict: 'APPROVE', ...report})]
  const decision = (view, id = 'R1', value = 'accept') => ['review', 'decide', ...bound, '--review', view.review,
    '--finding', id, '--decision', value, '--source', '授权裁决', '--evidence', '复现核对']
  const finish = ['complete', ...bound, '--message', '通过', '--candidate', 'C1', '--stopped', '--settled', '已验']
  return {write, git, call, ok, root, bound, run, position, prepare, pack, record, finish, decision}
}

test('review package omits private history, rejects self review, conflicting verdicts and partial reports', t => {
  const {ok, call, write, prepare, pack, record, bound, finish, run, root} = fixture(t)
  assert.equal(call(...prepare()).error, 'VERIFY_CANDIDATE')
  write('a.js', 'first')
  ok('progress', ...bound, '--message', 'private-history', '--decision', 'self-assessment', '--source', 'notes')
  assert.equal(call(...prepare('author')).error, 'SELF_REVIEW')
  assert.equal(call(...prepare('fixer', 'C1', '--writer', 'fixer')).error, 'SELF_REVIEW')
  const view = pack('fresh', 'C1', '--writer', 'merger')
  assert.equal(call(...prepare('merger')).error, 'SELF_REVIEW')
  assert.doesNotMatch(JSON.stringify(view), /private-history|self-assessment|binding|materials|reports/)
  assert.match(execFileSync(process.execPath, [cli, 'review', 'show', ...run, '--review', view.review],
    {cwd: root, encoding: 'utf8'}), /主线交集/)
  assert.equal(call(...finish).error, 'REVIEW_REQUIRED')
  assert.equal(call(...record(view, {reviewer: 'other'})).error, 'WRONG_REVIEWER')
  for (const report of [{axes: {}}, {findings: [blocker]}, {gaps: ['缺规格']},
    {findings: [blocker, blocker], verdict: 'REQUEST_CHANGES'},
    {findings: [{...blocker, close: ''}], verdict: 'REQUEST_CHANGES'}]) {
    assert.equal(call(...record(view, report)).error, 'INVALID_REPORT')
  }
  const report = record(view, {verdict: 'APPROVE_WITH_NOTES', findings: [note]})
  ok('control', 'pause', ...run, '--source', '暂停')
  assert.equal(call(...report).error, 'NOT_READY')
  ok('control', 'resume', ...run, '--pause', '1', '--source', '恢复')
  ok(...report)
  assert.equal(ok(...report).execute, false)
  assert.equal(ok(...finish).run.held, false)
})

test('R13 review rejects same-status content drift, index changes, stale scope and modified acceptance', t => {
  const {write, git, call, ok, pack, record, bound, finish, root} = fixture(t)
  write('a.js', 'first')
  write('extra', 'untracked')
  const original = pack()
  ok(...record(original))
  write('extra', 'changed')
  assert.equal(call(...finish).error, 'STALE_REVIEW')
  write('extra', 'untracked')
  write('a.js', 'second')
  assert.equal(call(...finish).error, 'STALE_REVIEW')
  const changed = pack('fresh')
  assert.deepEqual(changed.snapshot.delta, ['a.js'])
  assert.equal(changed.snapshot.previous, original.snapshot.version)
  git('add', 'a.js')
  assert.equal(call(...record(changed)).error, 'STALE_REVIEW')
  const indexed = pack('third')
  ok('progress', ...bound, '--message', '新约束', '--constraint', '新验收', '--source', '用户')
  assert.equal(call(...record(indexed)).error, 'STALE_REVIEW')
  write('task.md', readFileSync(join(root, 'task.md'), 'utf8') + '- [ ] AC2\n')
  assert.equal(call(...finish).error, 'TASK_CHANGED')
  assert.equal(ok('status').run.reviews[0].report.verdict, 'APPROVE')
})

test('review captures mainline overlap and previous commits', t => {
  const {write, git, pack, ok, record} = fixture(t)
  write('a.js', 'topic')
  git('commit', '-qam', 'topic')
  const first = pack()
  ok(...record(first))
  git('switch', '-q', 'main')
  write('a.js', 'main')
  git('commit', '-qam', 'upstream')
  git('switch', '-q', 'topic')
  const latest = pack('new')
  assert.deepEqual(latest.snapshot.intersection, ['a.js'])
  assert.notEqual(latest.snapshot.version, first.snapshot.version)
  assert.equal(latest.snapshot.head, first.snapshot.head)
})

test('review in a plain directory binds the named files and keeps missing evidence pending', t => {
  const {call, ok, pack, record, finish, write} = fixture(t, {plain: true})
  const item = pack()
  ok(...record(item, {verdict: 'INCOMPLETE', gaps: ['需补证']}))
  assert.equal(call(...finish).error, 'REVIEW_REQUIRED')
  const next = pack('new')
  ok(...record(next))
  write('a.js', 'drift')
  assert.equal(call(...finish).error, 'STALE_REVIEW')
})

function reported(t, withRoles = false) {
  const f = fixture(t, {team: true})
  const {ok, bound, position, run, write} = f
  if (withRoles) {
    write('peer/AGENTS.md', '[Implementer](build.md) [Reviewer](audit.md) [Fixer](repair.md)')
    for (const name of ['build.md', 'audit.md', 'repair.md']) write('peer/' + name, name)
  }
  const first = ok('dispatch', ...bound, ...position(), '--worker', 'developer', '--step', 'retry',
    '--tree', 'peer', '--write', 'a.js', '--goal', 'AC1')
  function joinWorker(invitation, owner) {
    const receipt = ok('accept', '--root', 'peer', ...run, '--owner', owner, '--dispatch', invitation.receipt.dispatch,
      '--invite', invitation.invite, '--request', invitation.receipt.dispatch)
    return ['--root', 'peer', '--binding', receipt.binding]
  }
  function submit(worker, candidate) {
    write('peer/a.js', candidate)
    ok('complete', ...worker, '--candidate', candidate, '--evidence', 'test', '--settled', '已停', '--stopped', '--message', '交回')
  }
  const original = joinWorker(first, 'developer')
  submit(original, 'C1')
  return {...f, first, original, joinWorker, submit, dispatch: ['--dispatch', first.receipt.dispatch]}
}

test('review binds the reported worker tree and excludes its author through adoption', t => {
  const {ok, call, bound, prepare, pack, record, dispatch, root, finish, write} = reported(t)
  assert.equal(call(...prepare('developer', 'C1', ...dispatch)).error, 'SELF_REVIEW')
  const view = pack('fresh', 'C1', ...dispatch)
  assert.equal(view.root, join(root, 'peer'))
  const close = ['close', ...bound, ...dispatch, '--candidate', 'C1', '--evidence', '采纳']
  assert.equal(call(...close).error, 'REVIEW_REQUIRED')
  ok(...record(view))
  write('peer/a.js', 'changed')
  assert.equal(call(...close).error, 'STALE_REVIEW')
  write('peer/a.js', 'C1')
  ok(...close)
  assert.equal(ok(...finish).run.held, false)
})

test('review inherits the previous dispatch and requires a new approval after revision', t => {
  const {ok, call, bound, position, pack, record, dispatch, joinWorker, submit, decision} = reported(t)
  const first = pack('fresh', 'C1', ...dispatch)
  ok(...record(first, {findings: [blocker], verdict: 'REQUEST_CHANGES'}))
  ok(...decision(first))
  const revision = ok('revise', ...bound, ...position(), ...dispatch, '--candidate', 'C1', '--evidence', 'R1')
  ok('withdraw', ...bound, '--dispatch', revision.receipt.dispatch, '--source', '撤回后重派')
  const retry = ok('dispatch', ...bound, ...position(), '--step', 'retry', '--worker', 'developer',
    '--tree', 'peer', '--write', 'a.js', '--goal', 'AC1')
  submit(joinWorker(retry, 'developer'), 'C2')
  const next = ['--dispatch', retry.receipt.dispatch]
  const close = ['close', ...bound, ...next, '--candidate', 'C2', '--evidence', '采纳']
  assert.equal(call(...close).error, 'REVIEW_REQUIRED')
  const after = pack('second', 'C2', ...next)
  assert.deepEqual(after.snapshot.delta, ['a.js'])
  ok(...record(after, {resolved: [{id: 'R1', evidence: '回归验证'}]}))
  ok(...close)
})

test('review checks current coordinator identity again after a handoff', t => {
  const {ok, call, bound, position, run, pack, record, dispatch} = reported(t)
  ok(...record(pack('review-session', 'C1', ...dispatch)))
  const previous = process.env.ORCA_AGENT_SESSION_ID
  t.after(() => {
    if (previous === undefined) delete process.env.ORCA_AGENT_SESSION_ID
    else process.env.ORCA_AGENT_SESSION_ID = previous
  })
  process.env.ORCA_AGENT_SESSION_ID = 'review-session'
  const source = ['--source', '交接']
  const prepared = ok('handoff', 'prepare', ...bound, ...position(), ...source)
  const handoff = [...run, '--handoff', prepared.run.handoff.id, ...source]
  const claim = ok('handoff', 'claim', ...handoff, ...position(), '--owner', 'new-owner', '--request', 'new-owner')
  const next = ok('handoff', 'confirm', ...handoff, ...position(), '--claim', claim.claim)
  assert.equal(call('close', '--binding', next.binding, ...dispatch, '--candidate', 'C1', '--evidence', '采纳').error,
    'SELF_REVIEW')
})

test('review show refuses a rollback journal and checks pause before reading the candidate', t => {
  const {ok, call, run, write, pack, root} = fixture(t)
  write('a.js', 'first')
  const view = pack()
  const show = ['review', 'show', ...run, '--review', view.review]
  const journal = join(root, '.git/jsk/runtime.db-journal')
  writeFileSync(journal, 'journal')
  assert.equal(call(...show).error, 'RECOVERY_REQUIRED')
  assert.equal(readFileSync(journal, 'utf8'), 'journal')
  rmSync(journal)
  ok('control', 'pause', ...run, '--source', 'private-control')
  write('task.md', 'private-source')
  const paused = call(...show)
  assert.equal(paused.error, 'NOT_READY')
  assert.doesNotMatch(JSON.stringify(paused), /private|source|binding|directives/)
})

test('review delta includes changes confined to the index', t => {
  const {write, git, pack} = fixture(t)
  write('a.js', 'index-1')
  git('add', 'a.js')
  write('a.js', 'working')
  const before = pack()
  write('a.js', 'index-2')
  git('add', 'a.js')
  write('a.js', 'working')
  const after = pack('second')
  assert.equal(before.snapshot.status, after.snapshot.status)
  assert.deepEqual(after.snapshot.delta, ['a.js'])
})

test('review show avoids Git callbacks and rejects paths hidden from status', t => {
  const {write, git, pack, root, call, run, ok} = fixture(t)
  write('a.js', 'working')
  const view = pack()
  const show = ['review', 'show', ...run, '--review', view.review]
  git('config', 'core.fsmonitor', 'echo triggered > monitor')
  ok(...show)
  assert.throws(() => readFileSync(join(root, 'monitor')), {code: 'ENOENT'})
  git('config', '--unset', 'core.fsmonitor')
  git('update-index', '--assume-unchanged', 'task.md')
  assert.equal(call(...show).error, 'VERIFY_CANDIDATE')
  git('update-index', '--no-assume-unchanged', 'task.md')
  git('update-index', '--skip-worktree', 'task.md')
  assert.equal(call(...show).error, 'VERIFY_CANDIDATE')
})

test('review show never fetches a missing mainline tree in a partial clone', t => {
  const {write, git, pack, root, run} = fixture(t)
  write('a.js', 'dirty')
  const view = pack()
  const tree = git('rev-parse', 'main^{tree}')
  const object = join(root, '.git/objects', tree.slice(0, 2), tree.slice(2))
  git('config', 'remote.origin.url', 'file://' + root)
  git('config', 'remote.origin.promisor', 'true')
  git('config', 'remote.origin.partialclonefilter', 'tree:0')
  rmSync(object)
  const trace = join(root, '.git/trace')
  const result = spawnSync(process.execPath, [cli, 'review', 'show', ...run, '--review', view.review, '--json'],
    {cwd: root, encoding: 'utf8', env: {...process.env, GIT_TRACE: trace}})
  assert.equal(JSON.parse(result.stdout).error, 'VERIFY_CANDIDATE')
  assert.doesNotMatch(readFileSync(trace, 'utf8'), /git fetch|upload-pack|remote-file/)
  assert.throws(() => readFileSync(object), {code: 'ENOENT'})
})

test('review limits a repair to accepted blockers, survives pause and closes each one on an independent delta', t => {
  const {ok, call, run, root, bound, dispatch, position, pack, record, decision, original, joinWorker, submit, finish, first: reservation} = reported(t, true)
  assert.deepEqual(reservation.run.dispatches[0].roleGuide.project, ['build.md'])
  const first = pack('independent', 'C1', ...dispatch)
  assert.deepEqual(first.roleGuide, {name: 'Reviewer', skill: 'jsk-review/SKILL.md', project: ['audit.md']})
  assert.deepEqual(first.standards, ['AGENTS.md', 'audit.md'])
  const rejected = {...blocker, id: 'R3', issue: '驳回的假设'}
  ok(...record(first, {verdict: 'REQUEST_CHANGES', findings: [blocker, note, rejected]}))
  const revise = () => ['revise', ...bound, ...dispatch, ...position(), '--worker', 'fixer', '--candidate', 'C1',
    '--evidence', '主持人私有说明']
  assert.equal(call(...revise()).error, 'DECISION_REQUIRED')
  assert.equal(call(...decision(first, 'R2')).error, 'INVALID_DECISION')
  assert.equal(call(...decision(first, 'R1', 'defer')).error, 'INVALID_DECISION')
  ok(...decision(first, 'R3', 'reject'))
  ok('control', 'pause', ...run, '--source', '暂停')
  assert.equal(call(...decision(first)).error, 'NOT_READY')
  ok('control', 'resume', ...run, '--source', '继续', '--pause', '1')
  ok(...decision(first))
  assert.equal(ok(...decision(first)).execute, false)
  assert.equal(call(...revise().map(x => x === 'fixer' ? 'independent' : x)).error, 'WRONG_RECIPIENT')
  const request = revise()
  const revision = ok(...request)
  assert.equal(revision.run.roleGuide.name, 'Coordinator')
  assert.deepEqual(revision.run.dispatches.at(-1).roleGuide.project, ['repair.md'])
  assert.equal(ok(...request).execute, false)
  assert.equal(call('progress', ...original, '--message', '旧许可').error, 'STALE_BINDING')
  const fixer = joinWorker(revision, 'fixer')
  const item = ok('status', '--root', 'peer').run
  assert.equal(item.role, 'Fixer')
  assert.deepEqual(item.roleGuide, {name: 'Fixer', skill: 'jsk-swarm/references/roles/fixer.md', project: ['repair.md']})
  const recovery = ok('resume', ...fixer, ...position())
  assert.deepEqual(ok('resume', ...fixer, '--confirm', recovery.confirm).run.roleGuide, item.roleGuide)
  assert.deepEqual(item.repair.fixes.map(f => f.id), ['R1'])
  assert.equal(item.repair.fixes[0].close, blocker.close)
  assert.doesNotMatch(JSON.stringify(item), /驳回的假设|主持人私有说明|命名/)
  assert.equal(call('reassign', ...bound, '--dispatch', item.dispatch, ...position(), '--worker', 'independent',
    '--stopped', '--evidence', '退出', '--source', '授权').error, 'WRONG_RECIPIENT')
  submit(fixer, 'C2')
  const next = ['--dispatch', item.dispatch]
  const after = pack('new-reviewer', 'C2', ...next, '--mode', 'incremental')
  assert.deepEqual(after.previous.required, ['R1'])
  assert.equal(after.previous.rulings.length, 2)
  assert.deepEqual(after.snapshot.delta, ['a.js'])
  assert.equal(call(...record(after)).error, 'CLOSURE_REQUIRED')
  const resolved = [{id: 'R1', evidence: '重复请求只执行一次'}]
  assert.equal(call(...record(after, {verdict: 'REQUEST_CHANGES', resolved, findings: [rejected]})).error, 'NEW_EVIDENCE_REQUIRED')
  ok(...record(after, {verdict: 'APPROVE_WITH_NOTES', resolved, findings: [note]}))
  assert.equal(call('revise', ...bound, ...next, ...position(), '--candidate', 'C2', '--evidence', '搭车').error, 'NO_REPAIR')
  const board = execFileSync(process.execPath, [cli, 'board'], {cwd: root, encoding: 'utf8'})
  assert.match(board, /R3 驳回/)
  assert.match(board, /APPROVE_WITH_NOTES/)
  ok('close', ...bound, ...next, '--candidate', 'C2', '--evidence', '复审通过')
  ok(...finish)
  assert.deepEqual(ok('status').claims, [])
})

test('review recurrence requires common cause and notification, retains open blockers and catches new findings', t => {
  const {ok, call, pack, decision, record, finish, write, prepare, bound, position} = fixture(t, {plain: true})
  const first = pack()
  ok(...record(first, {findings: [blocker], verdict: 'REQUEST_CHANGES'}))
  assert.equal(call(...prepare('next')).error, 'DECISION_REQUIRED')
  const single = ok(...decision(first))
  assert.equal(single.run.role, 'Implementer')
  assert.equal(single.run.roleGuide.name, 'Fixer')
  const recovery = ok('resume', ...bound, ...position())
  assert.equal(ok('resume', ...bound, '--confirm', recovery.confirm).run.roleGuide.name, 'Fixer')
  write('a.js', 'retry')
  const after = pack('next', 'C1', '--mode', 'incremental')
  assert.equal(ok('status').run.roleGuide.name, 'Implementer')
  const extra = {...blocker, id: 'R4', issue: '新的失败路径'}
  ok(...record(after, {findings: [blocker, extra], verdict: 'REQUEST_CHANGES'}))
  assert.equal(call(...decision(after)).error, 'MISSING_FIELD')
  assert.equal(call(...decision(after), '--cause', '遗漏重放').error, 'MISSING_FIELD')
  const result = ok(...decision(after), '--cause', '遗漏重放', '--notify', '已通知整合负责人')
  assert.equal(result.run.reviews.at(-1).rulings[0].repeated, first.review)
  assert.equal(call(...finish).error, 'DECISION_REQUIRED')
  ok(...decision(after, 'R4'))
  assert.equal(call(...finish).error, 'REVIEW_REQUIRED')
  write('a.js', 'all fixed')
  const last = pack('third')
  assert.deepEqual(last.previous.required, ['R1', 'R4'])
  const resolved = last.previous.required.map(id => ({id, evidence: '已回归 ' + id}))
  assert.equal(call(...record(last, {resolved: resolved.slice(1)})).error, 'CLOSURE_REQUIRED')
  ok(...record(last, {resolved}))
  assert.equal(ok(...finish).run.state, 'succeeded')
})

test('review after withdrawal cannot release with abandoned fixes or silently broaden the new write scope', t => {
  const {ok, call, bound, position, pack, record, dispatch, decision, finish} = reported(t)
  const first = pack('independent', 'C1', ...dispatch)
  ok(...record(first, {findings: [blocker], verdict: 'REQUEST_CHANGES'}))
  ok(...decision(first))
  const repair = ok('revise', ...bound, ...position(), ...dispatch, '--candidate', 'C1', '--evidence', 'R1')
  ok('withdraw', ...bound, '--dispatch', repair.receipt.dispatch, '--source', '误投')
  assert.equal(call(...finish).error, 'REVIEW_REQUIRED')
  assert.equal(call('dispatch', ...bound, ...position(), '--step', 'retry', '--worker', 'developer',
    '--tree', 'peer', '--write', 'a.js', '--write', 'other.js', '--goal', '扩大').error, 'INVALID_SCOPE')
})

test('review rulings survive coordinator replacement, stale callbacks and duplicate repair receipts', t => {
  const {ok, call, run, bound, dispatch, pack, position, record, decision, joinWorker, submit, finish} = reported(t)
  const first = pack('independent', 'C1', ...dispatch)
  ok(...record(first, {verdict: 'REQUEST_CHANGES', findings: [blocker]}))
  ok(...decision(first))
  const source = ['--source', '新协调者']
  const prepared = ok('handoff', 'prepare', ...bound, ...position(), ...source)
  const link = [...run, '--handoff', prepared.run.handoff.id, ...source]
  const claim = ok('handoff', 'claim', ...link, '--owner', 'replacement', '--request', 'replace', ...position())
  const next = ok('handoff', 'confirm', ...link, '--claim', claim.claim, ...position())
  const old = bound[1]
  const revise = ['revise', ...bound, ...dispatch, ...position(), '--candidate', 'C1', '--evidence', 'R1']
  assert.equal(call(...revise).error, 'STALE_BINDING')
  const rebind = args => args.map(x => x === old ? next.binding : x)
  const repair = ok(...rebind(revise))
  assert.equal(repair.run.dispatches.at(-1).repair.fixes[0].id, 'R1')
  const worker = joinWorker(repair, 'developer')
  assert.equal(ok(...rebind(revise)).invite, undefined)
  submit(worker, 'C2')
  bound[1] = next.binding
  const newTarget = ['--dispatch', repair.receipt.dispatch]
  const review = pack('incremental', 'C2', ...newTarget, '--mode', 'incremental')
  assert.equal(review.previous.rulings[0].owner, 'author')
  ok(...record(review, {resolved: [{id: 'R1', evidence: '独立复验'}]}))
  const close = ['close', ...bound, ...newTarget, '--candidate', 'C2', '--evidence', '通过']
  ok(...close)
  assert.equal(ok(...close).execute, false)
  ok(...rebind(finish))
  assert.deepEqual(ok('status').claims, [])
})

for (const joinFirst of [true, false]) {
  test('repair and coordinator roles remain exclusive across handoff, joinFirst=' + joinFirst, t => {
    const {call, ok, bound, dispatch, pack, position, record, decision, run, joinWorker, submit} = reported(t)
    const first = pack('independent', 'C1', ...dispatch)
    ok(...record(first, {findings: [blocker], verdict: 'REQUEST_CHANGES'}))
    ok(...decision(first))
    const repair = ok('revise', ...bound, ...dispatch, ...position(), '--candidate', 'C1', '--worker', 'F', '--evidence', 'R1')
    const source = ['--source', '交接']
    const prepared = ok('handoff', 'prepare', ...bound, ...position(), ...source)
    const transfer = [...run, '--handoff', prepared.run.handoff.id, ...source]
    const claim = owner => ['handoff', 'claim', ...transfer, ...position(), '--owner', owner, '--request', 'claim-' + owner]
    assert.equal(call(...claim('F')).error, 'HANDOFF_BUSY')
    const receiver = ok(...claim('new-coordinator'))
    let fixer
    if (joinFirst) fixer = joinWorker(repair, 'F')
    const next = ok('handoff', 'confirm', ...transfer, ...position(), '--claim', receiver.claim)
    if (!joinFirst) fixer = joinWorker(repair, 'F')
    submit(fixer, 'C2')
    assert.equal(next.run.owner, 'new-coordinator')
    assert.equal(ok('status').run.dispatches.at(-1).state, 'reported')
  })
}

test('repair transfers the wait reservation until withdrawal, redispatch, independent approval and release', t => {
  const {ok, call, bound, dispatch, pack, position, record, decision, joinWorker, submit, finish} = reported(t)
  ok('wait', ...bound, ...position(), '--step', 'integrate', '--after', 'retry')
  ok('close', ...bound, ...dispatch, '--candidate', 'C1', '--evidence', '验收')
  const integrate = () => ['dispatch', ...bound, ...position(), '--step', 'integrate', '--tree', 'peer',
    '--worker', 'integrator', '--goal', '整合', '--write', 'a.js']
  const original = ok(...integrate())
  submit(joinWorker(original, 'integrator'), 'combined')
  const target = ['--dispatch', original.receipt.dispatch]
  const review = pack('independent', 'combined', ...target)
  ok(...record(review, {findings: [blocker], verdict: 'REQUEST_CHANGES'}))
  ok(...decision(review))
  const repair = ok('revise', ...bound, ...target, ...position(), '--candidate', 'combined', '--evidence', 'R1')
  assert.equal(repair.run.waits[0].consumedBy, repair.receipt.dispatch)
  const withdrawn = ok('withdraw', ...bound, '--dispatch', repair.receipt.dispatch, '--source', '撤回重派')
  assert.equal(withdrawn.run.waits[0].consumedBy, undefined)
  const retry = ok(...integrate())
  assert.equal(retry.run.waits[0].consumedBy, retry.receipt.dispatch)
  assert.equal(retry.run.dispatches.at(-1).repair.fixes[0].id, 'R1')
  assert.equal(call(...integrate()).error, 'WAITING')
  submit(joinWorker(retry, 'integrator'), 'integrated')
  const renewed = ['--dispatch', retry.receipt.dispatch]
  const after = pack('second', 'integrated', ...renewed, '--mode', 'incremental')
  assert.deepEqual(after.previous.required, ['R1'])
  ok(...record(after, {resolved: [{id: 'R1', evidence: '重复提交回归'}]}))
  ok('close', ...bound, ...renewed, '--candidate', 'integrated', '--evidence', '通过')
  ok(...finish)
  assert.deepEqual(ok('status').claims, [])
})
