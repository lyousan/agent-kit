import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installSkills } from 'skills'
import { folderSnapshot } from '../skills/jsk-swarm/scripts/skill-files.mjs'
import { digest } from '../skills/jsk-swarm/scripts/project.mjs'

const kit = fileURLToPath(new URL('..', import.meta.url))
process.env.JSK_SESSION_ID = 'install-test'
const cli = join(kit, 'bin/jsk.mjs')
const add = ['init', '--offline', '--yes', '--source', './vendor/a', '--source', './vendor/b']
const one = ['init', '--offline', '--yes', '--source', './vendor/a']
const frozen = ['init', '--offline', '--frozen-lockfile', '--yes']

function snapshot(root) {
  return readdirSync(root, {recursive: true, withFileTypes: true}).map(item => {
    const path = join(item.parentPath, item.name)
    return [path, statSync(path).mtimeMs, item.isFile() && digest(readFileSync(path))]
  })
}

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-install-')))
  t.after(() => rmSync(base, {recursive: true, force: true}))
  const cwd = join(base, '项目 路径')
  const env = {...process.env, TMPDIR: base, HOME: base, CODEX_HOME: join(base, '.codex')}
  const lock = join(cwd, 'skills-lock.json')
  const target = name => join(cwd, '.agents/skills', name)
  const source = name => join(cwd, 'vendor', name)
  for (const name of ['a', 'b']) {
    mkdirSync(source(name), {recursive: true})
    writeFileSync(join(source(name), 'SKILL.md'),
      '---\nname: ' + name + '\ndescription: demo\ndisable-model-invocation: true\n---\nBody\n')
    writeFileSync(join(source(name), 'LICENSE'), 'license ' + name)
  }
  function invoke(entry, ...args) {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], {cwd, env, encoding: 'utf8'})
    assert.ok(result.stdout, result.stderr)
    const data = JSON.parse(result.stdout)
    assert.equal(result.status, data.error || data.blocked ? 1 : 0, result.stderr)
    return data
  }
  return {base, cwd, env, lock, target, source, invoke, run: (...args) => invoke(cli, ...args)}
}

test('upstream local copy preserves the whole skill and repeated init writes nothing', t => {
  const f = fixture(t)
  writeFileSync(join(f.cwd, '.gitignore'), '/personal\n')
  const installed = f.run(...add)
  assert.deepEqual(installed.installed, ['a', 'b'])
  for (const row of installed.skills) {
    assert.equal(row.action, 'reuse')
    assert.equal(row.locked.source, './vendor/' + row.name)
    assert.equal(row.locked.computedHash, row.installedHash)
    for (const file of ['LICENSE', 'SKILL.md']) {
      assert.deepEqual(readFileSync(join(row.path, file)), readFileSync(join(f.source(row.name), file)))
    }
  }
  assert.equal(readFileSync(join(f.cwd, '.gitignore'), 'utf8'), '/personal\n')
  const before = snapshot(f.cwd)
  assert.equal(f.run('doctor').blocked, false)
  assert.deepEqual(f.run(...add).installed, [])
  assert.deepEqual(snapshot(f.cwd), before)
})

