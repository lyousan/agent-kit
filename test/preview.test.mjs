import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest } from '../skills/jsk-swarm/scripts/project.mjs'

const cli = fileURLToPath(new URL('../bin/jsk.mjs', import.meta.url))
const commit = '49dd158d1076134a641b33efb035946536778336'
const body = '---\nname: demo\ndescription: Test\n---\nHello\n'
// Recorded from skills@1.11.0 add ./vendor/skills --skill demo --copy --agent universal
const local = {source: './vendor/skills', sourceType: 'local', installMode: 'copy',
  computedHash: '8b82580bc54924afc258a0b06f5df9ecd4bd5c4167e7ecc86e76b14964f2e659'}

function project(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-preview-')))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  function put(path, name = 'demo', requires = '') {
    const dir = join(cwd, path)
    mkdirSync(dir, {recursive: true})
    const extra = requires ? 'metadata:\n  jsk-requires: "' + requires + '"\n' : ''
    writeFileSync(join(dir, 'SKILL.md'), body.replace('demo', name).replace('description:', extra + 'description:'))
    return dir
  }
  function lock(skills, version = 2) {
    writeFileSync(join(cwd, 'skills-lock.json'), JSON.stringify({version, skills}))
  }
  function snapshot() {
    return readdirSync(cwd, {recursive: true, withFileTypes: true}).map(file => {
      const path = join(file.parentPath, file.name)
      return [path, file.isFile() && digest(readFileSync(path))]
    })
  }
  function run(...args) {
    const before = snapshot()
    const proc = spawnSync(process.execPath, [cli, ...args, '--json'], {cwd, encoding: 'utf8',
      env: {...process.env, HOME: cwd, CODEX_HOME: join(cwd, '.codex'), CLAUDE_CONFIG_DIR: join(cwd, '.claude'),
        PATH: cwd + ':' + process.env.PATH}})
    assert.deepEqual(snapshot(), before)
    assert.ok(proc.stdout, proc.stderr)
    const data = JSON.parse(proc.stdout)
    assert.equal(data.schemaVersion, 1)
    assert.equal(proc.status, data.error || data.blocked ? 1 : 0, proc.stderr)
    return data
  }
  return {cwd, put, lock, run}
}

test('Daily pins the reviewed graph, shares dependencies and preserves templates and invocation limits', t => {
  const f = project(t)
  const plan = f.run('init', '--preset', 'daily', '--dry-run')
  assert.equal(plan.blocked, false)
  assert.equal(plan.skills.length, 10)
  const skills = Object.fromEntries(plan.skills.map(s => [s.name, s]))
  assert.equal(Object.keys(skills).length, 10)
  assert.ok(plan.skills.every(s => s.commit === commit && s.action === 'add'))
  assert.deepEqual(skills.tdd.dependencies.map(s => [s.name, s.type]), [['codebase-design', 'conditional']])
  assert.equal(skills['grill-me'].userOnly, true)
  assert.deepEqual(skills['grill-with-docs'].dependencies.map(s => s.name), ['grilling', 'domain-modeling'])
  assert.ok(skills['diagnosing-bugs'].files.includes('scripts/hitl-loop.template.sh'))
  const custom = f.run('init', '--skill', 'pr', '--skill', 'code-review', '--source', 'https://github.com/mattpocock/skills')
  assert.deepEqual(custom.skills.map(s => s.name), ['pr', 'code-review'])
  assert.ok(custom.skills[0].files.includes('CREDITS.md'))
  assert.equal(f.run('init', '--preset', 'daily', '--offline').skills.filter(s => s.action === 'missing').length, 10)
})

test('custom local directories, collections and single files include attachments and explain missing edges and cycles', t => {
  const f = project(t)
  const dir = f.put('离线 集合/a', 'alpha', 'beta')
  writeFileSync(join(dir, 'LICENSE'), 'keep')
  f.put('离线 集合/group/b', 'beta', 'gamma')
  const args = ['init', '--offline', '--source', './离线 集合/a/SKILL.md', '--source', './离线 集合/group/b']
  const missing = f.run(...args)
  assert.deepEqual(missing.problems[0].chain, ['alpha', 'beta', 'gamma'])
  assert.ok(missing.problems[0].options.length)
  f.put('离线 集合/group/c', 'gamma', 'alpha')
  const cycle = f.run('init', '--source', './离线 集合', '--skill', 'alpha')
  assert.deepEqual(cycle.problems[0].chain, ['alpha', 'beta', 'gamma', 'alpha'])
  f.put('离线 集合/group/c', 'gamma')
  const plan = f.run(...args, '--source', './离线 集合/group/c')
  assert.deepEqual(plan.skills.map(s => s.name), ['alpha', 'beta', 'gamma'])
  assert.deepEqual(plan.skills[0].files, ['LICENSE', 'SKILL.md'])
  assert.equal(plan.blocked, false)
})

