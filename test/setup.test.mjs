import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { skillHeader } from '../skills/jsk-swarm/scripts/skill-files.mjs'

process.env.JSK_SESSION_ID = 'setup-test'
const kit = fileURLToPath(new URL('..', import.meta.url))
const cli = join(kit, 'skills/jsk-swarm/jsk.mjs')
const apply = ['init', '--offline', '--workflow', '--yes']
const tracker = 'docs/agents/issue-tracker.md'
const domain = 'docs/agents/domain.md'
const triage = 'docs/agents/triage-labels.md'
const ticket = '# 单票\nWhat to build: 实现\nStatus: ready-for-agent\nBlocked by: None\n- [ ] 核对\n'

function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'jsk 规约 ')))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  const path = file => join(cwd, file)
  mkdirSync(path('node_modules'))
  symlinkSync(kit, path('node_modules/jsk'))
  function put(file, body) {
    mkdirSync(dirname(path(file)), {recursive: true})
    writeFileSync(path(file), body)
  }
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], {cwd, encoding: 'utf8'})
    assert.ok(result.stdout, result.stderr)
    const data = JSON.parse(result.stdout)
    assert.equal(result.status, data.error || data.blocked ? 1 : 0, result.stderr)
    return data
  }
  const read = file => readFileSync(path(file), 'utf8')
  const claim = version => run('accept', '--task', 'task.md', '--owner', 'one', '--stop', '交还',
    '--version', version, '--source', '用户')
  return {cwd, path, put, read, run, claim}
}

test('user-level setup previews a clean project and hands off to the installed swarm with the same CLI', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'jsk home ')))
  t.after(() => rmSync(home, {recursive: true, force: true}))
  const cwd = join(home, 'project')
  mkdirSync(cwd)
  const {version} = JSON.parse(readFileSync(join(kit, 'package.json')))
  const pin = join(home, '.local/share/jsk', version)
  execFileSync(process.execPath, [join(kit, 'scripts/pin.mjs'), pin], {cwd})
  const setup = join(home, '.agents/skills/jsk-setup')
  mkdirSync(dirname(setup), {recursive: true})
  symlinkSync(join(pin, 'skills/jsk-setup'), setup)
  const file = join(setup, 'SKILL.md')
  const text = readFileSync(file, 'utf8')
  assert.deepEqual(skillHeader(text, file), {name: 'jsk-setup', dependencies: [], userOnly: true})
  assert.ok(text.includes('CLI ' + version + ' '))
  assert.match(readFileSync(join(setup, 'agents/openai.yaml'), 'utf8'), /allow_implicit_invocation: false/)
  const entry = join(realpathSync(setup), '../../bin/jsk.mjs')
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [...args, '--json'],
    {cwd, env: {...process.env, HOME: home}}))
  const selection = [entry, 'init', '--workflow', '--offline']
  const plan = run(...selection, '--dry-run')
  assert.equal(plan.root, cwd)
  assert.equal(plan.cli, version)
  assert.deepEqual(readdirSync(cwd), [])
  const done = run(...selection, '--yes', '--version', plan.version)
  assert.deepEqual(done.installed, ['jsk-swarm'])
  assert.deepEqual(done.written, [tracker, domain, 'AGENTS.md'])
  assert.deepEqual(readdirSync(join(cwd, '.agents/skills')), ['jsk-swarm'])
  const swarm = join(cwd, '.agents/skills/jsk-swarm/jsk.mjs')
  assert.equal(run(swarm, 'context').rules.tracker, 'local')
  const result = run(entry, 'doctor', '--offline')
  assert.equal(result.blocked, false)
  assert.equal(result.skills[0].cli.entry, swarm)
  assert.equal(existsSync(join(cwd, '.jsk/runtime')), false)
})