test('frozen install in a new directory needs only the lock and relative sources, even without git or npm', t => {
  const from = fixture(t)
  const to = fixture(t)
  rmSync(join(to.cwd, 'vendor'), {recursive: true})
  writeFileSync(join(from.source('a'), 'script.mjs'), 'export const value = 1')
  writeFileSync(join(from.source('b'), '模板.md'), '# 模板')
  writeFileSync(from.source('LICENSE'), 'collection license')
  const bundle = join(from.base, '离线 介质')
  const pin = spawnSync(process.execPath, [join(kit, 'scripts/pin.mjs'), bundle, from.source('')])
  assert.equal(pin.status, 0, pin.stderr.toString())
  const media = join(bundle, 'vendor/skills')
  assert.equal(readFileSync(join(media, 'LICENSE'), 'utf8'), 'collection license')
  const entry = join(bundle, 'bin/jsk.mjs')
  const args = [entry, 'init', '--offline', '--source', join(media, 'a/SKILL.md'), '--source', join(media, 'b')]
  from.env.PATH = ''
  const plan = from.invoke(...args, '--dry-run')
  assert.deepEqual(plan.skills.map(row => row.importTo), ['a', 'b'].map(name => from.source('skills/' + name)))
  assert.equal(existsSync(from.lock), false)
  const installed = from.invoke(...args, '--yes', '--version', plan.version)
  assert.deepEqual(installed.installed, ['a', 'b'])
  const bytes = readFileSync(from.lock)
  assert.ok(!bytes.includes(from.base))
  cpSync(from.lock, to.lock)
  cpSync(from.source('skills'), to.source('skills'), {recursive: true})
  to.env.PATH = ''
  rmSync(media, {recursive: true})
  const preview = to.invoke(entry, ...frozen, '--dry-run')
  assert.equal(preview.blocked, false)
  assert.equal(existsSync(to.target('a')), false)
  const result = to.invoke(entry, ...frozen, '--version', preview.version)
  assert.deepEqual(result.installed, ['a', 'b'])
  for (const name of result.installed) {
    for (const file of readdirSync(from.source(name))) {
      assert.deepEqual(readFileSync(join(to.target(name), file)), readFileSync(join(from.source(name), file)))
    }
  }
  assert.equal(to.invoke(entry, 'doctor', '--offline').blocked, false)
  assert.deepEqual(readFileSync(to.lock), bytes)
  const before = snapshot(to.cwd)
  assert.deepEqual(to.invoke(entry, ...frozen).installed, [])
  assert.deepEqual(snapshot(to.cwd), before)
})

test('a mixed lock never downloads missing entries or overwrites modified copies', t => {
  const f = fixture(t)
  assert.deepEqual(f.run(...add).installed, ['a', 'b'])
  const lock = JSON.parse(readFileSync(f.lock))
  lock.skills.a = {...lock.skills.a, source: 'example/remote', sourceType: 'github', commit: 'a'.repeat(40)}
  writeFileSync(f.lock, JSON.stringify(lock))
  rmSync(f.target('b'), {recursive: true})
  assert.deepEqual(f.run(...frozen).installed, ['b'])
  rmSync(f.target('b'), {recursive: true})
  writeFileSync(join(f.target('a'), 'LICENSE'), 'user')
  const before = snapshot(f.cwd)
  assert.ok(f.run(...frozen).skills[0].issues.some(issue => issue.code === 'MODIFIED'))
  assert.deepEqual(snapshot(f.cwd), before)
  rmSync(f.target('a'), {recursive: true})
  lock.skills.c = lock.skills.a
  writeFileSync(f.lock, JSON.stringify(lock))
  const missing = f.run(...frozen)
  assert.equal(missing.blocked, true)
  assert.deepEqual(missing.skills.filter(s => s.action === 'missing').map(s => s.name), ['a', 'c'])
  assert.equal(existsSync(f.target('b')), false)
  assert.equal(readFileSync(f.lock, 'utf8'), JSON.stringify(lock))
})

test('frozen selection rejects missing locks, new selections, unavailable sources and missing dependencies', t => {
  const f = fixture(t)
  assert.equal(f.run(...frozen).problems[0].code, 'EMPTY_LOCK')
  assert.equal(f.run(...frozen, '--skill', 'a').error, 'USAGE')
  const file = join(f.source('a'), 'SKILL.md')
  writeFileSync(file, readFileSync(file, 'utf8').replace('---\nBody', 'metadata:\n  jsk-requires: "b"\n---\nBody'))
  assert.deepEqual(f.run(...add).installed, ['a', 'b'])
  rmSync(join(f.cwd, '.agents'), {recursive: true})
  const lock = JSON.parse(readFileSync(f.lock))
  const {a, b} = lock.skills
  const expectIssue = (code, name) => {
    writeFileSync(f.lock, JSON.stringify(lock))
    const result = f.run(...frozen)
    assert.equal(result.blocked, true)
    assert.ok(result.skills.find(s => s.name === name).issues.some(issue => issue.code === code))
    assert.equal(existsSync(f.target('a')), false)
    assert.equal(readFileSync(f.lock, 'utf8'), JSON.stringify(lock))
  }
  a.sourceUrl = 'https://example.invalid/other'
  expectIssue('SOURCE_CONFLICT', 'a')
  delete a.sourceUrl
  delete lock.skills.b
  expectIssue('MISSING_DEPENDENCY', 'a')
  lock.skills.b = b
  writeFileSync(join(f.source('b'), 'LICENSE'), 'changed')
  expectIssue('SOURCE_CHANGED', 'b')
  rmSync(f.source('b'), {recursive: true})
  expectIssue('LOCAL_SOURCE', 'b')
})

