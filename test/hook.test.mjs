import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const hookPath = join(rootDir, 'skills/jsk-workflow-orca/scripts/hook.mjs')

const baseEnv = { ...process.env }
for (const k of Object.keys(baseEnv)) {
  if (/^(CODEX_|ANTIGRAVITY_|PI_|ORCA_|JSK_)/.test(k)) delete baseEnv[k]
}

function runHook(input, { cwd = rootDir, args = [], env = {} } = {}) {
  const res = spawnSync(process.execPath, [hookPath, ...args], {
    cwd,
    env: { ...baseEnv, ...env },
    input: input === undefined ? undefined : typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8'
  })
  assert.equal(res.status, 0, res.stderr)
  return args.length ? res.stdout : JSON.parse(res.stdout)
}

function makeTemp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-hook-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function git(cwd, ...args) {
  const res = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8'
  })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim()
}

test('Codex SessionStart reminds on compact/resume, includes bound task, and ignores startup', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'feat/demo')

  const unbound = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's1', cwd: dir }, { cwd: dir })
  assert.match(unbound.systemMessage, /feat\/demo/)
  assert.doesNotMatch(unbound.systemMessage, /#1238/)
  assert.match(unbound.hookSpecificOutput.additionalContext, /派工后结束回合等唤醒（禁 sleep\/轮询）/)
  assert.match(unbound.hookSpecificOutput.additionalContext, /orca skills get orchestration/)

  const bindOut = runHook(undefined, { cwd: dir, args: ['bind', '#1238', '--root', dir], env: { CODEX_SESSION_ID: 's1' } })
  assert.match(bindOut, /已绑定 #1238/)

  const bound = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's1', cwd: dir }, { cwd: dir })
  assert.match(bound.systemMessage, /#1238/)
  assert.match(bound.hookSpecificOutput.additionalContext, /#1238 执行快照/)
  assert.match(bound.hookSpecificOutput.additionalContext, /派工后结束回合等唤醒（禁 sleep\/轮询）/)
  assert.match(bound.hookSpecificOutput.additionalContext, /orca skills get orchestration/)

  // Different session stays unbound.
  const other = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's2', cwd: dir }, { cwd: dir })
  assert.doesNotMatch(other.systemMessage, /#1238/)

  runHook(undefined, { cwd: dir, args: ['unbind', '--root', dir], env: { CODEX_SESSION_ID: 's1' } })
  const afterUnbind = runHook({ hook_event_name: 'SessionStart', source: 'resume', session_id: 's1', cwd: dir }, { cwd: dir })
  assert.doesNotMatch(afterUnbind.systemMessage, /#1238/)

  assert.deepEqual(runHook({ hook_event_name: 'SessionStart', source: 'startup', cwd: dir }, { cwd: dir }), {})
})

test('agy reminds on SessionStart and tracks monotonic CHECKPOINT step_index across trailing lines', t => {
  const dir = makeTemp(t)
  const transcript = join(dir, 'transcript.jsonl')

  const start = runHook({ hookEventName: 'SessionStart', conversationId: 'agy-1', cwd: dir }, { cwd: dir })
  assert.match(start.injectSteps[0].systemMessage.systemMessage, /停止点/)

  writeFileSync(transcript, [
    JSON.stringify({ type: 'USER', text: 'hi' }),
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    JSON.stringify({ type: 'USER', text: 'continue' })
  ].join('\n') + '\n')
  const fresh = runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-1', cwd: dir, transcriptPath: transcript }, { cwd: dir })
  assert.match(fresh.injectSteps[0].systemMessage.systemMessage, /AGENTS\.md/)

  // Same step_index does not re-fire even with trailing lines.
  writeFileSync(transcript, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    JSON.stringify({ type: 'USER', text: 'a' }),
    JSON.stringify({ type: 'ASSISTANT', text: 'b' }),
    JSON.stringify({ type: 'TOOL', text: 'c' })
  ].join('\n') + '\n')
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-1', cwd: dir, transcriptPath: transcript }, { cwd: dir }), {})

  // New session: CHECKPOINT(step_index: 3) followed by 10 trailing lines still fires.
  writeFileSync(transcript, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    ...Array.from({ length: 10 }, (_, i) => JSON.stringify({ type: 'GENERIC', step_index: i + 4 }))
  ].join('\n') + '\n')
  const trailing = runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-2', cwd: dir, transcriptPath: transcript }, { cwd: dir })
  assert.match(trailing.injectSteps[0].systemMessage.systemMessage, /会话已压缩或续接/)

  // Same step_index on agy-2 does not repeat.
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-2', cwd: dir, transcriptPath: transcript }, { cwd: dir }), {})

  // Advancing to step_index: 7 fires again.
  writeFileSync(transcript, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    JSON.stringify({ type: 'CHECKPOINT', step_index: 7 }),
    ...Array.from({ length: 10 }, (_, i) => JSON.stringify({ type: 'GENERIC', step_index: i + 8 }))
  ].join('\n') + '\n')
  const next = runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-2', cwd: dir, transcriptPath: transcript }, { cwd: dir })
  assert.match(next.injectSteps[0].systemMessage.systemMessage, /会话已压缩或续接/)
})

