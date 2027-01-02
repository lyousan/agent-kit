import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appendDeferredItem, buildSnapshotBody, commentRevision, detectRepo, extractActiveWaveRows, FIELDS, formatSnapshotField,
  parseDeferredItems, parseSnapshotFields, patchSnapshotBody, redact, repoFromUrl,
  resolveDeferredItem, SUMMARY_FIELD_LIMIT, updatePlanRow
} from '../skills/jsk-workflow-orca/scripts/checkpoint.mjs'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const script = join(rootDir, 'skills/jsk-workflow-orca/scripts/checkpoint.mjs')

const samplePlan = `<!-- bodapi-wave-plan -->
## Wave 施工与交付计划

### 验收与交付

| Wave | 目标 |
| --- | --- |
| 1 | 保留原样不可误改 |

### 进度与证据

<!-- bodapi-wave-progress:start -->
| Wave | 状态 | 负责人 / 分支 / SHA | PR / 审查 / CI / 联验 | 合并提交 | 阻塞与下一步 |
| --- | --- | --- | --- | --- | --- |
| 1 | 待开始 | - | - | - | - |
| 2 | 待开始 | - | - | - | 等 Wave 1 |
<!-- bodapi-wave-progress:end -->

人工备注：保留此行
`

test('checkpoint retries a transient PATCH once only after reading the original revision', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'jsk-patch-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const comment = { id: 42, body: samplePlan }
  writeFileSync(join(cwd, 'gh'), `#!/usr/bin/env node
    const fs = require('node:fs')
    const { scenario, GODEBUG } = process.env
    const comment = JSON.parse(fs.readFileSync('comment.json'))
    if (process.argv.includes('GET')) {
      console.log(JSON.stringify([[comment]]))
    } else {
      const retry = fs.existsSync('patches')
      fs.appendFileSync('patches', GODEBUG + '\\n')
      const body = JSON.parse(fs.readFileSync(0)).body
      if (scenario === 'applied' || (scenario === 'retry' && retry)) comment.body = body
      if (scenario === 'conflict') comment.body += '人工编辑'
      fs.writeFileSync('comment.json', JSON.stringify(comment))
      if (!retry || scenario === 'persistent') {
        console.error(scenario === 'forbidden' ? 'HTTP 403' : 'Patch: EOF')
        process.exit(1)
      }
      console.log(JSON.stringify(comment))
    }
  `, { mode: 0o755 })

  for (const [scenario, status, attempts] of [
    ['retry', 0, 2], ['applied', 0, 1], ['conflict', 1, 1], ['persistent', 1, 2], ['forbidden', 1, 1]
  ]) {
    writeFileSync(join(cwd, 'comment.json'), JSON.stringify(comment))
    const patches = join(cwd, 'patches')
    rmSync(patches, { force: true })
    const result = spawnSync(process.execPath, [
      script, 'row', '--repo', 'org/bodapi', '--issue', '1', '--wave', '1',
      '--status', '施工中', '--revision', commentRevision(comment), '--apply'
    ], { cwd, encoding: 'utf8', env: { ...process.env, PATH: cwd + ':' + process.env.PATH, GODEBUG: '', scenario } })
    assert.equal(result.status, status, scenario + result.stderr)
    assert.equal(readFileSync(patches, 'utf8'), attempts === 1 ? '\n' : '\nhttp2client=0\n', scenario)
    if (status === 1) assert.match(result.stderr, /回读不一致/)
  }
})