test('edited installed files, unmanaged targets and source edits block the entire batch', t => {
  const f = fixture(t)
  assert.deepEqual(f.run(...one).installed, ['a'])
  const installed = join(f.target('a'), 'SKILL.md')
  const original = readFileSync(installed, 'utf8')
  writeFileSync(installed, original.replace('disable-model-invocation: true\n', ''))
  for (const [file, expected] of [[installed, 'MODIFIED'], [join(f.source('a'), 'LICENSE'), 'SOURCE_CHANGED']]) {
    if (expected === 'SOURCE_CHANGED') {
      writeFileSync(installed, original)
      writeFileSync(file, 'new license')
    }
    const before = snapshot(f.cwd)
    const plan = f.run(...add)
    assert.ok(plan.skills[0].issues.some(i => i.code === expected))
    assert.deepEqual(snapshot(f.cwd), before)
    assert.ok(!existsSync(f.target('b')))
  }
  writeFileSync(join(f.source('a'), 'LICENSE'), 'license a')
  cpSync(f.source('b'), f.target('b'), {recursive: true})
  const before = snapshot(f.cwd)
  assert.equal(f.run(...add).skills[1].issues[0].code, 'UNMANAGED')
  assert.deepEqual(snapshot(f.cwd), before)
})

test('a saved preview rejects changed sources and raw lock edits before any project write', t => {
  const f = fixture(t)
  f.run(...one)
  for (const file of [join(f.source('b'), 'LICENSE'), f.lock]) {
    const {version} = f.run(...add, '--dry-run')
    writeFileSync(file, readFileSync(file, 'utf8') + '\n')
    const before = snapshot(f.cwd)
    assert.equal(f.run(...add, '--version', version).error, 'PREVIEW_CHANGED')
    assert.deepEqual(snapshot(f.cwd), before)
  }
})

test('a symlinked target parent cannot redirect publication outside the project', t => {
  const f = fixture(t)
  const elsewhere = join(f.base, 'elsewhere')
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, join(f.cwd, '.agents'))
  assert.equal(f.run(...one).error, 'UNSAFE_TARGET')
  assert.deepEqual(readdirSync(elsewhere), [])
  assert.ok(!existsSync(f.lock))
})

test('failure preparing the second source leaves the lock and both targets unpublished', t => {
  const f = fixture(t)
  const file = join(f.source('b'), 'SKILL.md')
  const original = readFileSync(file, 'utf8')
  writeFileSync(file, original.replace('description: demo\n', ''))
  const failed = f.run(...add)
  assert.ok(failed.error)
  assert.ok(!existsSync(f.lock))
  assert.ok(!existsSync(f.target('a')))
  assert.ok(!existsSync(f.target('b')))
  writeFileSync(file, original)
  assert.deepEqual(f.run(...add).installed, ['a', 'b'])
})