test('name and target collisions, overlaps and escaping links are refused without touching the project', t => {
  const f = project(t)
  f.put('set/a', 'tdd')
  const result = f.run('init', '--source', 'mattpocock/skills', '--source', './set/a', '--skill', 'tdd')
  assert.equal(result.problems[0].code, 'DUPLICATE_SOURCE')
  assert.equal(result.problems[0].paths.length, 2)
  const dir = f.put('set/b', 'TDD')
  assert.equal(f.run('init', '--source', './set', '--skill', 'tdd,TDD').problems[0].code, 'DUPLICATE_TARGET')
  symlinkSync(join(f.cwd, 'set/a/SKILL.md'), join(dir, 'outside'))
  assert.equal(f.run('init', '--source', './set/b', '--skill', 'TDD').problems[0].code, 'UNSAFE_LINK')
  mkdirSync(join(f.cwd, 'redirect'))
  symlinkSync(join(f.cwd, 'set/a/SKILL.md'), join(f.cwd, 'redirect/SKILL.md'))
  assert.equal(f.run('init', '--offline', '--source', './redirect/SKILL.md').problems[0].code, 'UNSAFE_LINK')
  f.put('.agents/skills/demo')
  assert.equal(f.run('init', '--source', './.agents/skills/demo', '--skill', 'demo').problems[0].code, 'SOURCE_OVERLAP')
})

test('v2 local lock matches upstream, tracks source drift separately from user edits and missing files', t => {
  const f = project(t)
  const source = f.put('vendor/skills/demo')
  const target = f.put('.agents/skills/demo')
  const args = ['init', '--source', './vendor/skills', '--skill', 'demo', '--dry-run']
  assert.equal(f.run(...args).skills[0].issues[0].code, 'UNMANAGED')
  f.lock({demo: local})
  writeFileSync(join(target, 'SKILL.md'), body.replaceAll('\n', '\r\n'))
  assert.equal(f.run(...args).skills[0].action, 'reuse')
  assert.equal(f.run('doctor', '--offline').blocked, false)
  writeFileSync(join(target, 'guide.md'), 'user')
  writeFileSync(join(source, 'guide.md'), 'upstream')
  const row = f.run(...args).skills[0]
  assert.deepEqual(row.issues.map(i => i.code), ['MODIFIED', 'SOURCE_CHANGED'])
  assert.equal(row.local.path, join(source, 'SKILL.md'))
  rmSync(target, {recursive: true})
  assert.ok(f.run('doctor').skills[0].issues.some(i => i.code === 'SOURCE_CHANGED'))
  rmSync(join(source, 'guide.md'))
  assert.equal(f.run('doctor').skills[0].action, 'missing')
  assert.equal(f.run(...args).skills[0].action, 'add')
})

test('v1 uses its original digest and always reports migration separately', t => {
  const f = project(t)
  const dir = f.put('.agents/skills/demo')
  const entry = {source: 'example/demo', sourceType: 'github', computedHash: digest('SKILL.md' + body)}
  f.lock({demo: entry}, 1)
  const first = f.run('doctor')
  assert.equal(first.problems[0].code, 'LEGACY_LOCK')
  assert.equal(first.skills[0].installedHash, entry.computedHash)
  assert.ok(!first.skills[0].issues.some(i => i.code === 'MODIFIED'))
  writeFileSync(join(dir, 'SKILL.md'), body + 'custom')
  assert.ok(f.run('doctor').skills[0].issues.some(i => i.code === 'MODIFIED'))
  f.lock({}, 9)
  assert.equal(f.run('doctor').error, 'INVALID_LOCK')
})

test('version, source and missing material diagnostics name both the lock and the installed path', t => {
  const f = project(t)
  f.put('.agents/skills/tdd', 'tdd')
  f.lock({tdd: {...local, sourceType: 'github', source: 'other/skills', commit: 'a'.repeat(40)}})
  const row = f.run('init', '--skill', 'tdd').skills[0]
  for (const code of ['MODIFIED', 'SOURCE_CONFLICT', 'VERSION_CONFLICT']) {
    assert.ok(row.issues.some(i => i.code === code))
  }
  assert.ok(row.issues.some(i => i.path.endsWith('/tdd/mocking.md')))
  assert.ok(row.issues.some(i => i.path.endsWith('/skills-lock.json')))
})

test('doctor checks the project lock independently of the Daily revision and user copies', t => {
  const f = project(t)
  const dir = f.put('.agents/skills/tdd', 'tdd')
  f.put('.codex/skills/tdd', 'tdd')
  const text = readFileSync(join(dir, 'SKILL.md'), 'utf8')
  const computedHash = digest('SKILL.md\0' + Buffer.byteLength(text) + '\0' + text)
  const entry = {source: 'mattpocock/skills', sourceType: 'github', computedHash, commit: 'b'.repeat(40)}
  f.lock({tdd: entry})
  const report = f.run('doctor')
  assert.equal(report.blocked, false)
  assert.equal(report.skills[0].commit, entry.commit)
  assert.equal(report.skills[0].loaded, 'unknown')
  assert.equal(report.skills[0].ambiguous, true)
  const plan = f.run('init', '--preset', 'daily', '--yes')
  assert.ok(plan.skills.find(row => row.name === 'tdd').issues.some(i => i.code === 'VERSION_CONFLICT'))
})