test('Pi reminds with bound issue and malformed stdin stays silent while recording last-fire.json', t => {
  const dir = makeTemp(t)
  runHook(undefined, { cwd: dir, args: ['bind', '#99', '--root', dir], env: { PI_SESSION_ID: 'pi-1' } })
  const pi = runHook({ client: 'pi', source: 'resume', session_id: 'pi-1', cwd: dir }, { cwd: dir })
  assert.equal(pi.issue, '#99')
  assert.match(pi.systemMessage, /#99/)
  assert.match(pi.additionalContext, /git status/)

  assert.deepEqual(runHook('not-json', { cwd: dir }), {})
  const lf = JSON.parse(readFileSync(join(dir, '.jsk', 'sessions', 'last-fire.json'), 'utf8'))
  assert.equal(lf.injected, false)
  assert.ok(lf.error)
})

test('linked git worktrees share bind/unbind via git-common-dir', t => {
  const mainDir = makeTemp(t)
  const wtDir = join(makeTemp(t), 'wt-feat')
  git(mainDir, 'init', '-b', 'main')
  writeFileSync(join(mainDir, 'README.md'), 'init\n')
  git(mainDir, 'add', 'README.md')
  git(mainDir, 'commit', '-m', 'init')
  git(mainDir, 'worktree', 'add', '-b', 'feat/wt', wtDir)

  const bindOut = runHook(undefined, { cwd: mainDir, args: ['bind', '#456', '--root', mainDir], env: { CODEX_SESSION_ID: 'shared-1' } })
  assert.match(bindOut, /已绑定 #456/)

  const inWt = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 'shared-1', cwd: wtDir }, { cwd: wtDir })
  assert.match(inWt.systemMessage, /#456/)
  assert.match(inWt.systemMessage, /feat\/wt/)

  runHook(undefined, { cwd: wtDir, args: ['unbind', '--root', wtDir], env: { CODEX_SESSION_ID: 'shared-1' } })
  const inMainAfter = runHook({ hook_event_name: 'SessionStart', source: 'resume', session_id: 'shared-1', cwd: mainDir }, { cwd: mainDir })
  assert.doesNotMatch(inMainAfter.systemMessage, /#456/)
})

test('PreCompact and PostCompact fire for both hook_event_name and hookEventName', t => {
  const dir = makeTemp(t)

  const codexPre = runHook({ hook_event_name: 'PreCompact', session_id: 'c1', cwd: dir }, { cwd: dir })
  assert.match(codexPre.systemMessage, /会话即将压缩/)
  assert.equal(codexPre.hookSpecificOutput.hookEventName, 'PreCompact')

  const codexPost = runHook({ hook_event_name: 'PostCompact', session_id: 'c1', cwd: dir }, { cwd: dir })
  assert.match(codexPost.systemMessage, /会话已压缩或续接/)
  assert.equal(codexPost.hookSpecificOutput.hookEventName, 'PostCompact')

  const agyPre = runHook({ hookEventName: 'PreCompact', conversationId: 'a1', cwd: dir }, { cwd: dir })
  assert.match(agyPre.injectSteps[0].systemMessage.systemMessage, /会话即将压缩/)

  const agyPost = runHook({ hookEventName: 'PostCompact', conversationId: 'a1', cwd: dir }, { cwd: dir })
  assert.match(agyPost.injectSteps[0].systemMessage.systemMessage, /会话已压缩或续接/)
})

test('agy soft watermark warns once when threshold exceeded and can be disabled with 0', t => {
  const dir = makeTemp(t)
  const transcript = join(dir, 'big.jsonl')
  writeFileSync(transcript, 'x'.repeat(200) + '\n')

  const first = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-1', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
  )
  assert.match(first.injectSteps[0].systemMessage.systemMessage, /接近压缩水位/)

  const second = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-1', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
  )
  assert.deepEqual(second, {})

  const disabled = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-2', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '0' } }
  )
  assert.deepEqual(disabled, {})
})

test('doctor prints paths, hook check, and passes 3-way dry-run self-test without polluting last-fire.json', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  mkdirSync(join(dir, '.codex'), { recursive: true })
  mkdirSync(join(dir, '.agents'), { recursive: true })
  writeFileSync(join(dir, '.codex', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ matcher: '^(compact|resume)$', hooks: [{ type: 'command', command: 'node .agents/skills/jsk-workflow-orca/scripts/hook.mjs' }] }] } }))
  writeFileSync(join(dir, '.agents', 'hooks.json'), JSON.stringify({ 'jsk-recovery': { PreInvocation: [{ type: 'command', command: 'node ./skills/jsk-workflow-orca/scripts/hook.mjs' }] } }))
  const out = runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir] })
  assert.match(out, /Git root:/)
  assert.match(out, /jsk-sessions/)
  assert.match(out, /Hook 挂载检查:/)
  assert.match(out, /\.codex\/hooks\.json: 已挂载 hook\.mjs/)
  assert.match(out, /\.agents\/hooks\.json: 已挂载 hook\.mjs/)
  assert.match(out, /\/hooks 核准放行/)
  assert.match(out, /尚无触发记录/)
  assert.match(out, /Codex SessionStart\(compact\): PASS/)
  assert.match(out, /Agy PreInvocation\(CHECKPOINT\+5\): PASS/)
  assert.match(out, /Pi resume: PASS/)
  assert.equal(existsSync(join(dir, '.git', 'jsk-sessions', 'last-fire.json')), false)
})