test('checkpoint replays one disjoint edit during this invocation and refuses unsafe revisions', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'jsk-race-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const state = join(cwd, 'state.json')
  writeFileSync(join(cwd, 'gh'), `#!/usr/bin/env node
    const fs = require('node:fs')
    const s = JSON.parse(fs.readFileSync('state.json'))
    if (process.argv.includes('GET')) {
      s.comment = s.reads.shift() ?? s.comment
      console.log(JSON.stringify([[s.comment]]))
    } else {
      s.comment.body = JSON.parse(fs.readFileSync(0)).body
      s.writes++
      console.log(JSON.stringify(s.comment))
    }
    fs.writeFileSync('state.json', JSON.stringify(s))
  `, { mode: 0o755 })

  const draft = FIELDS.map(f => '- ' + f + '：原值').join('\n')
  const snapshot = buildSnapshotBody('1', draft)
  const patch = ['patch', '1', 'REV', '下一步=交验', '候选=abc', '--apply']
  const row = ['row', '--issue', '1', '--wave', '1', '--status', '施工中', '--revision', 'REV', '--apply', '--output', 'plan.md']
  const resolve = ['defer', 'resolve', '1', '--match', '1', '--disposition', '完成', '--revision', 'REV', '--apply']
  const add = ['defer', 'add', '1', '--source', 'W3', '--summary', '丙', '--revision', 'REV', '--apply']
  const list = '<!-- jsk-deferred -->\n<!-- jsk-deferred:start -->\n- [ ] [W1] 甲\n- [ ] [W2] 乙\n<!-- jsk-deferred:end -->'
  const run = (args, body, revisions, expected) => {
    const rev = commentRevision({ id: 42, body })
    const reads = revisions.map(v => typeof v === 'string' ? { id: 42, body: v } : v)
    writeFileSync(state, JSON.stringify({ reads, writes: 0 }))
    const result = spawnSync(process.execPath, [script, ...args.map(v => v === 'REV' ? rev : v), '--repo', 'org/bodapi'], {
      cwd, input: draft, encoding: 'utf8', env: { ...process.env, PATH: cwd + ':' + process.env.PATH }
    })
    const actual = JSON.parse(readFileSync(state, 'utf8'))
    assert.equal(result.status, expected ? 0 : 1, args.join(' ') + result.stderr)
    assert.equal(actual.writes, expected ? 1 : 0)
    assert.equal(actual.reads.length, 0)
    if (expected) assert.equal(actual.comment.body, expected)
  }

  const changed = snapshot.replace('范围：原值', '范围：人工')
  run(patch, snapshot, [snapshot, changed], changed.replace('下一步：原值', '下一步：交验').replace('候选：原值', '候选：abc'))
  run(patch, snapshot, [changed]) // Already stale on entry.
  run(patch, snapshot, [snapshot, changed, changed + '\n再次变化'])
  run(patch, snapshot, [snapshot, changed.replace('候选：原值', '候选：冲突')])
  run(patch, snapshot, [snapshot, changed + '\n- 候选：重复'])
  run(patch, snapshot, [snapshot, { id: 43, body: changed }])
  run(['save', '1', 'REV', '-'], snapshot, [snapshot, changed])
  run(['save', '1', 'REV', '-'], changed, [snapshot]) // Even if the draft matches the live comment.
  const otherWave = samplePlan.replace('### 进度', '备注\n### 进度').replace('| 2 | 待开始', '| 2 | 施工中')
  const merged = otherWave.replace('| 1 | 待开始', '| 1 | 施工中')
  run(row, samplePlan, [samplePlan, otherWave], merged)
  assert.equal(readFileSync(join(cwd, 'plan.md'), 'utf8'), merged)
  run(row, samplePlan, [samplePlan, samplePlan.replace('| 1 | 待开始 | -', '| 1 | 待开始 | Alice')])
  run(row, samplePlan, [samplePlan, samplePlan.replace('| 2 |', '| 1 |')])
  run(row, samplePlan, [samplePlan, samplePlan.replace(/(\| 1 \| 待开始.*)\n(\| 2 \| 待开始.*)/, '$2\n$1')])
  const more = list.replace('乙', '乙\n- [ ] [W4] 丁')
  run(resolve, list, [list, more], more.replace('[ ] [W1] 甲', '[x] [W1] 甲 → 处置：完成'))
  run(resolve, list, [list, list.replace(/(.*甲)\n(.*乙)/, '$2\n$1')])
  run(resolve, list, [list, list.replace('乙', '乙\n- [ ] [W1] 甲')])
  run(resolve, list, [list, list.replace('甲', '甲 ')])
  run(add, list, [list, more], appendDeferredItem(more, { source: 'W3', summary: '丙' }).body)
})

