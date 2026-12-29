import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appendDeferredItem, buildSnapshotBody, parseDeferredItems, parseSnapshotFields, patchSnapshotBody, redact, repoFromUrl, updatePlanRow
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

test('parses repo URLs and redacts secrets', () => {
  assert.equal(repoFromUrl('git@github.com:lyousan/bodapi.git'), 'lyousan/bodapi')
  assert.equal(repoFromUrl('https://github.com/lyousan/agent-kit'), 'lyousan/agent-kit')
  assert.equal(redact('Bearer secret-xyz'), '[敏感字段已隐藏]')
  assert.equal(redact('正常进展说明'), '正常进展说明')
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
  writeFileSync(input, samplePlan)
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
  assert.match(listRes.stdout, /\[W2 #1240 R6 · Should fix\] 清理过期测试夹具（非阻塞）/)

  const badRes = spawnSync(process.execPath, [
    script, 'defer', 'add', '--input', input, '--apply',
    '--source', 'W1', '--summary', 'oops'
  ], { encoding: 'utf8' })
  assert.notEqual(badRes.status, 0)
  assert.match(badRes.stderr, /--input 为纯本地模式/)
})
