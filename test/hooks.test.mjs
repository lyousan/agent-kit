import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../skills/jsk-swarm/jsk.mjs', import.meta.url))
const file = '.codex/hooks.json'

function project(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'jsk hooks ')))
  t.after(() => rmSync(base, {recursive: true, force: true}))
  const cwd = join(base, 'project')
  const env = {PATH: process.env.PATH, HOME: base, CODEX_HOME: join(base, 'user'), CODEX_THREAD_ID: 'private-thread'}
  execFileSync('git', ['init', '-q', cwd], {env})
  mkdirSync(join(cwd, '.codex'))
  const path = join(cwd, file)
  function invoke(...args) {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], {cwd, env, encoding: 'utf8'})
    assert.ok(result.stdout, result.stderr)
    return JSON.parse(result.stdout)
  }
  return {env, cwd, path, invoke}
}

function old(name) {
  const command = 'python3 "$(git rev-parse --show-toplevel)/.agents/skills/' + name + '-implement/scripts/checkpoint.py" hook'
  return {matcher: '^(compact|resume)$', hooks: [{type: 'command', command, timeout: 5}]}
}

test('doctor identifies project, agy and user recovery sources without disclosing commands or IDs', t => {
  const {env, cwd, path, invoke} = project(t)
  mkdirSync(env.CODEX_HOME)
  writeFileSync(join(env.CODEX_HOME, 'config.toml'), '[[hooks.SessionStart]]\n')
  mkdirSync(join(cwd, '.agents'))
  writeFileSync(join(cwd, '.agents/hooks.json'), '{"prismitm-implement-checkpoint":{}}')
  const read = () => invoke('doctor', '--offline').hooks
  assert.equal(read().codex.state, 'absent')
  const groups = [old('bodapi'), old('prismitm')]
  for (const state of ['conflict', 'bodapi']) {
    const before = JSON.stringify({hooks: {SessionStart: groups}})
    writeFileSync(path, before)
    const data = read()
    assert.equal(data.codex.state, state)
    assert.equal(data.agy.state, 'prismitm')
    assert.equal(data.external[0].state, 'review')
    assert.deepEqual(data.hosts, ['Codex'])
    assert.doesNotMatch(JSON.stringify(data), /python3|private-thread/)
    assert.equal(readFileSync(path, 'utf8'), before)
    groups.pop()
  }
  writeFileSync(path, '{')
  assert.equal(read().codex.state, 'invalid')
})

function setup(t) {
  const fixture = project(t)
  const {cwd, invoke} = fixture
  const skill = join(cwd, '.agents/skills/jsk-swarm')
  cpSync(dirname(cli), skill, {recursive: true})
  const plan = (choice = 'codex') => invoke('init', '--hooks', choice, '--dry-run')
  const apply = data => invoke('init', '--hooks', data.change.choice, '--version', data.version, '--yes')
  return {...fixture, skill, plan, apply, backup: join(cwd, '.git/jsk-codex-hook.json')}
}

test('add only on confirmation, repeated installation, missing skill and exact removal', t => {
  const {path, cwd, plan, apply, skill, invoke} = setup(t)
  const data = plan()
  assert.equal(data.change.action, 'add')
  assert.equal(existsSync(path), false)
  assert.equal(invoke('init', '--hooks', 'codex', '--yes').error, 'MISSING_VERSION')
  assert.deepEqual(apply(data).written, [file])
  assert.equal(plan().change.action, 'reuse')
  assert.deepEqual(apply(plan()).written, undefined)
  const {command} = JSON.parse(readFileSync(path)).hooks.SessionStart[0].hooks[0]
  rmSync(skill, {recursive: true})
  assert.equal(execFileSync('/bin/sh', ['-c', command], {cwd}).length, 0)
  assert.equal(plan().problems[0].code, 'VERIFY_HOOK_ENTRY')
  assert.deepEqual(apply(plan('remove-codex')).written, [file])
  assert.equal(existsSync(path), false)
  assert.equal(plan('remove-codex').change.action, 'reuse')
})

test('both migrations preserve unrelated hooks, detect concurrent edits, restore original bytes', t => {
  const {path, plan, apply, backup} = setup(t)
  const other = {hooks: [{type: 'command', command: 'private-command'}]}
  for (const name of ['bodapi', 'prismitm', null]) {
    const config = {hooks: {Stop: [other], SessionStart: name ? [other, old(name)] : [other]}}
    const original = JSON.stringify(config, null, '\t').replaceAll('\n', '\r\n')
    writeFileSync(path, original)
    const preview = plan()
    assert.equal(preview.change.action, name ? 'replace' : 'add')
    assert.doesNotMatch(JSON.stringify(preview), /private-command/)
    writeFileSync(path, original + '\n')
    assert.equal(apply(preview).error, 'PREVIEW_CHANGED')
    assert.equal(existsSync(backup), false)
    writeFileSync(path, original)
    assert.equal(apply(preview).mode, 'apply')
    const active = readFileSync(path, 'utf8')
    const {hooks} = JSON.parse(active)
    assert.deepEqual(hooks.Stop, [other])
    assert.deepEqual(hooks.SessionStart[0], other)
    assert.equal(hooks.SessionStart.length, 2)
    assert.doesNotMatch(active, /checkpoint\.py/)
    writeFileSync(path, active + '\n')
    assert.equal(plan('remove-codex').problems[0].code, 'HOOK_CHANGED')
    assert.equal(readFileSync(path, 'utf8'), active + '\n')
    writeFileSync(path, active)
    assert.equal(apply(plan('remove-codex')).mode, 'apply')
    assert.equal(readFileSync(path, 'utf8'), original)
    assert.equal(existsSync(backup), false)
  }
})