test('doctor distinguishes cli compatibility, missing material and global ambiguity from client choice', t => {
  const f = project(t)
  const dir = f.put('.agents/skills/jsk-swarm', 'jsk-swarm')
  f.put('.codex/skills/jsk-swarm', 'jsk-swarm')
  writeFileSync(join(dir, 'SKILL.md'), body.replace('demo', 'jsk-swarm') + 'CLI 0.0.1')
  const [row] = f.run('doctor').skills
  assert.equal(row.cli.compatible, false)
  assert.equal(row.loaded, 'unknown')
  assert.equal(row.ambiguous, true)
  assert.equal(row.globals.length, 1)
  assert.ok(row.issues.some(i => i.path.endsWith('/references/commands.md')))
  assert.ok(row.issues.some(i => i.path.endsWith('/references/roles/implementer.md')))
  assert.ok(row.issues.some(i => i.code === 'CLI_VERSION'))
})

test('automation requires a selection and rejects contradictory or unsupported choices', t => {
  const f = project(t)
  assert.deepEqual(f.run('init', '--yes').fields, ['preset', 'skill'])
  assert.equal(f.run('init', '--yes', '--dry-run', '--skill', 'tdd').mode, 'preview')
  assert.equal(f.run('init', '--preset', 'other').error, 'UNKNOWN_PRESET')
  assert.equal(f.run('init', '--offline', '--refresh').error, 'CONFLICT')
})

test('a homonymous custom skill cannot silently replace the reviewed Daily version', t => {
  const f = project(t)
  f.put('vendor/tdd', 'tdd')
  const plan = f.run('init', '--preset', 'daily', '--source', './vendor')
  assert.ok(plan.problems.some(p => p.code === 'PRESET_MISMATCH'))
  assert.ok(plan.problems.some(p => p.chain.join('/') === 'tdd/codebase-design'))
  const custom = f.run('init', '--source', './vendor/tdd')
  assert.deepEqual(custom.skills.map(row => row.name), ['tdd'])
  f.lock({TDD: local})
  assert.equal(f.run('init', '--source', './vendor/tdd').problems[0].code, 'DUPLICATE_TARGET')
})

test('text preview groups shared sources and displays the complete plan before confirmation', t => {
  const f = project(t)
  const result = spawnSync(process.execPath, [cli, 'init', '--skill', 'grill-me,grill-with-docs', '--dry-run'],
    {cwd: f.cwd, encoding: 'utf8'})
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.split(commit).length, 2)
  assert.match(result.stdout, /新增 4/)
  assert.match(result.stdout, /新增 grilling .*\.agents\/skills\/grilling/)
  assert.match(result.stdout, /仅用户触发/)
  assert.doesNotMatch(result.stdout, /\[y\/N\]/)
})

test('explicit GitHub preview resolves a pinned tree with GET only and retains its attachments', t => {
  const f = project(t)
  const script = '#!/usr/bin/env node\n' + [
    'const args = process.argv.slice(2)',
    'if (args.slice(0,5).join(" ") !== "api --hostname github.com --method GET") process.exit(2)',
    'const api = ' + JSON.stringify({
      '/repos/acme/tools/commits/HEAD': {sha: commit},
      ['/repos/acme/tools/git/trees/' + commit + '?recursive=1']: {tree: [
        {type: 'blob', path: 'demo/SKILL.md', sha: '1'.repeat(40)}, {type: 'blob', path: 'demo/LICENSE'}]},
      ['/repos/acme/tools/git/blobs/' + '1'.repeat(40)]: {encoding: 'base64', content: Buffer.from(body).toString('base64')}
    }),
    'console.log(JSON.stringify(api[args[5]]))'
  ].join('\n')
  writeFileSync(join(f.cwd, 'gh'), script, {mode: 0o755})
  const args = ['init', '--skill', 'demo', '--source', 'acme/tools']
  assert.equal(f.run(...args).problems[0].code, 'VERIFY_SOURCE')
  const row = f.run(...args, '--refresh').skills[0]
  assert.equal(row.commit, commit)
  assert.deepEqual(row.files, ['SKILL.md', 'LICENSE'])
})

test('Team extends Daily explicitly, deduplicates workflow and detects conflicting sources', t => {
  const f = project(t)
  const team = f.run('init', '--preset', 'team', '--workflow', '--dry-run')
  const daily = f.run('init', '--preset', 'daily', '--dry-run')
  assert.deepEqual(team.skills.slice(0, 10).map(row => row.name), daily.skills.map(row => row.name))
  const entries = team.skills.slice(10)
  assert.deepEqual(entries.map(row => row.name), ['jsk-spec', 'jsk-swarm', 'jsk-review', 'jsk-pr'])
  assert.ok(entries.every(row => row.userOnly))
  assert.deepEqual(f.run('init', '--workflow', '--dry-run').skills.map(row => row.name), ['jsk-swarm'])
  f.put('vendor/jsk-pr', 'jsk-pr')
  const conflict = f.run('init', '--preset', 'team', '--offline', '--source', './vendor', '--yes')
  assert.ok(conflict.problems.some(p => p.code === 'PRESET_MISMATCH' && p.chain[0] === 'jsk-pr'))
})