test('importing swarm inside an existing offline collection preserves its locked source on retry', t => {
  const {run, put, read, path} = fixture(t)
  put('vendor/skills/demo/SKILL.md', '---\nname: demo\ndescription: demo\n---\n')
  const args = [...apply, '--source', './vendor/skills', '--skill', 'demo']
  assert.deepEqual(run(...args).installed, ['demo', 'jsk-swarm'])
  const lock = read('skills-lock.json')
  assert.deepEqual(run(...args).installed, [])
  rmSync(path('.agents'), {recursive: true})
  assert.deepEqual(run('init', '--offline', '--frozen-lockfile', '--yes').installed, ['demo', 'jsk-swarm'])
  assert.equal(read('skills-lock.json'), lock)
})

test('workflow is opt-in, shows a local draft and can configure already installed skills once', t => {
  const {run, path, put, read} = fixture(t)
  const first = run(...apply, '--dry-run', '--ignore')
  assert.equal(first.workflow.tracker, 'local')
  assert.deepEqual(first.workflow.files.map(f => f.path), [tracker, domain, '.gitignore', 'AGENTS.md'])
  assert.ok(first.workflow.files.every(f => f.add))
  assert.equal(existsSync(path('.jsk')), false)
  assert.deepEqual(run('init', '--skill', 'jsk-swarm', '--yes', '--offline').installed, ['jsk-swarm'])
  assert.equal(existsSync(path('AGENTS.md')), false)
  put('.gitignore', 'user/')
  const done = run(...apply, '--ignore')
  assert.deepEqual(done.installed, [])
  assert.deepEqual(done.written, [tracker, domain, '.gitignore', 'AGENTS.md'])
  assert.equal(read('.gitignore'), 'user/\n/.jsk/\n')
  assert.match(read('AGENTS.md'), /\/jsk-swarm 继续当前任务/)
  put('AGENTS.md', read('AGENTS.md') + '\n项目约定\n')
  put(domain, read(domain) + '用户编辑\n')
  const snapshot = () => done.written.map(file => [read(file), statSync(path(file)).mtimeMs])
  const before = snapshot()
  assert.ok(run(...apply, '--ignore').workflow.files.every(file => file.action === 'reuse'))
  assert.deepEqual(snapshot(), before)
  assert.equal(run('context').rules.tracker, 'local')
  assert.equal(existsSync(path(triage)), false)
})

test('Matt navigation uses the existing section, linked custom documents and CRLF', t => {
  const {run, path, put, read} = fixture(t)
  const start = '# Rules\r\n## Agent skills\r\n### Issue tracker\r\nSee \x60team/work.md\x60\r\n' +
    '### Domain docs\r\nRead \x60GLOSSARY.md\x60 and [Domain docs](team/terms.md)\r\n'
  const end = '## Local checks\r\nDo this manually.\r\n'
  put('CLAUDE.md', start + end)
  put('team/work.md', 'GitHub Issues (acme/shop)')
  put('team/terms.md', 'GLOSSARY-MAP.md and docs/adr/')
  const result = run(...apply)
  assert.deepEqual(result.written, ['CLAUDE.md'])
  assert.ok(read('CLAUDE.md').startsWith(start) && read('CLAUDE.md').endsWith(end))
  assert.doesNotMatch(read('CLAUDE.md'), /(?<!\r)\n/)
  assert.equal(read('CLAUDE.md').split('## Agent skills').length, 2)
  assert.equal(existsSync(path('AGENTS.md')), false)
  assert.equal(existsSync(path('docs')), false)
  const {rules} = run('context')
  assert.deepEqual(rules.repositories, ['acme/shop'])
  assert.equal(rules.documents[1].source, 'CLAUDE.md')
  assert.equal(rules.documents[1].path, 'team/work.md')
  assert.equal(rules.documents[1].hash.length, 64)
  assert.deepEqual(rules.pending, [])
  assert.equal(run(...apply, '--tracker', 'local').blocked, true)
  assert.equal(run(...apply).written, undefined)
})