test('a late edit during isolated preparation invalidates the confirmed plan before publication', t => {
  const f = fixture(t)
  f.run(...one)
  const original = readFileSync(f.lock)
  const file = join(f.target('a'), 'LICENSE')
  const preload = join(f.base, 'edit.mjs')
  writeFileSync(preload, [
    "import fs from 'node:fs'",
    "import {syncBuiltinESMExports} from 'node:module'",
    'const copy = fs.copyFileSync',
    'fs.copyFileSync = function(from, to, ...args) {',
    '  copy(from, to, ...args)',
    '  if (from === ' + JSON.stringify(f.lock) + ') fs.writeFileSync(' + JSON.stringify(file) + ', "human")',
    '}',
    'syncBuiltinESMExports()'
  ].join('\n'))
  const proc = spawnSync(process.execPath, ['--import', preload, cli, ...add, '--json'],
    {cwd: f.cwd, env: f.env, encoding: 'utf8'})
  assert.equal(JSON.parse(proc.stdout).error, 'PREVIEW_CHANGED', proc.stderr)
  assert.equal(readFileSync(file, 'utf8'), 'human')
  assert.deepEqual(readFileSync(f.lock), original)
  assert.ok(!existsSync(f.target('b')))
})

// Pause a real process at an observed filesystem boundary, without product test flags.
async function paused(f, destination, args = add) {
  const preload = join(f.base, 'pause.mjs')
  writeFileSync(preload, [
    "import fs from 'node:fs'",
    "import {syncBuiltinESMExports} from 'node:module'",
    'const rename = fs.renameSync',
    'fs.renameSync = function(from, to) {',
    '  rename(from, to)',
    '  if (to !== ' + JSON.stringify(destination) + ') return',
    "  fs.writeSync(1, 'ready')",
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000)',
    '}',
    'syncBuiltinESMExports()'
  ].join('\n'))
  const child = spawn(process.execPath, ['--import', preload, cli, ...args, '--json'], {cwd: f.cwd, env: f.env})
  const exit = once(child, 'exit')
  const ready = await Promise.race([once(child.stdout, 'data'), exit])
  assert.equal(String(ready[0]), 'ready')
  return async () => {
    child.kill('SIGKILL')
    assert.equal((await exit)[1], 'SIGKILL')
  }
}

for (const point of ['lock', 'first source']) {
  test('concurrent init and SIGKILL immediately after ' + point + ' leave a recoverable plan', async t => {
    const f = fixture(t)
    const kill = await paused(f, point === 'lock' ? f.lock : f.target('a'))
    try {
      assert.equal(f.run(...add).error, 'INIT_BUSY')
    } finally {
      await kill()
    }
    const report = f.run('doctor', '--offline')
    const expected = point === 'lock' ? ['a', 'b'] : ['b']
    assert.deepEqual(report.skills.filter(s => s.action === 'missing').map(s => s.name), expected)
    const first = point === 'lock' ? null : snapshot(f.target('a'))
    assert.deepEqual(f.run(...add).installed, expected)
    if (first) assert.deepEqual(snapshot(f.target('a')), first)
    assert.equal(f.run('doctor').blocked, false)
    assert.deepEqual(readdirSync(join(f.cwd, '.jsk')), ['init.lock'])
    const before = snapshot(f.cwd)
    assert.deepEqual(f.run(...add).installed, [])
    assert.deepEqual(snapshot(f.cwd), before)
  })
}

test('an edit to a completed source during interruption prevents the retry writing the next one', async t => {
  const f = fixture(t)
  const kill = await paused(f, f.target('a'))
  await kill()
  writeFileSync(join(f.target('a'), 'LICENSE'), 'preserve')
  const before = snapshot(f.cwd)
  assert.equal(f.run(...add).blocked, true)
  assert.ok(!existsSync(f.target('b')))
  assert.deepEqual(snapshot(f.cwd), before)
})

