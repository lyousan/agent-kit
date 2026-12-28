import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const script = join(rootDir, 'skills/jsk-pr/scripts/diff-summary.mjs')

function git(cwd, ...args) {
  const res = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args], {
    cwd, encoding: 'utf8'
  })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim()
}

function makeRepo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-diff-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, 'init', '-b', 'main')
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'README.md'), 'line1\n')
  writeFileSync(join(dir, 'src/a.js'), 'a\nb\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init')
  return dir
}

test('summarizes file types, directory churn, renames, binary files and --previous incremental overlap', t => {
  const repo = makeRepo(t)

  const empty = spawnSync(process.execPath, [script, '--root', repo, '--base', 'main'], { encoding: 'utf8' })
  assert.equal(empty.status, 0, empty.stderr)
  assert.match(empty.stdout, /工作树干净/)
  assert.match(empty.stdout, /无文件变更/)

  git(repo, 'checkout', '-b', 'feat/scope')
  writeFileSync(join(repo, 'README.md'), 'line1\nline2\n')
  mkdirSync(join(repo, 'docs'), { recursive: true })
  mkdirSync(join(repo, 'test'), { recursive: true })
  writeFileSync(join(repo, 'docs/icon.bin'), Buffer.from([0, 1, 2, 3]))
  writeFileSync(join(repo, 'test/a.test.js'), 'assert(1)\n')
  git(repo, 'mv', 'src/a.js', 'src/b.js')
  writeFileSync(join(repo, 'src/b.js'), 'a\nb\nc\nd\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'round1')
  const round1 = git(repo, 'rev-parse', 'HEAD')

  // Advance main on an overlapping file (README.md) and a non-overlapping file.
  git(repo, 'checkout', 'main')
  writeFileSync(join(repo, 'README.md'), 'line1\nmain-edit\n')
  writeFileSync(join(repo, 'OTHER.md'), 'other\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'main-advance')

  // Add round 2 fix on feature branch.
  git(repo, 'checkout', 'feat/scope')
  writeFileSync(join(repo, 'test/a.test.js'), 'assert(1)\nassert(2)\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'round2')

  const res = spawnSync(process.execPath, [script, '--root', repo, '--base', 'main', '--previous', round1], {
    encoding: 'utf8'
  })
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /共 4 个文件，\+5 \/ -0（含 1 个二进制文件）/)
  assert.match(res.stdout, /\| 源码 \| 1 \| \+2 \/ -0 \|/)
  assert.match(res.stdout, /\| 测试 \| 1 \| \+2 \/ -0 \|/)
  assert.match(res.stdout, /\| 文档 \| 2 \| \+1 \/ -0 \(1 bin\) \|/)
  assert.match(res.stdout, /上审 `[0-9a-f]{12}` → `HEAD` 增量（1）：`test\/a\.test\.js`/)
  assert.match(res.stdout, /基线主线变动（2）与候选交集（1）：`README\.md`/)
})