test('GitHub requires a confirmed repo and only selected triage adds label docs', t => {
  const {run, put, path, read} = fixture(t)
  const github = [...apply, '--tracker', 'github']
  assert.equal(run(...github).problems[0].code, 'VERIFY_REPOSITORY')
  assert.equal(existsSync(path('skills-lock.json')), false)
  put('vendor/triage/SKILL.md', '---\nname: triage\ndescription: example\n---\n')
  const done = run(...github, '--repo', 'acme/shop', '--source', './vendor/triage')
  assert.ok(done.written.includes(triage))
  assert.equal(existsSync(path('.gitignore')), false)
  const {rules} = run('context')
  assert.equal(rules.labels['ready-for-agent'], 'ready-for-agent')
  assert.deepEqual(rules.repositories, ['acme/shop'])
  assert.equal(rules.capabilities.github, 'read-only --refresh')
  put(triage, read(triage).replace('| ready-for-agent | ready-for-agent', '| ready-for-agent | custom'))
  const custom = run('context').rules
  assert.equal(custom.labels['ready-for-agent'], 'custom')
  assert.ok(custom.pending.some(item => item.code === 'VERIFY_LABELS'))
  put('feature/spec.md', '# 规格')
  put('feature/issues/01-task.md', ticket.replace('ready-for-agent', 'custom'))
  put('feature/issues/02-task.md', ticket)
  const graph = run('context', '--task', 'feature/spec.md')
  assert.deepEqual(graph.frontier, ['feature/issues/01-task.md'])
  assert.equal(graph.tickets[0].status, 'ready-for-agent')
})

test('blocked skills, stale previews, invalid links and ambiguous rules cannot publish setup', t => {
  const {run, path, put, read} = fixture(t)
  put('AGENTS.md', 'user')
  assert.equal(run(...apply, '--skill', 'unknown').blocked, true)
  const plan = run(...apply, '--dry-run')
  put('AGENTS.md', 'edited')
  assert.equal(run(...apply, '--version', plan.version).error, 'PREVIEW_CHANGED')
  assert.equal(read('AGENTS.md'), 'edited')
  put('CLAUDE.md', '[Issue tracker](one.md)')
  put('AGENTS.md', '[Issue tracker](two.md)')
  put('one.md', 'GitHub Issues (acme/shop)')
  put('two.md', 'Local Markdown .scratch/')
  assert.ok(run('context').rules.pending.some(item => item.code === 'RULE_CONFLICT'))
  assert.equal(run(...apply).blocked, true)
  put('AGENTS.md', '[Issue tracker](../outside.md)')
  assert.equal(run(...apply).error, 'UNSAFE_TARGET')
  assert.equal(existsSync(path('skills-lock.json')), false)
  assert.equal(existsSync(path(domain)), false)
})

test('after a forced exit during setup, retry reuses the installed skill and the edited first document', t => {
  const {cwd, run, path, put, read} = fixture(t)
  put('exit.mjs', [
    "import fs from 'node:fs'",
    "import {syncBuiltinESMExports} from 'node:module'",
    'const link = fs.linkSync',
    'fs.linkSync = (from, to) => {',
    '  link(from, to)',
    '  if (to.endsWith("/issue-tracker.md")) process.kill(process.pid, "SIGKILL")',
    '}',
    'syncBuiltinESMExports()'
  ].join('\n'))
  const result = spawnSync(process.execPath, ['--import', path('exit.mjs'), cli, ...apply],
    {cwd, env: {...process.env, TMPDIR: cwd}})
  assert.equal(result.signal, 'SIGKILL', result.stderr.toString())
  assert.ok(existsSync(path('.agents/skills/jsk-swarm/SKILL.md')))
  assert.equal(existsSync(path('AGENTS.md')), false)
  const edit = read(tracker) + '用户补充\n'
  put(tracker, edit)
  const done = run(...apply)
  assert.deepEqual(done.installed, [])
  assert.deepEqual(done.written, [domain, 'AGENTS.md'])
  assert.equal(read(tracker), edit)
})