test('a v1 lock stays intact while the official installer rehearses migration on a copy', async t => {
  const f = fixture(t)
  cpSync(f.source('a'), f.target('a'), {recursive: true})
  const computedHash = digest('LICENSElicense aSKILL.md' + readFileSync(join(f.target('a'), 'SKILL.md'), 'utf8'))
  writeFileSync(f.lock, JSON.stringify({version: 1, skills: {a: {sourceType: 'local', source: './vendor/a', computedHash}}}))
  const before = snapshot(f.cwd)
  const result = f.run(...add)
  assert.equal(result.problems[0].code, 'LEGACY_LOCK')
  assert.equal(result.skills[0].installedHash, computedHash)
  const copy = join(f.base, 'rehearsal')
  cpSync(f.cwd, copy, {recursive: true})
  await installSkills('./vendor/b', {cwd: copy, agents: ['universal'], mode: 'copy', telemetry: false})
  const migrated = JSON.parse(readFileSync(join(copy, 'skills-lock.json')))
  assert.equal(migrated.version, 2)
  assert.ok(migrated.skills.a.computedHash)
  assert.notEqual(migrated.skills.a.computedHash, computedHash)
  assert.equal(f.run('doctor', '--root', copy).blocked, false)
  assert.deepEqual(snapshot(f.cwd), before)
})

test('standalone jsk-swarm carries the CLI without a machine or project package', t => {
  const f = fixture(t)
  const args = ['init', '--skill', 'jsk-swarm', '--offline', '--yes']
  const result = f.run(...args)
  assert.deepEqual(result.installed, ['jsk-swarm'])
  const folder = f.target('jsk-swarm')
  assert.ok(existsSync(join(folder, 'references/commands.md')))
  assert.ok(result.skills[0].userOnly)
  assert.equal(result.skills[0].locked.source, './vendor/skills/jsk-swarm')
  const proc = spawnSync(process.execPath, [join(folder, 'jsk.mjs'), 'status', '--json'],
    {cwd: f.cwd, env: f.env, encoding: 'utf8'})
  assert.equal(proc.status, 0, proc.stderr)
  assert.equal(JSON.parse(proc.stdout).database, join(f.cwd, '.jsk/runtime/runtime.db'))
  const {versions} = JSON.parse(proc.stdout)
  assert.equal(versions.skills[0].lockedVersion, versions.cli)
  assert.equal(versions.skills[0].matchesLock, true)
  assert.deepEqual(versions.mismatches, [])
  assert.deepEqual(f.run(...args).installed, [])
  assert.equal(f.run('doctor').blocked, false)
  const lock = JSON.parse(readFileSync(f.lock))
  lock.skills['jsk-swarm'].computedHash = '0'.repeat(64)
  writeFileSync(f.lock, JSON.stringify(lock))
  const drift = f.invoke(join(folder, 'jsk.mjs'), 'status').versions
  assert.deepEqual(drift.mismatches, ['jsk-swarm'])
  assert.equal(drift.skills[0].matchesLock, false)
  assert.equal(drift.skills[0].lockedVersion, undefined)
})