test('re-plan after interrupted backup or restore, protect modified and duplicate handlers and links', t => {
  const {path, plan, apply, backup, env} = setup(t)
  const original = JSON.stringify({hooks: {SessionStart: [old('prismitm')]}})
  writeFileSync(path, original)
  apply(plan())
  assert.ok(existsSync(backup))
  writeFileSync(path, original)
  assert.equal(apply(plan()).mode, 'apply')
  writeFileSync(path, original)
  assert.equal(plan('remove-codex').change.action, 'cleanup')
  apply(plan('remove-codex'))
  assert.equal(existsSync(backup), false)
  for (const text of ['{"hooks":{},"hooks":{}}', original.replace('"timeout":5', '"timeout":10'),
    JSON.stringify({hooks: {SessionStart: [old('bodapi'), old('bodapi')]}})]) {
    writeFileSync(path, text)
    assert.equal(plan().problems[0].code, 'VERIFY_HOOK')
    assert.equal(readFileSync(path, 'utf8'), text)
  }
  rmSync(path)
  mkdirSync(env.CODEX_HOME)
  writeFileSync(join(env.CODEX_HOME, 'hooks.json'), original)
  assert.equal(plan().problems[0].code, 'VERIFY_HOOK_SOURCE')
  symlinkSync(join(env.CODEX_HOME, 'hooks.json'), path)
  assert.equal(plan().problems[0].code, 'VERIFY_HOOK')
})

test('linked worktrees resolve the main source without editing either checkout', t => {
  const {cwd, path, env} = setup(t)
  const peer = join(dirname(cwd), 'peer')
  const git = (...args) => execFileSync('git', args, {cwd, env})
  const original = JSON.stringify({hooks: {SessionStart: [old('bodapi')]}})
  writeFileSync(path, original)
  git('add', file)
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial')
  git('worktree', 'add', '-q', peer)
  const run = spawnSync(process.execPath, [cli, 'init', '--hooks', 'codex', '--dry-run', '--json'], {cwd: peer, env})
  const plan = JSON.parse(run.stdout)
  assert.equal(plan.problems[0].code, 'HOOK_MAIN_WORKTREE')
  assert.equal(plan.hooks.main, cwd)
  assert.equal(plan.hooks.external.find(x => x.layer === 'main').state, 'bodapi')
  assert.equal(readFileSync(path, 'utf8'), original)
  assert.equal(readFileSync(join(peer, file), 'utf8'), original)
})

test('SIGKILL at publication and restoration can be retried with a fresh preview', t => {
  const {cwd, path, env, plan, apply, backup} = setup(t)
  const original = JSON.stringify({hooks: {SessionStart: [old('bodapi')]}})
  writeFileSync(path, original)
  const preload = join(cwd, 'interrupt.mjs')
  writeFileSync(preload, [
    "import fs from 'node:fs'",
    "import { syncBuiltinESMExports } from 'node:module'",
    'const link = fs.linkSync',
    'fs.linkSync = (from, to) => {',
    '  link(from, to)',
    "  if (to.endsWith('/.codex/hooks.json')) process.kill(process.pid, 'SIGKILL')",
    '}',
    'const rename = fs.renameSync',
    'fs.renameSync = (from, to) => {',
    '  rename(from, to)',
    "  if (to.endsWith('/.codex/hooks.json')) process.kill(process.pid, 'SIGKILL')",
    '}',
    'syncBuiltinESMExports()'
  ].join('\n'))
  for (const choice of ['codex', 'remove-codex']) {
    const result = spawnSync(process.execPath, ['--import', preload, cli, 'init', '--hooks', choice,
      '--yes', '--version', plan(choice).version, '--json'], {cwd, env})
    assert.equal(result.signal, 'SIGKILL')
    assert.ok(existsSync(backup))
    assert.equal(apply(plan(choice)).mode, 'apply')
    if (choice === 'codex') assert.equal(plan().hooks.codex.state, 'jsk')
  }
  assert.equal(readFileSync(path, 'utf8'), original)
  assert.equal(existsSync(backup), false)
  rmSync(path)
  const killed = spawnSync(process.execPath, ['--import', preload, cli, 'init', '--hooks', 'codex',
    '--yes', '--version', plan().version, '--json'], {cwd, env})
  assert.equal(killed.signal, 'SIGKILL')
  assert.equal(plan().change.action, 'cleanup')
  assert.equal(apply(plan()).hooks.codex.state, 'jsk')
  assert.equal(apply(plan('remove-codex')).hooks.codex.state, 'absent')
  assert.equal(existsSync(path), false)
})