test('free text and multiple remotes require evidence, changed material requires fresh recovery', t => {
  const {run, claim, path, put, cwd} = fixture(t)
  const git = (...args) => execFileSync('git', args, {cwd})
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://example.invalid/acme/app')
  git('remote', 'add', 'mirror', 'https://example.invalid/acme/mirror')
  put('task.md', ticket)
  put(tracker, '按团队值班表分配。')
  const preview = () => run('context', '--task', 'task.md')
  const first = preview()
  assert.deepEqual(first.rules.pending.map(p => p.code), ['VERIFY_TRACKER', 'MULTIPLE_REMOTES'])
  assert.equal(claim(first.task.version).error, 'VERIFY_RULES')
  put(tracker, '按团队值班表分配。只处理本地。')
  assert.equal(claim(first.task.version).error, 'TASK_CHANGED')
  const accepted = run('accept', '--task', 'task.md', '--version', preview().task.version, '--owner', 'one',
    '--source', '用户', '--stop', '交还', '--verified', tracker + ' 值班表允许本地任务')
  assert.match(accepted.run.verified, /值班表/)
  assert.ok(accepted.run.materials[path(tracker)])
  const bound = []
  put(tracker, '有变更，先核实。')
  assert.ok(preview().rules.pending.some(item => item.code === 'RULE_CHANGED'))
  assert.equal(run('progress', ...bound, '--message', '旧依据').error, 'RECOVERY_REQUIRED')
  const resumed = run('resume', ...bound, '--through', '1')
  put(tracker, '再次变更。')
  assert.equal(run('resume', ...bound, '--confirm', String(resumed.run.round)).error, 'STALE_CONFIRMATION')
  const latest = run('resume', ...bound, '--through', '2')
  assert.equal(run('resume', ...bound, '--confirm', String(latest.run.round)).run.recovering, false)
  assert.equal(run('progress', ...bound, '--message', '已核实', '--source', tracker,
    '--decision', '按新约定继续').run.decisions[0].source, tracker)
  rmSync(path(tracker))
  assert.ok(run('context').rules.pending.some(item => item.code === 'MISSING_RULE'))
  assert.equal(run('progress', ...bound, '--message', '缺材料').error, 'MATERIAL_MISMATCH')
  assert.equal(run('control', 'pause', '--run', accepted.run.id, '--source', '用户').run.state, 'paused')
})

test('role documents and baseline hints follow project navigation in a separate worktree', t => {
  const {cwd, put, run, read} = fixture(t)
  const git = (...args) => execFileSync('git', args, {cwd, encoding: 'utf8'})
  git('init', '-q')
  const roles = ['Coordinator', 'Implementer', 'Reviewer', 'Fixer']
  put('AGENTS.md', roles.map(role => '[' + role + '](roles/' + role + '.md)').join('\n'))
  for (const role of roles) put('roles/' + role + '.md', role + ' --base github/main')
  put(tracker, 'GitHub Issues (example/app)')
  put('task.md', ticket)
  git('add', 'AGENTS.md', 'docs', 'roles', 'task.md')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'seed')
  for (const remote of ['origin', 'github']) git('remote', 'add', remote, 'https://example.invalid/app')
  git('worktree', 'add', '-q', '--detach', 'other')
  const args = ['context', '--root', 'other']
  const {rules} = run(...args)
  assert.deepEqual(rules.repositories, ['example/app'])
  assert.deepEqual(rules.documents.filter(d => d.path.startsWith('roles/')).map(d => d.type),
    roles.map(role => role.toLowerCase()))
  assert.deepEqual(rules.pending.map(item => item.code), ['MULTIPLE_REMOTES'])
  assert.equal(rules.baselines[0].ref, 'github/main')
  const before = run(...args, '--task', 'task.md')
  put('other/roles/Coordinator.md', 'use --base origin/main')
  const updated = run(...args, '--task', 'task.md')
  assert.notEqual(updated.task.version, before.task.version)
  assert.ok(updated.rules.pending.some(issue => issue.code === 'VERIFY_BASE'))
  assert.equal(read('roles/Coordinator.md'), 'Coordinator --base github/main')
  assert.equal(run('context').rules.baselines[0].ref, 'github/main')
})