function mirror(t, version, collection) {
  const f = fixture(t)
  const git = (...args) => execFileSync('git', args, {cwd: f.base, env: f.env, encoding: 'utf8'}).trim()
  const repo = join(f.base, 'mirror')
  mkdirSync(repo)
  if (collection) cpSync(collection, join(repo, 'skills'), {recursive: true})
  else cpSync(f.source('a'), join(repo, 'skills/a'), {recursive: true})
  git('init', '-q', repo)
  git('-C', repo, 'add', '.')
  git('-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
  const commit = git('-C', repo, 'rev-parse', 'HEAD')
  // Only Git transport is substituted. Run the real skills installer against a local commit.
  const wrapper = join(f.base, 'git.mjs')
  const executable = git('--exec-path') + '/git'
  writeFileSync(wrapper, '#!' + process.execPath + '\n' + `
    import {spawnSync} from 'node:child_process'
    import {appendFileSync} from 'node:fs'
    const args = process.argv.slice(2).map(arg => {
      if (/^https:\\/\\/github.com\\/example\\/mirror(?:\\.git)?$/.test(arg)) {
        appendFileSync(process.env.LOG, arg + '\\n')
        return process.env.MIRROR
      }
      return arg
    })
    const env = {...process.env, GIT_ALLOW_PROTOCOL: 'file'}
    process.exit(spawnSync(process.env.REAL_GIT, args, {env, stdio: 'inherit'}).status ?? 1)
  `, {mode: 0o755})
  symlinkSync(wrapper, join(f.base, 'git'))
  const guard = join(f.base, 'offline.mjs')
  writeFileSync(guard, "globalThis.fetch = async () => { throw Error('offline') }")
  const log = join(f.base, 'requests')
  Object.assign(f.env, {PATH: f.base + ':' + f.env.PATH, MIRROR: repo, LOG: log, REAL_GIT: executable,
    NODE_OPTIONS: '--import=' + guard})
  if (collection) return {...f, log, commit}
  const entry = {sourceType: 'github', source: 'example/mirror', skillPath: 'skills/a/SKILL.md',
    computedHash: folderSnapshot(f.source('a'), version).computedHash}
  if (version === 2) entry.commit = commit
  writeFileSync(f.lock, JSON.stringify({version, skills: {a: entry}}, null, 2))
  return {...f, log}
}

test('skills add and frozen restore deliver a runnable workflow without a separate CLI', t => {
  const f = mirror(t, 2, join(kit, 'skills'))
  const skills = (...args) => execFileSync(process.execPath, [join(kit, 'node_modules/skills/bin/cli.mjs'),
    ...args, '--agent', 'universal', '--no-config', '--no-telemetry'], {cwd: f.cwd, env: f.env})
  skills('add', 'example/mirror', '--yes', '--no-gitignore')
  const lock = readFileSync(f.lock)
  const entries = JSON.parse(lock).skills
  assert.deepEqual(Object.keys(entries).sort(), ['jsk-pr', 'jsk-review', 'jsk-setup', 'jsk-spec', 'jsk-swarm'])
  assert.ok(Object.values(entries).every(row => row.commit === f.commit))
  const run = (...args) => f.invoke(join(f.target('jsk-swarm'), 'jsk.mjs'), ...args)
  const setup = ['init', '--workflow', '--offline']
  const plan = run(...setup, '--dry-run')
  assert.equal(plan.blocked, false)
  assert.equal(plan.skills[0].action, 'reuse')
  assert.deepEqual(run(...setup, '--yes', '--version', plan.version).installed, [])
  assert.ok(run(...setup, '--yes').workflow.files.every(file => !file.add))
  assert.equal(existsSync(f.source('skills')), false)
  assert.equal(existsSync(join(f.cwd, 'node_modules')), false)
  rmSync(join(f.cwd, '.agents'), {recursive: true})
  skills('install', '--frozen-lockfile')
  assert.deepEqual(readFileSync(f.lock), lock)
  assert.equal(run('doctor', '--offline').blocked, false)
  writeFileSync(join(f.cwd, 'task.md'), '# 接手\nStatus: ready-for-agent\nBlocked by: None\nWhat to build: 测试\n- [ ] 通过\n')
  const task = run('context', '--task', 'task.md').task
  const accepted = run('accept', '--task', 'task.md', '--version', task.version, '--owner', 'A',
    '--source', '用户', '--stop', '交还')
  assert.equal(accepted.run.cli, JSON.parse(readFileSync(join(kit, 'package.json'))).version)
  const done = run('complete', '--stopped', '--message', '完成',
    '--candidate', f.commit, '--settled', '已核清')
  assert.equal(done.run.held, false)
  const guide = join(f.target('jsk-swarm'), 'references/commands.md')
  writeFileSync(guide, '本地改动')
  assert.equal(run(...setup, '--yes').blocked, true)
  assert.equal(readFileSync(guide, 'utf8'), '本地改动')
})

for (const version of [1, 2]) {
  test('frozen GitHub v' + version + ' uses upstream only after confirmation and preserves the original lock', t => {
    const f = mirror(t, version)
    const global = join(f.base, '.agents/skills/a')
    cpSync(f.source('a'), global, {recursive: true})
    writeFileSync(join(global, 'LICENSE'), 'user')
    const before = readFileSync(f.lock)
    const args = ['init', '--refresh', '--frozen-lockfile']
    const preview = f.run(...args, '--dry-run')
    assert.equal(preview.blocked, false)
    assert.equal(preview.skills[0].ambiguous, true)
    assert.equal(f.run(...frozen).blocked, true)
    assert.equal(existsSync(f.log), false)
    const result = f.run(...args, '--yes', '--version', preview.version)
    assert.deepEqual(result.installed, ['a'], JSON.stringify(result))
    const requests = readFileSync(f.log, 'utf8')
    assert.match(requests, /example\/mirror/)
    assert.deepEqual(f.run(...args, '--yes').installed, [])
    writeFileSync(join(f.target('a'), 'LICENSE'), 'project')
    assert.equal(f.run(...args, '--yes').blocked, true)
    assert.equal(readFileSync(join(f.target('a'), 'LICENSE'), 'utf8'), 'project')
    assert.equal(readFileSync(join(global, 'LICENSE'), 'utf8'), 'user')
    assert.equal(readFileSync(f.log, 'utf8'), requests)
    assert.deepEqual(readFileSync(f.lock), before)
  })
}

test('failed frozen restore reports the upstream cause without terminal redraws', t => {
  const f = mirror(t, 2)
  f.env.MIRROR = join(f.base, 'missing-source')
  const result = f.run('init', '--refresh', '--frozen-lockfile', '--yes')
  assert.equal(result.error, 'RESTORE_FAILED')
  assert.match(result.message, /example\/mirror/)
  assert.ok(!result.message.includes('\x1b'))
  assert.equal(existsSync(f.target('a')), false)
})

test('a legacy source that has drifted never publishes a partial restore', t => {
  const f = mirror(t, 1)
  const lock = JSON.parse(readFileSync(f.lock))
  lock.skills.a.computedHash = 'a'.repeat(64)
  lock.skills.b = {source: './vendor/b', sourceType: 'local', computedHash: folderSnapshot(f.source('b'), 1).computedHash}
  writeFileSync(f.lock, JSON.stringify(lock))
  const result = f.run('init', '--frozen-lockfile', '--refresh', '--yes')
  assert.equal(result.error, 'INSTALL_MISMATCH', JSON.stringify(result))
  assert.equal(existsSync(f.target('a')), false)
  assert.equal(existsSync(f.target('b')), false)
  assert.equal(readFileSync(f.lock, 'utf8'), JSON.stringify(lock))
})

test('interrupted online restore reuses the published remote and only fills the local gap', async t => {
  const f = mirror(t, 2)
  const lock = JSON.parse(readFileSync(f.lock))
  lock.skills.b = {source: './vendor/b', sourceType: 'local', skillPath: 'SKILL.md',
    computedHash: folderSnapshot(f.source('b')).computedHash}
  writeFileSync(f.lock, JSON.stringify(lock))
  const args = ['init', '--refresh', '--frozen-lockfile', '--yes']
  const kill = await paused(f, f.target('a'), args)
  await kill()
  assert.equal(existsSync(f.target('b')), false)
  const requests = readFileSync(f.log, 'utf8')
  assert.deepEqual(f.run(...args).installed, ['b'])
  assert.equal(readFileSync(f.log, 'utf8'), requests)
  assert.equal(readFileSync(f.lock, 'utf8'), JSON.stringify(lock))
})

test('jsk-review installs its matching swarm entry offline', t => {
  const f = fixture(t)
  mkdirSync(join(f.cwd, 'node_modules'))
  symlinkSync(kit, join(f.cwd, 'node_modules/jsk'))
  const args = ['init', '--skill', 'jsk-review', '--offline', '--yes']
  assert.deepEqual(f.run(...args).installed.sort(), ['jsk-review', 'jsk-swarm'])
  assert.ok(existsSync(join(f.target('jsk-review'), 'SKILL.md')))
  assert.deepEqual(f.run(...args).installed, [])
  assert.equal(f.run('doctor').blocked, false)
})

test('spec and PR share swarm, preserve local edits and restore from the upstream lock', t => {
  const f = fixture(t)
  mkdirSync(join(f.cwd, 'node_modules'))
  symlinkSync(kit, join(f.cwd, 'node_modules/jsk'))
  const args = ['init', '--skill', 'jsk-spec,jsk-pr', '--offline', '--yes']
  assert.deepEqual(f.run(...args).installed.sort(), ['jsk-pr', 'jsk-spec', 'jsk-swarm'])
  const lock = readFileSync(f.lock)
  rmSync(f.target('jsk-spec'), {recursive: true})
  assert.deepEqual(f.run(...frozen).installed, ['jsk-spec'])
  assert.deepEqual(readFileSync(f.lock), lock)
  assert.deepEqual(f.run(...args).installed, [])
  const path = join(f.target('jsk-pr'), 'SKILL.md')
  writeFileSync(path, readFileSync(path, 'utf8') + '\nlocal edits\n')
  const before = snapshot(f.cwd)
  assert.ok(f.run(...args).skills.find(row => row.name === 'jsk-pr').issues.some(i => i.code === 'MODIFIED'))
  assert.deepEqual(snapshot(f.cwd), before)
})

test('interrupted upstream upgrade diagnoses two new and three old skills and permits a clean frozen restore', t => {
  const f = mirror(t, 2, join(kit, 'skills'))
  const upstream = (...args) => execFileSync(process.execPath, [join(kit, 'node_modules/skills/bin/cli.mjs'),
    ...args, '--agent', 'universal', '--no-config', '--no-telemetry'], {cwd: f.cwd, env: f.env})
  const addSkills = (...names) => upstream('add', 'example/mirror', '--yes', '--no-gitignore', ...names)
  const entry = join(f.target('jsk-swarm'), 'jsk.mjs')
  const run = (...args) => f.invoke(entry, ...args)
  addSkills('--skill', 'jsk-swarm')
  assert.equal(run('doctor').blocked, false)
  addSkills()
  const lock = readFileSync(f.lock)
  const current = run('doctor').cli
  const original = JSON.parse(lock)
  for (const name of ['jsk-spec', 'jsk-pr', 'jsk-review']) {
    const guide = join(f.target(name), 'SKILL.md')
    writeFileSync(guide, readFileSync(guide, 'utf8').replace(current, '0.2.0'))
    original.skills[name].computedHash = folderSnapshot(f.target(name)).computedHash
  }
  writeFileSync(f.lock, JSON.stringify(original))
  const report = run('doctor', '--offline')
  assert.ok(report.blocked)
  const old = report.skills.filter(row => !row.cli.compatible)
  assert.deepEqual(old.map(row => row.name), ['jsk-pr', 'jsk-review', 'jsk-spec'])
  assert.ok(old.every(row => row.cli.required === '0.2.0' && row.resolved === join(row.path, 'SKILL.md') &&
    row.issues.some(issue => issue.code === 'CLI_VERSION' && issue.options.length)))
  assert.equal(run('accept', '--task', 'task.md').mismatches.length, 3)
  assert.equal(existsSync(join(f.cwd, '.jsk/runtime/runtime.db')), false)
  const guide = join(f.target('jsk-pr'), 'SKILL.md')
  writeFileSync(guide, readFileSync(guide, 'utf8') + 'personal')
  assert.ok(run('doctor').skills.find(row => row.name === 'jsk-pr').issues.some(issue => issue.code === 'MODIFIED'))
  assert.match(readFileSync(guide, 'utf8'), /personal$/)
  const saved = readFileSync(guide)
  addSkills()
  assert.equal(run('doctor').blocked, false)
  assert.equal(readFileSync(guide, 'utf8') + 'personal', saved.toString().replace('0.2.0', current))
  rmSync(join(f.cwd, '.agents'), {recursive: true})
  writeFileSync(f.lock, lock)
  upstream('install', '--frozen-lockfile')
  assert.equal(run('doctor').blocked, false)
  assert.deepEqual(readFileSync(f.lock), lock)
})
