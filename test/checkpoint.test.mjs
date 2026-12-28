import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildSnapshotBody, parseSnapshotFields, patchSnapshotBody, redact, repoFromUrl, updatePlanRow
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