test('parses repo URLs and redacts secrets', () => {
  assert.equal(repoFromUrl('git@github.com:lyousan/bodapi.git'), 'lyousan/bodapi')
  assert.equal(repoFromUrl('https://github.com/lyousan/agent-kit'), 'lyousan/agent-kit')
  assert.equal(redact('Bearer secret-xyz'), '[敏感字段已隐藏]')
  assert.equal(redact('正常进展说明'), '正常进展说明')
})

test('detectRepo prefers explicit and origin, then falls back to GitHub remotes', t => {
  const makeRepo = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-remote-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const init = spawnSync('git', ['init', '-b', 'main'], { cwd: dir, encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    return dir
  }
  const addRemote = (cwd, name, url) => {
    const res = spawnSync('git', ['remote', 'add', name, url], { cwd, encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
  }

  // 1. Explicit --repo always wins; invalid repo throws.
  const emptyRepo = makeRepo()
  assert.equal(detectRepo(emptyRepo, 'org/explicit-repo'), 'org/explicit-repo')
  assert.throws(() => detectRepo(emptyRepo, 'not-a-repo'), /无效仓库名/)

  // 2. No GitHub remotes (none or non-GitHub only) throws clear error.
  assert.throws(() => detectRepo(emptyRepo), /--repo owner\/repo/)
  addRemote(emptyRepo, 'origin', 'git@gitlab.com:org/private.git')
  assert.throws(() => detectRepo(emptyRepo), /--repo owner\/repo/)

  // 3. origin pointing to GitHub wins over other GitHub remotes.
  const withOrigin = makeRepo()
  addRemote(withOrigin, 'aaa', 'https://github.com/org/other.git')
  addRemote(withOrigin, 'origin', 'git@github.com:org/primary.git')
  assert.equal(detectRepo(withOrigin), 'org/primary')

  // 4. No origin, unique non-origin GitHub remote.
  const nonOriginOnly = makeRepo()
  addRemote(nonOriginOnly, 'upstream', 'https://github.com/org/only-gh.git')
  assert.equal(detectRepo(nonOriginOnly), 'org/only-gh')

  // 5. Multiple remotes: non-GitHub origin + unique GitHub remote.
  const mixedWithNonGhOrigin = makeRepo()
  addRemote(mixedWithNonGhOrigin, 'origin', 'https://gitlab.com/org/mirror.git')
  addRemote(mixedWithNonGhOrigin, 'mirror', 'git@github.com:org/gh-mirror.git')
  assert.equal(detectRepo(mixedWithNonGhOrigin), 'org/gh-mirror')

  // 6. Multiple remotes without origin: picks first GitHub remote.
  const multiGh = makeRepo()
  addRemote(multiGh, 'codeberg', 'https://codeberg.org/org/cb.git')
  addRemote(multiGh, 'alpha', 'git@github.com:org/first-gh.git')
  addRemote(multiGh, 'zeta', 'https://github.com/org/second-gh.git')
  assert.equal(detectRepo(multiGh), 'org/first-gh')
})

test('builds, parses and patches 9-field execution snapshot safely', () => {
  const draft = [
    '- 范围：#1238 Wave 1，止于 PR',
    '- 约束：仅改 API',
    '- 派工：W1 feat/w1',
    '- 候选：abc1234',
    '- 验收：单测全绿',
    '- 审查：待独审',
    '- 阻塞：无',
    '- 裁决：无',
    '- 下一步：交独审'
  ].join('\n')

  const body = buildSnapshotBody('1238', draft, '<!-- bodapi-implement -->')
  const fields = parseSnapshotFields(body)
  assert.equal(fields['范围'], '#1238 Wave 1，止于 PR')
  assert.equal(fields['下一步'], '交独审')

  const patched = patchSnapshotBody(body, ['审查=APPROVE', '下一步=创建 PR'])
  assert.equal(parseSnapshotFields(patched.body)['审查'], 'APPROVE')
  assert.equal(parseSnapshotFields(patched.body)['下一步'], '创建 PR')

  assert.throws(() => buildSnapshotBody('1238', '- 范围：少字段'), /全部 9 个字段/)
  assert.throws(() => patchSnapshotBody(body, ['下一步=ghp_123456']), /敏感内容/)
  assert.throws(() => patchSnapshotBody(body, ['未知=1']), /格式错误或字段不存在/)
})

test('updates only the target Wave row while protecting acceptance table and manual notes', t => {
  const res = updatePlanRow(samplePlan, '1', {
    '状态': '施工中',
    '负责人 / 分支 / SHA': 'W1 / feat/w1 / abc1234',
    '阻塞与下一步': '推进联验'
  }, 'bodapi')

  assert.equal(res.changed, true)
  assert.match(res.body, /\| 1 \| 保留原样不可误改 \|/)
  assert.match(res.body, /\| 1 \| 施工中 \| W1 \/ feat\/w1 \/ abc1234 \| - \| - \| 推进联验 \|/)
  assert.match(res.body, /\| 2 \| 待开始 \| - \| - \| - \| 等 Wave 1 \|/)
  assert.match(res.body, /人工备注：保留此行/)

  // Rejects unescaped pipes, unknown waves, and legacy heading without markers still works.
  assert.throws(() => updatePlanRow(samplePlan, '1', { '状态': 'a | b' }, 'bodapi'), /未转义竖线/)
  assert.throws(() => updatePlanRow(samplePlan, '9', { '状态': '完成' }, 'bodapi'), /唯一 Wave 9/)

  const unmarked = samplePlan
    .replace('<!-- bodapi-wave-progress:start -->\n', '')
    .replace('<!-- bodapi-wave-progress:end -->\n', '')
  const fallback = updatePlanRow(unmarked, '2', { '状态': '进行中' })
  assert.match(fallback.body, /\| 2 \| 进行中 \|/)

  // Local CLI --input / --output roundtrip.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-ckpt-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = join(dir, 'plan.md')
  const output = join(dir, 'out.md')
  writeFileSync(input, demoPlan)
  const cli = spawnSync(process.execPath, [
    script, 'row', '--input', input, '--output', output, '--wave', '1', '--status', '已核销', '--merge', 'deadbee'
  ], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /\[preview\] Wave 1/)
  assert.match(readFileSync(output, 'utf8'), /\| 1 \| 已核销 \| - \| - \| deadbee \| - \|/)
})

test('manages deferred non-blocking items idempotently with validation and CLI roundtrip', t => {
  // 1. Initial creation with null body
  const first = appendDeferredItem(null, {
    issue: '1245',
    source: 'W1 #1246 R6',
    summary: '统一清理未使用的重定向辅助函数'
  })
  assert.equal(first.changed, true)
  assert.match(first.body, /^<!-- jsk-deferred -->\n## 非阻塞项与过程优化暂存 · #1245/)
  assert.match(first.body, /<!-- jsk-deferred:start -->\n- \[ \] \[W1 #1246 R6 · Should fix\] 统一清理未使用的重定向辅助函数\n<!-- jsk-deferred:end -->/)
  const parsedFirst = parseDeferredItems(first.body)
  assert.equal(parsedFirst.length, 1)
  assert.equal(parsedFirst[0].checked, false)
  assert.equal(parsedFirst[0].tag, 'W1 #1246 R6 · Should fix')
  assert.equal(parsedFirst[0].text, '统一清理未使用的重定向辅助函数')

  // 2. Append multiple kinds while preserving history and manual notes outside anchors
  const withNote = `${first.body}\n\n人工备注：保留此行\n`
  const second = appendDeferredItem(withNote, {
    source: 'W2 #1247',
    kind: 'Optional',
    summary: '补充缓存命中率日志',
    note: '低频路径，非阻塞'
  })
  const third = appendDeferredItem(second.body, {
    source: 'W2 #1240 R9',
    kind: '优化',
    summary: '评估简化预检状态机'
  })
  const fourth = appendDeferredItem(third.body, {
    source: 'W1 #1239',
    kind: '决策',
    summary: '保持旧 Echo 路由兼容至下波核销'
  })
  assert.equal(fourth.changed, true)
  assert.match(fourth.body, /人工备注：保留此行\n$/)
  assert.equal(parseDeferredItems(fourth.body).length, 4)
  assert.equal(parseDeferredItems(fourth.body)[1].text, '补充缓存命中率日志（低频路径，非阻塞）')

  // 3. Idempotent dedup for same source/kind/summary (with or without note)
  const dup = appendDeferredItem(fourth.body, {
    source: 'W2 #1247',
    kind: 'Optional',
    summary: '补充缓存命中率日志',
    note: '重复提交不追加'
  })
  assert.equal(dup.changed, false)
  assert.equal(dup.body, fourth.body)

  // 4. Rejects secrets, newlines, bracket/dot in tag fields, missing fields, corrupt anchors
  assert.throws(() => appendDeferredItem(null, { source: 'W1', summary: 'token ghp_secret123456' }), /敏感凭据/)
  assert.throws(() => appendDeferredItem(null, { source: 'W1', summary: 'Bearer abc.def' }), /敏感凭据/)
  assert.throws(() => appendDeferredItem(null, { source: 'W1', summary: 'line1\nline2' }), /换行/)
  assert.throws(() => appendDeferredItem(null, { source: 'W1]x', summary: 'ok' }), /\] 或 ·/)
  assert.throws(() => appendDeferredItem(null, { source: 'W1', kind: 'a·b', summary: 'ok' }), /\] 或 ·/)
  assert.throws(() => appendDeferredItem(null, { source: '', summary: 'ok' }), /必填字段/)
  assert.throws(() => appendDeferredItem(null, { source: 'W1', summary: '  ' }), /必填字段/)
  assert.throws(
    () => appendDeferredItem('<!-- jsk-deferred:end -->\n<!-- jsk-deferred:start -->', { source: 'W1', summary: 'ok' }),
    /锚点/
  )
  assert.throws(
    () => appendDeferredItem('<!-- jsk-deferred:start -->\n<!-- jsk-deferred:start -->\n<!-- jsk-deferred:end -->', { source: 'W1', summary: 'ok' }),
    /锚点/
  )

  // 5. Append to local spec/wave-plan markdown without existing anchors (and dedup on second call)
  const plainSpec = '# Spec\n\n## Acceptance\n- [x] P01\n'
  const appended = appendDeferredItem(plainSpec, {
    source: 'W1 R2',
    kind: 'Should fix',
    summary: '抽离公共校验器'
  })
  assert.match(appended.body, /## Acceptance\n- \[x\] P01\n\n### 非阻塞项与过程优化暂存\n\n<!-- jsk-deferred:start -->\n- \[ \] \[W1 R2 · Should fix\] 抽离公共校验器\n<!-- jsk-deferred:end -->\n$/)
  const appendedDup = appendDeferredItem(appended.body, {
    source: 'W1 R2',
    kind: 'Should fix',
    summary: '抽离公共校验器'
  })
  assert.equal(appendedDup.changed, false)

  // 6. Local CLI defer add/list roundtrip & reject --input + --apply
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-defer-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = join(dir, 'spec.md')
  const output = join(dir, 'out.md')
  writeFileSync(input, plainSpec)

  const addRes = spawnSync(process.execPath, [
    script, 'defer', 'add', '--input', input, '--output', output,
    '--source', 'W2 #1240 R6', '--kind', 'Should fix', '--summary', '清理过期测试夹具', '--note', '非阻塞'
  ], { encoding: 'utf8' })
  assert.equal(addRes.status, 0, addRes.stderr)
  assert.match(addRes.stdout, /\[preview\] defer \(changed=true\)/)

  const listRes = spawnSync(process.execPath, [
    script, 'defer', 'list', '--input', output
  ], { encoding: 'utf8' })
  assert.equal(listRes.status, 0, listRes.stderr)
  assert.match(listRes.stdout, /共 1 项/)
  assert.match(listRes.stdout, /1\. - \[ \] \[W2 #1240 R6 · Should fix\] 清理过期测试夹具（非阻塞）/)

  const badRes = spawnSync(process.execPath, [
    script, 'defer', 'add', '--input', input, '--apply',
    '--source', 'W1', '--summary', 'oops'
  ], { encoding: 'utf8' })
  assert.notEqual(badRes.status, 0)
  assert.match(badRes.stderr, /--input 为纯本地模式/)

  // 7. Local CLI defer resolve roundtrip & reject --input + --apply
  const resolveOut = join(dir, 'resolved.md')
  const resolveRes = spawnSync(process.execPath, [
    script, 'defer', 'resolve', '--input', output, '--output', resolveOut,
    '--match', '1', '--disposition', '已随 PR #1250 清理'
  ], { encoding: 'utf8' })
  assert.equal(resolveRes.status, 0, resolveRes.stderr)
  assert.match(resolveRes.stdout, /\[preview\] defer resolve #1 \(changed=true\)/)
  assert.match(readFileSync(resolveOut, 'utf8'), /- \[x\] \[W2 #1240 R6 · Should fix\] 清理过期测试夹具（非阻塞） → 处置：已随 PR #1250 清理/)

  const badResolve = spawnSync(process.execPath, [
    script, 'defer', 'resolve', '--input', output, '--apply',
    '--match', '1', '--disposition', 'done'
  ], { encoding: 'utf8' })
  assert.notEqual(badResolve.status, 0)
  assert.match(badResolve.stderr, /--input 为纯本地模式/)
})

test('formats snapshot fields with 600-char default limit and --full', () => {
  assert.equal(SUMMARY_FIELD_LIMIT, 600)
  const exact = 'a'.repeat(600)
  assert.equal(formatSnapshotField('候选', exact), `候选：${exact}`)
  const over = 'b'.repeat(605)
  assert.equal(formatSnapshotField('候选', over), `候选：${'b'.repeat(600)}…（详见原评论，或加 --full）`)
  assert.equal(formatSnapshotField('候选', over, { full: true }), `候选：${over}`)
  assert.equal(formatSnapshotField('阻塞', undefined), '阻塞：待核')
})

test('extractActiveWaveRows filters active rows, summarizes all-terminal, and handles missing tables', () => {
  const mixedPlan = samplePlan
    .replace('| 1 | 待开始 | - | - | - | - |', '| 1 | 已合并 | W1 | #10 | aaa | - |')
    .replace('| 2 | 待开始 | - | - | - | 等 Wave 1 |', '| 2 | 待合并 | W2 | #11 | - | 等 CI |\n| 3 | 未完成 | W3 | - | - | 等 W2 |\n| 4 | 跳过 | - | - | - | 取消 |')
  const mixed = extractActiveWaveRows(mixedPlan, 'bodapi')
  assert.equal(mixed.found, true)
  assert.equal(mixed.total, 4)
  assert.deepEqual(mixed.active.map(r => r.wave), ['2', '3'])
  assert.match(mixed.text, /Wave 进度（活跃 2 \/ 共 4 波）/)
  assert.match(mixed.text, /\| 2 \| 待合并 \|/)
  assert.match(mixed.text, /\| 3 \| 未完成 \|/)
  assert.doesNotMatch(mixed.text, /\| 1 \| 已合并 \|/)
  assert.doesNotMatch(mixed.text, /\| 4 \| 跳过 \|/)

  const donePlan = samplePlan
    .replace('| 1 | 待开始 | - | - | - | - |', '| 1 | 已核销 | W1 | #10 | aaa | - |')
    .replace('| 2 | 待开始 | - | - | - | 等 Wave 1 |', '| 2 | 已关闭 | W2 | #11 | bbb | - |')
  const done = extractActiveWaveRows(donePlan, 'bodapi')
  assert.equal(done.found, true)
  assert.equal(done.total, 2)
  assert.equal(done.active.length, 0)
  assert.equal(done.text, 'Wave 进度：全部已收口（共 2 波）')

  const empty = extractActiveWaveRows('普通评论无计划表', 'bodapi')
  assert.deepEqual(empty, { found: false, total: 0, active: [], text: '' })
})

test('resolveDeferredItem handles index, unique substring, errors, redaction and preserves notes', () => {
  const first = appendDeferredItem(null, { issue: '10', source: 'W1 R1', summary: '清理冗余路由' })
  const second = appendDeferredItem(first.body + '\n\n人工备注：保留此行\n', {
    source: 'W2 R2',
    kind: 'Optional',
    summary: '补充慢查询指标'
  })
  const third = appendDeferredItem(second.body, {
    source: 'W3 R1',
    kind: '优化',
    summary: '清理过期开关'
  })

  // 1-based index
  const byIdx = resolveDeferredItem(third.body, { match: '2', disposition: '沉淀到 docs/metrics.md' })
  assert.equal(byIdx.index, 2)
  assert.equal(byIdx.changed, true)
  assert.match(byIdx.body, /- \[x\] \[W2 R2 · Optional\] 补充慢查询指标 → 处置：沉淀到 docs\/metrics\.md/)
  assert.match(byIdx.body, /人工备注：保留此行\n$/)

  // Unique substring
  const bySub = resolveDeferredItem(byIdx.body, { match: '冗余路由', disposition: '丢弃（无收益）' })
  assert.equal(bySub.index, 1)
  assert.match(bySub.body, /- \[x\] \[W1 R1 · Should fix\] 清理冗余路由 → 处置：丢弃（无收益）/)

  // Missing, ambiguous, already checked, secret, newline
  assert.throws(() => resolveDeferredItem(bySub.body, { match: '99', disposition: 'x' }), /未找到序号/)
  assert.throws(() => resolveDeferredItem(bySub.body, { match: '不存在', disposition: 'x' }), /未找到/)
  assert.throws(() => resolveDeferredItem(bySub.body, { match: '清理', disposition: 'x' }), /歧义/)
  assert.throws(() => resolveDeferredItem(bySub.body, { match: '2', disposition: '再次处置' }), /已处置/)
  assert.throws(() => resolveDeferredItem(bySub.body, { match: '3', disposition: 'Bearer abc' }), /敏感凭据/)
  assert.throws(() => resolveDeferredItem(bySub.body, { match: '3', disposition: 'a\nb' }), /换行/)
})

const demoPlan = `<!-- jsk-wave-plan -->
## Wave 施工与交付计划

### 进度与证据

<!-- jsk-wave-progress:start -->
| Wave | 状态 | 负责人 / 分支 / SHA | PR / 审查 / CI / 联验 | 合并提交 | 阻塞与下一步 |
| --- | --- | --- | --- | --- | --- |
| 1 | 待开始 | - | - | - | - |
| 2 | 待开始 | - | - | - | 等 Wave 1 |
<!-- jsk-wave-progress:end -->
`

test('checkpoint emits no events.jsonl in local --input preview mode', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-cp-ev-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = join(dir, 'plan.md')
  writeFileSync(input, demoPlan)
  const res = spawnSync(process.execPath, [script, 'row', '--input', input, '--wave', '1', '--status', '施工中'], { cwd: dir, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.throws(() => readFileSync(join(dir, '.jsk', 'sessions', 'events.jsonl'), 'utf8'))
})

test('R7: checkpoint records sessionKey (sha256) on apply/conflict and respects JSK_HOOK_NO_RECORD=1', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-cp-skey-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(spawnSync('git', ['init'], { cwd: dir }).status, 0)
  const comment = { id: 1, body: demoPlan, html_url: 'https://github.com/org/demo-app/issues/100#issuecomment-1' }
  writeFileSync(join(dir, 'comment.json'), JSON.stringify(comment))
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
    const fs = require('node:fs')
    const comment = JSON.parse(fs.readFileSync('comment.json', 'utf8'))
    if (process.argv.includes('GET')) {
      console.log(JSON.stringify([[comment]]))
    } else {
      comment.body = JSON.parse(fs.readFileSync(0, 'utf8')).body
      fs.writeFileSync('comment.json', JSON.stringify(comment))
      console.log(JSON.stringify(comment))
    }
  `, { mode: 0o755 })

  const eventsFile = join(dir, '.git', 'jsk-sessions', 'events.jsonl')
  const baseEnv = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    CODEX_SESSION_ID: 'coord-checkpoint-sess-1',
    JSK_HOOK_NO_RECORD: ''
  }
  delete baseEnv.ORCA_ACP_DIRECT_MCP_AGENT

  // 1. Successful apply records sessionKey (64-hex sha256)
  const ok = spawnSync(process.execPath, [
    script, 'row', '--repo', 'org/demo-app', '--issue', '100', '--wave', '1',
    '--status', '施工中', '--revision', commentRevision(comment), '--apply'
  ], { cwd: dir, encoding: 'utf8', env: baseEnv })
  assert.equal(ok.status, 0, ok.stderr)

  // 2. Stale revision conflict also records sessionKey
  const conflict = spawnSync(process.execPath, [
    script, 'row', '--repo', 'org/demo-app', '--issue', '100', '--wave', '1',
    '--status', '已合并', '--revision', '1-stale', '--apply'
  ], { cwd: dir, encoding: 'utf8', env: baseEnv })
  assert.equal(conflict.status, 1)

  const lines = readFileSync(eventsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const cpLines = lines.filter(l => l.kind === 'checkpoint')
  const bindLines = lines.filter(l => l.kind === 'bind')
  assert.equal(cpLines.length, 2)
  assert.equal(bindLines.length, 1)
  assert.equal(cpLines[0].kind, 'checkpoint')
  assert.equal(cpLines[0].action, 'row')
  assert.equal(cpLines[0].ok, true)
  assert.match(cpLines[0].sessionKey, /^[a-f0-9]{64}$/)
  assert.equal(cpLines[1].action, 'conflict')
  assert.equal(cpLines[1].ok, false)
  assert.equal(cpLines[1].sessionKey, cpLines[0].sessionKey)
  assert.equal(bindLines[0].bound, '#100')
  assert.equal(bindLines[0].sessionKey, cpLines[0].sessionKey)
  assert.ok('skillHash' in bindLines[0] && 'skillsLockPath' in bindLines[0] && 'skillVersionSource' in bindLines[0])

  // 3. JSK_HOOK_NO_RECORD=1 suppresses event writes
  const noRec = spawnSync(process.execPath, [
    script, 'row', '--repo', 'org/demo-app', '--issue', '100', '--wave', '1',
    '--status', '已合并', '--revision', '1-stale', '--apply'
  ], { cwd: dir, encoding: 'utf8', env: { ...baseEnv, JSK_HOOK_NO_RECORD: '1' } })
  assert.equal(noRec.status, 1)
  const afterLines = readFileSync(eventsFile, 'utf8').trim().split('\n')
  assert.equal(afterLines.length, lines.length)
})
