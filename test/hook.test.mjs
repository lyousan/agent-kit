import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const hookPath = join(rootDir, 'skills/jsk-workflow-orca/scripts/hook.mjs')

const baseEnv = { ...process.env }
for (const k of Object.keys(baseEnv)) {
  if (/^(CODEX_|ANTIGRAVITY_|PI_|ORCA_|JSK_)/.test(k)) delete baseEnv[k]
}
baseEnv.CODEX_HOME = join(tmpdir(), 'jsk-hook-nonexistent-codex-home')

function skillV2Hash(entries) {
  const hash = createHash('sha256')
  const sorted = Object.entries(entries).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  for (const [rel, content] of sorted) {
    let data = Buffer.from(content, 'utf8')
    if (!data.includes(0) && data.includes('\r\n')) {
      data = Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
    }
    hash.update(`${rel}\0${data.length}\0`).update(data)
  }
  return hash.digest('hex')
}

function runHook(input, { cwd = rootDir, args = [], env = {}, entry = hookPath } = {}) {
  const res = spawnSync(process.execPath, [entry, ...args], {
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
  assert.doesNotMatch(unbound.hookSpecificOutput.additionalContext, /派工|orchestration|checkpoint\.mjs/)

  const bindOut = runHook(undefined, { cwd: dir, args: ['bind', '#1238', '--root', dir], env: { CODEX_SESSION_ID: 's1' } })
  assert.match(bindOut, /已绑定 #1238/)

  const bound = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's1', cwd: dir }, { cwd: dir })
  assert.match(bound.systemMessage, /#1238/)
  assert.match(bound.hookSpecificOutput.additionalContext, /#1238 执行快照/)
  assert.match(bound.hookSpecificOutput.additionalContext, /派工后结束回合等唤醒（禁轮询，可单次查收）/)
  assert.match(bound.hookSpecificOutput.additionalContext, /orca skills get orchestration/)

  // Different session stays unbound.
  const other = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's2', cwd: dir }, { cwd: dir })
  assert.doesNotMatch(other.systemMessage, /#1238/)

  runHook(undefined, { cwd: dir, args: ['unbind', '--root', dir], env: { CODEX_SESSION_ID: 's1' } })
  const afterUnbind = runHook({ hook_event_name: 'SessionStart', source: 'resume', session_id: 's1', cwd: dir }, { cwd: dir })
  assert.doesNotMatch(afterUnbind.systemMessage, /#1238/)

  assert.deepEqual(runHook({ hook_event_name: 'SessionStart', source: 'startup', cwd: dir }, { cwd: dir }), {})
})

test('agy skips fresh SessionStart, restores on CHECKPOINT SessionStart without double-firing, and tracks cursor', t => {
  const dir = makeTemp(t)
  const transcript = join(dir, 'transcript.jsonl')

  // Fresh SessionStart without CHECKPOINT stays silent.
  assert.deepEqual(runHook({ hookEventName: 'SessionStart', conversationId: 'agy-1', cwd: dir }, { cwd: dir }), {})

  writeFileSync(transcript, [
    JSON.stringify({ type: 'USER', text: 'hi' }),
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    JSON.stringify({ type: 'USER', text: 'continue' })
  ].join('\n') + '\n')
  const resumed = runHook({ hookEventName: 'SessionStart', conversationId: 'agy-1', cwd: dir, transcriptPath: transcript }, { cwd: dir })
  assert.match(resumed.injectSteps[0].systemMessage.systemMessage, /AGENTS\.md/)
  assert.doesNotMatch(resumed.injectSteps[0].systemMessage.systemMessage, /派工|orchestration/)

  // Same step_index does not double-fire on subsequent PreInvocation.
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-1', cwd: dir, transcriptPath: transcript }, { cwd: dir }), {})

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

test('Pi reminds with bound issue and malformed stdin writes per-client last-fire files without clobbering', t => {
  const dir = makeTemp(t)
  runHook(undefined, { cwd: dir, args: ['bind', '#99', '--root', dir], env: { PI_SESSION_ID: 'pi-1' } })
  const pi = runHook({ client: 'pi', source: 'resume', session_id: 'pi-1', cwd: dir }, { cwd: dir })
  assert.equal(pi.issue, '#99')
  assert.match(pi.systemMessage, /#99/)
  assert.match(pi.additionalContext, /git status/)

  assert.deepEqual(runHook('not-json', { cwd: dir }), {})
  const piLf = JSON.parse(readFileSync(join(dir, '.jsk', 'sessions', 'last-fire-pi.json'), 'utf8'))
  const unknownLf = JSON.parse(readFileSync(join(dir, '.jsk', 'sessions', 'last-fire-unknown.json'), 'utf8'))
  assert.equal(piLf.client, 'pi')
  assert.equal(piLf.injected, true)
  assert.equal(unknownLf.client, 'unknown')
  assert.equal(unknownLf.injected, false)
  assert.ok(unknownLf.error)
})

test('Agy MCP refuses bind, unbind and handoff without its conversation ID', t => {
  const cwd = makeTemp(t)
  const env = { ORCA_ACP_DIRECT_MCP_AGENT: 'antigravity', ORCA_AGENT_SESSION_ID: 'orca-id' }
  for (const args of [['bind', '#42', '--role', 'coordinator'], ['unbind'], ['handoff', '--dry-run']]) {
    const result = runHookRaw(undefined, { cwd, args, env })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /ANTIGRAVITY_CONVERSATION_ID.*run_command/)
  }
  assert.equal(existsSync(join(cwd, '.jsk')), false)
  env.ANTIGRAVITY_CONVERSATION_ID = 'agy-id'
  runHook(undefined, { cwd, args: ['bind', '#42', '--role', 'coordinator'], env })
  const event = { hookEventName: 'PreToolUse', cwd, conversationId: 'agy-id',
    toolCall: { name: 'mcp_agy-fast_fast_run_checks', args: { commands: ['node --test'] } } }
  assert.equal(runHook(event, { cwd }).decision, 'deny')
})

test('JSK_HOOK_NO_RECORD preserves hook output without recording fire or compaction metadata', t => {
  const cwd = makeTemp(t)
  git(cwd, 'init')
  const env = { JSK_HOOK_NO_RECORD: '1' }
  const event = { hook_event_name: 'SessionStart', source: 'compact', session_id: 'test', cwd }
  assert.match(runHook(event, { cwd, env }).hookSpecificOutput.additionalContext, /压缩/)
  assert.deepEqual(runHook('{', { cwd, env }), {})
  assert.equal(existsSync(join(cwd, '.git', 'jsk-sessions')), false)
})

function linkedTrees(t) {
  const mainDir = makeTemp(t)
  const wtDir = join(makeTemp(t), 'wt-feat')
  git(mainDir, 'init', '-b', 'main')
  git(mainDir, 'worktree', 'add', '--orphan', '-b', 'feat/wt', wtDir)
  return { mainDir, wtDir }
}

test('linked git worktrees share bind/unbind via git-common-dir', t => {
  const { mainDir, wtDir } = linkedTrees(t)

  const bindOut = runHook(undefined, { cwd: mainDir, args: ['bind', '#456', '--root', mainDir], env: { CODEX_SESSION_ID: 'shared-1' } })
  assert.match(bindOut, /已绑定 #456/)

  const inWt = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 'shared-1', cwd: wtDir }, { cwd: wtDir })
  assert.match(inWt.systemMessage, /#456/)
  assert.match(inWt.systemMessage, /feat\/wt/)

  runHook(undefined, { cwd: wtDir, args: ['unbind', '--root', wtDir], env: { CODEX_SESSION_ID: 'shared-1' } })
  const inMainAfter = runHook({ hook_event_name: 'SessionStart', source: 'resume', session_id: 'shared-1', cwd: mainDir }, { cwd: mainDir })
  assert.doesNotMatch(inMainAfter.systemMessage, /#456/)
})

test('doctor cleans only old pre-handoff pointers, preserving shared recovery state and locks', t => {
  const { mainDir, wtDir } = linkedTrees(t)
  const sessions = join(mainDir, '.git', 'jsk-sessions')
  mkdirSync(sessions)
  const ago = days => new Date(Date.now() - days * 86400000)
  const done = { handedOffTo: 'next', handedOffAt: ago(9).toISOString() }
  const pointer = (id, meta, boundAt = ago(10), updatedAt = ago(9)) => {
    const file = join(sessions, createHash('sha256').update(id).digest('hex'))
    writeFileSync(file, '#456\n')
    utimesSync(file, boundAt, boundAt)
    if (meta) {
      writeFileSync(file + '.meta.json', JSON.stringify(meta))
      utimesSync(file + '.meta.json', updatedAt, updatedAt)
    }
    return file
  }
  const orphan = pointer('old', done)
  writeFileSync(orphan + '.softWarned.lock', '')
  const kept = [
    orphan + '.softWarned.lock', orphan + '.meta.json',
    pointer('summary'), pointer('worker', { role: 'implementer' }),
    pointer('recoverable', { compactionCount: 1 }), pointer('current', done),
    pointer('rebound', done, ago(8)), pointer('active', done, ago(10), ago(1)),
    pointer('resumed', done, ago(10), ago(8)),
    pointer('recent', { ...done, handedOffAt: ago(1).toISOString() }),
    pointer('unknown', { handedOffAt: done.handedOffAt })
  ]
  const opts = { cwd: wtDir, args: ['doctor'], env: { CODEX_SESSION_ID: 'current' } }
  runHook(undefined, { ...opts, env: { ...opts.env, JSK_HOOK_NO_RECORD: '1' } })
  assert.ok(existsSync(orphan))
  assert.match(runHook(undefined, opts), /清理已交接残留指针: 1/)
  assert.ok(!existsSync(orphan))
  for (const file of kept) assert.ok(existsSync(file), file)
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
  assert.doesNotMatch(agyPre.injectSteps[0].systemMessage.systemMessage, /checkpoint\.mjs|Wave|交接/)

  const agyPost = runHook({ hookEventName: 'PostCompact', conversationId: 'a1', cwd: dir }, { cwd: dir })
  assert.match(agyPost.injectSteps[0].systemMessage.systemMessage, /会话已压缩或续接/)
  assert.doesNotMatch(agyPost.injectSteps[0].systemMessage.systemMessage, /派工|orchestration/)
})

test('agy soft watermark warns unbound workers neutrally, warns bound/coordinator sessions for handoff, and falls back to bytes only without tokens', t => {
  const dir = makeTemp(t)
  const transcript = join(dir, 'big.jsonl')
  const forbidden = /checkpoint\.mjs|Wave|hook\.mjs handoff|派工|orchestration/
  writeFileSync(transcript, 'x'.repeat(200) + '\n')

  // Unbound sub-worker gets neutral worker-soft reminder (bytes fallback when token missing), once only.
  const unboundFirst = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-unbound', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
  )
  const unboundMsg = unboundFirst.injectSteps[0].systemMessage.systemMessage
  assert.match(unboundMsg, /上下文已达软水位/)
  assert.doesNotMatch(unboundMsg, forbidden)
  assert.deepEqual(
    runHook(
      { hookEventName: 'PreInvocation', conversationId: 'sw-unbound', cwd: dir, transcriptPath: transcript },
      { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
    ),
    {}
  )

  // Bytes fallback does not fire when tail has token usage below JSK_SOFT_WARN_TOKENS.
  writeFileSync(transcript, 'x'.repeat(300) + '\n' + JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 50_000, cache_read_tokens: 10_000 }) + '\n')
  assert.deepEqual(
    runHook(
      { hookEventName: 'PreInvocation', conversationId: 'sw-tok-low', cwd: dir, transcriptPath: transcript },
      { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
    ),
    {}
  )

  // Bound session gets Coordinator softwarn (bytes fallback when token missing), once only.
  writeFileSync(transcript, 'x'.repeat(200) + '\n')
  runHook(undefined, { cwd: dir, args: ['bind', '#1238', '--root', dir], env: { ANTIGRAVITY_CONVERSATION_ID: 'sw-1' } })
  const first = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-1', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
  )
  assert.match(first.injectSteps[0].systemMessage.systemMessage, /接近压缩水位/)
  assert.match(first.injectSteps[0].systemMessage.systemMessage, /checkpoint\.mjs/)
  assert.match(first.injectSteps[0].systemMessage.systemMessage, /hook\.mjs handoff/)

  const second = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-1', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
  )
  assert.deepEqual(second, {})

  // Unbound JSK_ROLE=coordinator also receives Coordinator softwarn without "null".
  const envCoord = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-env-coord', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_ROLE: 'coordinator', JSK_SOFT_WARN_BYTES: '100' } }
  )
  const envCoordMsg = envCoord.injectSteps[0].systemMessage.systemMessage
  assert.match(envCoordMsg, /接近压缩水位/)
  assert.match(envCoordMsg, /hook\.mjs handoff/)
  assert.doesNotMatch(envCoordMsg, /null/)

  runHook(undefined, { cwd: dir, args: ['bind', '#1238', '--root', dir], env: { ANTIGRAVITY_CONVERSATION_ID: 'sw-2' } })
  const disabled = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-2', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '0' } }
  )
  assert.deepEqual(disabled, {})
})

test('Codex uses the latest tail usage, warns once at 140k with closing exemption, and gates dispatch at 190k or 55%', t => {
  const cwd = makeTemp(t)
  const transcript_path = join(cwd, 'rollout-test.jsonl')
  const event = { hook_event_name: 'PreToolUse', session_id: 'coord', cwd, transcript_path, tool_name: 'Bash' }
  runHook(undefined, { cwd, args: ['bind', '#42', '--role', 'coordinator'], env: { CODEX_THREAD_ID: 'coord' } })
  const fire = (command, env) => runHook({ ...event, tool_input: { command } }, { cwd, env }).hookSpecificOutput
  const dispatch = 'orca orchestration worker-start --task t1'
  const usage = (input_tokens, model_context_window = 900_000) => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens }, model_context_window } }
  })
  writeFileSync(transcript_path, ['x'.repeat(1_500_000), usage(200_000), usage(139_999), '{"partial"'].join('\n'))
  assert.equal(fire(dispatch), undefined)
  writeFileSync(transcript_path, usage(140_000))
  assert.equal(fire('git status', { JSK_SOFT_WARN_TOKENS: '0' }), undefined)
  const warn = fire('git status')
  assert.equal(warn.hookEventName, 'PreToolUse')
  assert.match(warn.additionalContext, /软水位/)
  assert.match(warn.additionalContext, /≤20 请求/)
  assert.notEqual(warn.permissionDecision, 'deny')
  assert.equal(fire(dispatch), undefined)
  assert.equal(fire(dispatch, { JSK_HARD_HANDOFF_TOKENS: '140000' }).permissionDecision, 'deny')
  writeFileSync(transcript_path, usage(189_999))
  assert.equal(fire(dispatch), undefined)
  writeFileSync(transcript_path, usage(190_000))
  const denied = fire(dispatch)
  assert.equal(denied.permissionDecision, 'deny')
  assert.ok(denied.permissionDecisionReason.includes(hookPath))
  assert.equal(fire('git status'), undefined)
  writeFileSync(transcript_path, usage(109_999, 200_000))
  assert.equal(fire(dispatch), undefined)
  writeFileSync(transcript_path, usage(110_000, 200_000))
  assert.equal(fire(dispatch).permissionDecision, 'deny')
})

test('Agy counts cache reads and only missing tail usage falls back to client byte limits', t => {
  const cwd = makeTemp(t)
  const transcript = join(cwd, 'transcript_full.jsonl')
  const command = 'orca orchestration worker-start'
  const agy = { hookEventName: 'PreToolUse', cwd, transcriptPath: transcript, toolCall: { name: 'run_command', args: { CommandLine: command } } }
  const codex = { hook_event_name: 'PreToolUse', cwd, transcript_path: transcript, tool_name: 'Bash', tool_input: { command } }
  const fire = event => runHook(event, { cwd, env: { JSK_ROLE: 'coordinator' } })
  const usage = cache_read_tokens => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 50_000, cache_read_tokens })
  writeFileSync(transcript, 'x'.repeat(500_000) + '\n' + usage(189_999))
  assert.deepEqual(fire(agy), {})
  writeFileSync(transcript, usage(190_000))
  assert.equal(fire(agy).decision, 'deny')
  writeFileSync(transcript, (usage(0) + '\n').padEnd(499_999))
  assert.deepEqual(fire(agy), {})
  writeFileSync(transcript, (usage(0) + '\n').padEnd(500_000))
  assert.equal(fire(agy).decision, 'deny')
  writeFileSync(transcript, 'x'.repeat(1_499_999))
  assert.deepEqual(fire(codex), {})
  writeFileSync(transcript, 'x'.repeat(1_500_000))
  assert.equal(fire(codex).hookSpecificOutput.permissionDecision, 'deny')
})

test('Agy parses PLANNER_RESPONSE across >32KB trailing tool output within 256KB tail window', t => {
  const cwd = makeTemp(t)
  const transcript = join(cwd, 'large-tail.jsonl')
  const trailing = JSON.stringify({ type: 'TOOL_RESULT', output: 'y'.repeat(100_000) })

  writeFileSync(transcript, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 160_000, cache_read_tokens: 100_000 }),
    trailing
  ].join('\n') + '\n')
  const soft = runHook({ hookEventName: 'PreInvocation', conversationId: 'tail-soft', cwd, transcriptPath: transcript }, { cwd })
  assert.match(soft.injectSteps[0].systemMessage.systemMessage, /上下文已达软水位（tokens=260000 >= 260000）/)

  writeFileSync(transcript, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 200_000, cache_read_tokens: 165_000 }),
    trailing
  ].join('\n') + '\n')
  const wrap = runHook({ hookEventName: 'PreInvocation', conversationId: 'tail-wrap', cwd, transcriptPath: transcript }, { cwd })
  assert.match(wrap.injectSteps[0].systemMessage.systemMessage, /上下文逼近压缩区（tokens=365000 >= 360000）/)
  const coordDeny = runHook(
    { hookEventName: 'PreToolUse', conversationId: 'tail-coord', cwd, transcriptPath: transcript, toolCall: { name: 'run_command', args: { CommandLine: 'orca orchestration worker-start' } } },
    { cwd, env: { JSK_ROLE: 'coordinator' } }
  )
  assert.equal(coordDeny.decision, 'deny')
  assert.match(coordDeny.reason, /tokens=365000 >= 240000/)
})

test('AGY and Codex non-coordinators emit one-shot soft/wrap reminders without deny or Coordinator wording', t => {
  const cwd = makeTemp(t)
  const forbidden = /checkpoint\.mjs|Wave|hook\.mjs handoff|派工|orchestration/
  const agyTranscript = join(cwd, 'agy-worker.jsonl')
  const agyUsage = (input_tokens, cache_read_tokens = 0) => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens, cache_read_tokens }) + '\n'
  const fireAgy = (conversationId, env) => runHook({ hookEventName: 'PreInvocation', conversationId, cwd, transcriptPath: agyTranscript }, { cwd, env })

  writeFileSync(agyTranscript, agyUsage(259_999))
  assert.deepEqual(fireAgy('w-agy'), {})

  writeFileSync(agyTranscript, agyUsage(180_000, 80_000))
  const agySoft = fireAgy('w-agy').injectSteps[0].systemMessage.systemMessage
  assert.match(agySoft, /^jsk · 上下文已达软水位（tokens=260000 >= 260000）\n/)
  assert.match(agySoft, /JSK_SOFT_WARN_TOKENS=0/)
  assert.doesNotMatch(agySoft, forbidden)

  writeFileSync(agyTranscript, agyUsage(270_000))
  assert.deepEqual(fireAgy('w-agy'), {})

  writeFileSync(agyTranscript, agyUsage(360_000))
  const agyWrap = fireAgy('w-agy').injectSteps[0].systemMessage.systemMessage
  assert.match(agyWrap, /^jsk · 上下文逼近压缩区（tokens=360000 >= 360000）\n/)
  assert.match(agyWrap, /HANDOFF_NEEDED/)
  assert.match(agyWrap, /JSK_HARD_HANDOFF_TOKENS=0/)
  assert.doesNotMatch(agyWrap, forbidden)

  writeFileSync(agyTranscript, agyUsage(380_000))
  assert.deepEqual(fireAgy('w-agy'), {})

  // Codex non-coordinator: never denies, never falls back to bytes, warns once per tier.
  const codexTranscript = join(cwd, 'codex-worker.jsonl')
  const codexUsage = (input_tokens, model_context_window = 900_000) => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens }, model_context_window } }
  }) + '\n'
  const fireCodex = (session_id, env) => runHook(
    { hook_event_name: 'PreToolUse', session_id, cwd, transcript_path: codexTranscript, tool_name: 'Bash', tool_input: { command: 'cargo test' } },
    { cwd, env }
  )

  writeFileSync(codexTranscript, 'x'.repeat(1_600_000))
  assert.deepEqual(fireCodex('w-codex'), {})

  writeFileSync(codexTranscript, codexUsage(189_999))
  assert.deepEqual(fireCodex('w-codex'), {})
  assert.equal(existsSync(join(cwd, '.jsk', 'sessions', 'last-fire-codex.json')), false)

  writeFileSync(codexTranscript, codexUsage(190_000))
  const codexSoft = fireCodex('w-codex')
  assert.equal(codexSoft.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(codexSoft.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codexSoft.hookSpecificOutput.additionalContext, /^jsk · 上下文已达软水位（tokens=190000 >= 190000）\n/)
  assert.doesNotMatch(codexSoft.hookSpecificOutput.additionalContext, forbidden)
  assert.equal(JSON.parse(readFileSync(join(cwd, '.jsk', 'sessions', 'last-fire-codex.json'), 'utf8')).injected, true)

  writeFileSync(codexTranscript, codexUsage(200_000))
  assert.deepEqual(fireCodex('w-codex'), {})

  writeFileSync(codexTranscript, codexUsage(230_000))
  const codexWrap = fireCodex('w-codex')
  assert.equal(codexWrap.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codexWrap.hookSpecificOutput.additionalContext, /^jsk · 上下文逼近压缩区（tokens=230000 >= 230000）\n/)
  assert.match(codexWrap.hookSpecificOutput.additionalContext, /HANDOFF_NEEDED/)
  assert.doesNotMatch(codexWrap.hookSpecificOutput.additionalContext, forbidden)

  writeFileSync(codexTranscript, codexUsage(250_000))
  assert.deepEqual(fireCodex('w-codex'), {})

  // Codex non-coordinator 55% window triggers worker-wrap without deny.
  writeFileSync(codexTranscript, codexUsage(110_000, 200_000))
  const codexPct = fireCodex('w-codex-pct')
  assert.equal(codexPct.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codexPct.hookSpecificOutput.additionalContext, /上下文逼近压缩区（tokens=110000\/200000 >= 55%）/)
  assert.doesNotMatch(codexPct.hookSpecificOutput.additionalContext, forbidden)
  writeFileSync(codexTranscript, codexUsage(200_000, 900_000))
  assert.deepEqual(fireCodex('w-codex-pct'), {})
})

test('jumping directly past wrap threshold triggers only worker-wrap and never backfills worker-soft', t => {
  const cwd = makeTemp(t)
  const agyTranscript = join(cwd, 'agy-jump.jsonl')
  const codexTranscript = join(cwd, 'codex-jump.jsonl')

  writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 370_000 }) + '\n')
  const agyJump = runHook({ hookEventName: 'PreInvocation', conversationId: 'jump-agy', cwd, transcriptPath: agyTranscript }, { cwd })
  assert.match(agyJump.injectSteps[0].systemMessage.systemMessage, /上下文逼近压缩区/)
  writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 270_000 }) + '\n')
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'jump-agy', cwd, transcriptPath: agyTranscript }, { cwd }), {})

  const codexUsage = input_tokens => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens }, model_context_window: 900_000 } }
  }) + '\n'
  writeFileSync(codexTranscript, codexUsage(240_000))
  const codexJump = runHook(
    { hook_event_name: 'PreToolUse', session_id: 'jump-codex', cwd, transcript_path: codexTranscript, tool_name: 'Bash', tool_input: { command: 'git status' } },
    { cwd }
  )
  assert.equal(codexJump.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codexJump.hookSpecificOutput.additionalContext, /上下文逼近压缩区/)
  writeFileSync(codexTranscript, codexUsage(200_000))
  assert.deepEqual(
    runHook({ hook_event_name: 'PreToolUse', session_id: 'jump-codex', cwd, transcript_path: codexTranscript, tool_name: 'Bash', tool_input: { command: 'git status' } }, { cwd }),
    {}
  )
})

test('JSK_SOFT_WARN_TOKENS=0 and JSK_HARD_HANDOFF_TOKENS=0 disable reminders including Codex 55% window', t => {
  const cwd = makeTemp(t)
  const agyTranscript = join(cwd, 'agy-off.jsonl')
  const codexTranscript = join(cwd, 'codex-off.jsonl')
  const codexUsage = (input_tokens, model_context_window = 900_000) => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens }, model_context_window } }
  }) + '\n'

  writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 270_000 }) + '\n')
  assert.deepEqual(
    runHook({ hookEventName: 'PreInvocation', conversationId: 'off-agy-1', cwd, transcriptPath: agyTranscript }, { cwd, env: { JSK_SOFT_WARN_TOKENS: '0' } }),
    {}
  )
  writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 370_000 }) + '\n')
  assert.deepEqual(
    runHook(
      { hookEventName: 'PreInvocation', conversationId: 'off-agy-2', cwd, transcriptPath: agyTranscript },
      { cwd, env: { JSK_SOFT_WARN_TOKENS: '0', JSK_HARD_HANDOFF_TOKENS: '0' } }
    ),
    {}
  )
  const agyOnlySoft = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'off-agy-3', cwd, transcriptPath: agyTranscript },
    { cwd, env: { JSK_HARD_HANDOFF_TOKENS: '0' } }
  )
  assert.match(agyOnlySoft.injectSteps[0].systemMessage.systemMessage, /上下文已达软水位/)

  writeFileSync(codexTranscript, codexUsage(200_000))
  assert.deepEqual(
    runHook(
      { hook_event_name: 'PreToolUse', session_id: 'off-codex-1', cwd, transcript_path: codexTranscript, tool_name: 'Bash', tool_input: { command: 'git status' } },
      { cwd, env: { JSK_SOFT_WARN_TOKENS: '0' } }
    ),
    {}
  )

  writeFileSync(codexTranscript, codexUsage(110_000, 200_000))
  assert.deepEqual(
    runHook(
      { hook_event_name: 'PreToolUse', session_id: 'off-codex-2', cwd, transcript_path: codexTranscript, tool_name: 'Bash', tool_input: { command: 'git status' } },
      { cwd, env: { JSK_HARD_HANDOFF_TOKENS: '0' } }
    ),
    {}
  )

  // Coordinator PreToolUse dispatch gate also respects JSK_HARD_HANDOFF_TOKENS=0 for both >=190k and >=55%.
  const dispatchEvent = {
    hook_event_name: 'PreToolUse',
    session_id: 'off-coord',
    cwd,
    transcript_path: codexTranscript,
    tool_name: 'Bash',
    tool_input: { command: 'orca orchestration worker-start --task t1' }
  }
  assert.deepEqual(
    runHook(dispatchEvent, { cwd, env: { JSK_ROLE: 'coordinator', JSK_HARD_HANDOFF_TOKENS: '0', JSK_SOFT_WARN_TOKENS: '0' } }),
    {}
  )
  writeFileSync(codexTranscript, codexUsage(200_000, 900_000))
  assert.deepEqual(
    runHook(dispatchEvent, { cwd, env: { JSK_ROLE: 'coordinator', JSK_HARD_HANDOFF_TOKENS: '0', JSK_SOFT_WARN_TOKENS: '0' } }),
    {}
  )
})

test('concurrent PreToolUse invocations at the same watermark inject exactly once via atomic lock', async t => {
  const cwd = makeTemp(t)
  const transcript = join(cwd, 'race.jsonl')
  const codexUsage = input_tokens => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens }, model_context_window: 900_000 } }
  }) + '\n'
  const runAsync = (payload, env = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], { cwd, env: { ...baseEnv, ...env } })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) reject(new Error(err || `exit ${code}`))
      else resolve(JSON.parse(out))
    })
    child.stdin.end(JSON.stringify(payload))
  })

  // 10 parallel Codex worker PreToolUse calls hitting 195k soft watermark -> exactly 1 injection.
  writeFileSync(transcript, codexUsage(195_000))
  const workerPayload = {
    hook_event_name: 'PreToolUse',
    session_id: 'race-worker',
    cwd,
    transcript_path: transcript,
    tool_name: 'Bash',
    tool_input: { command: 'git status' }
  }
  const workerResults = await Promise.all(Array.from({ length: 10 }, () => runAsync(workerPayload)))
  const workerInjected = workerResults.filter(r => r?.hookSpecificOutput?.additionalContext)
  assert.equal(workerInjected.length, 1)
  assert.match(workerInjected[0].hookSpecificOutput.additionalContext, /上下文已达软水位/)

  // 10 parallel Codex coordinator PreToolUse calls hitting 145k soft watermark -> exactly 1 injection.
  writeFileSync(transcript, codexUsage(145_000))
  const coordPayload = {
    hook_event_name: 'PreToolUse',
    session_id: 'race-coord',
    cwd,
    transcript_path: transcript,
    tool_name: 'Bash',
    tool_input: { command: 'git status' }
  }
  const coordResults = await Promise.all(Array.from({ length: 10 }, () => runAsync(coordPayload, { JSK_ROLE: 'coordinator' })))
  const coordInjected = coordResults.filter(r => r?.hookSpecificOutput?.additionalContext)
  assert.equal(coordInjected.length, 1)
  assert.match(coordInjected[0].hookSpecificOutput.additionalContext, /≤20 请求/)

  // JSK_HOOK_NO_RECORD=1 skips creating lock files so every call still emits.
  const noRecDir = makeTemp(t)
  const noRecTranscript = join(noRecDir, 'norec.jsonl')
  writeFileSync(noRecTranscript, codexUsage(195_000))
  const noRecPayload = { ...workerPayload, session_id: 'race-norec', cwd: noRecDir, transcript_path: noRecTranscript }
  const noRecResults = await Promise.all([runAsync(noRecPayload, { JSK_HOOK_NO_RECORD: '1' }), runAsync(noRecPayload, { JSK_HOOK_NO_RECORD: '1' })])
  assert.equal(noRecResults.filter(r => r?.hookSpecificOutput?.additionalContext).length, 2)
  assert.equal(existsSync(join(noRecDir, '.jsk')), false)
})

test('tiered defaults distinguish Coordinator vs Worker across Codex/Agy and honor env overrides', t => {
  const cwd = makeTemp(t)
  const agyT = join(cwd, 'agy-tier.jsonl')
  const codexT = join(cwd, 'codex-tier.jsonl')
  const agyU = n => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: n }) + '\n'
  const codexU = n => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: n }, model_context_window: 900_000 } } }) + '\n'

  // Agy Coordinator soft is 160k (Worker stays silent at 160k, triggers at 260k).
  writeFileSync(agyT, agyU(159_999))
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'c-agy', cwd, transcriptPath: agyT }, { cwd, env: { JSK_ROLE: 'coordinator' } }), {})
  writeFileSync(agyT, agyU(160_000))
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'w-agy-low', cwd, transcriptPath: agyT }, { cwd }), {})
  const coordAgySoft = runHook({ hookEventName: 'PreInvocation', conversationId: 'c-agy', cwd, transcriptPath: agyT }, { cwd, env: { JSK_ROLE: 'coordinator' } })
  assert.match(coordAgySoft.injectSteps[0].systemMessage.systemMessage, /tokens=160000 >= 160000/)
  assert.match(coordAgySoft.injectSteps[0].systemMessage.systemMessage, /≤20 请求/)

  // Env override still lowers Worker thresholds when explicitly requested.
  writeFileSync(codexT, codexU(120_000))
  assert.deepEqual(runHook({ hook_event_name: 'PreToolUse', session_id: 'w-env', cwd, transcript_path: codexT, tool_name: 'Bash', tool_input: { command: 'git status' } }, { cwd }), {})
  const overridden = runHook(
    { hook_event_name: 'PreToolUse', session_id: 'w-env', cwd, transcript_path: codexT, tool_name: 'Bash', tool_input: { command: 'git status' } },
    { cwd, env: { JSK_SOFT_WARN_TOKENS: '120000' } }
  )
  assert.match(overridden.hookSpecificOutput.additionalContext, /tokens=120000 >= 120000/)
})

test('read-only reviewer/scout roles auto-detect from transcript head 8KiB or meta/env, warn at 180k, and never emit worker-wrap', t => {
  const cwd = makeTemp(t)
  const writeForbidden = /HANDOFF_NEEDED|阶段性 commit|Fixer|checkpoint\.mjs|hook\.mjs handoff/
  const codexU = (n, win = 900_000) => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: n }, model_context_window: win } }
  }) + '\n'
  const agyU = n => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: n }) + '\n'

  // Codex reviewer auto-detected from JSON-escaped <!-- meta: ... --> in transcript head 8 KiB.
  const revCodex = join(cwd, 'rev-codex.jsonl')
  const metaHeader = JSON.stringify({ type: 'USER', text: '<!-- meta: {"role":"reviewer","workItem":"#12","round":1} -->\nreview diff' }) + '\n'
  writeFileSync(revCodex, metaHeader + codexU(179_999))
  assert.deepEqual(runHook({ hook_event_name: 'PreToolUse', session_id: 'rev-c', cwd, transcript_path: revCodex, tool_name: 'Bash', tool_input: { command: 'git diff' } }, { cwd }), {})

  writeFileSync(revCodex, metaHeader + codexU(180_000))
  const revSoft = runHook({ hook_event_name: 'PreToolUse', session_id: 'rev-c', cwd, transcript_path: revCodex, tool_name: 'Bash', tool_input: { command: 'git diff' } }, { cwd })
  assert.match(revSoft.hookSpecificOutput.additionalContext, /只读会话上下文已达收敛水位（tokens=180000 >= 180000）/)
  assert.doesNotMatch(revSoft.hookSpecificOutput.additionalContext, writeForbidden)

  // Even at 400k or 55% window or with explicit JSK_HARD_HANDOFF_TOKENS, reviewer never triggers worker-wrap.
  writeFileSync(revCodex, metaHeader + codexU(400_000, 500_000))
  assert.deepEqual(
    runHook(
      { hook_event_name: 'PreToolUse', session_id: 'rev-c', cwd, transcript_path: revCodex, tool_name: 'Bash', tool_input: { command: 'git diff' } },
      { cwd, env: { JSK_HARD_HANDOFF_TOKENS: '150000' } }
    ),
    {}
  )

  // AGY scout auto-detected from transcript head -> 180k readonly-soft, silent at 400k.
  const scoutAgy = join(cwd, 'scout-agy.jsonl')
  const scoutHead = '<!-- meta: {"workItem":"#12","role":"scout","round":1} -->\n'
  writeFileSync(scoutAgy, scoutHead + agyU(180_000))
  const agyScoutMsg = runHook({ hookEventName: 'PreInvocation', conversationId: 'scout-a', cwd, transcriptPath: scoutAgy }, { cwd }).injectSteps[0].systemMessage.systemMessage
  assert.match(agyScoutMsg, /只读会话上下文已达收敛水位（tokens=180000 >= 180000）/)
  assert.doesNotMatch(agyScoutMsg, writeForbidden)
  writeFileSync(scoutAgy, scoutHead + agyU(400_000))
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'scout-a', cwd, transcriptPath: scoutAgy }, { cwd }), {})

  // meta.role=reviewer (even when bound to an issue) and JSK_ROLE=scout both stay read-only.
  const plainT = join(cwd, 'plain.jsonl')
  writeFileSync(plainT, agyU(400_000))
  runHook(undefined, { cwd, args: ['bind', '#12', '--role', 'reviewer', '--root', cwd], env: { ANTIGRAVITY_CONVERSATION_ID: 'bound-rev' } })
  const boundRevMsg = runHook({ hookEventName: 'PreInvocation', conversationId: 'bound-rev', cwd, transcriptPath: plainT }, { cwd }).injectSteps[0].systemMessage.systemMessage
  assert.match(boundRevMsg, /只读会话上下文已达收敛水位/)
  assert.doesNotMatch(boundRevMsg, writeForbidden)
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'bound-rev', cwd, transcriptPath: plainT }, { cwd }), {})

  const envScoutMsg = runHook({ hookEventName: 'PreInvocation', conversationId: 'env-scout', cwd, transcriptPath: plainT }, { cwd, env: { JSK_ROLE: 'scout' } }).injectSteps[0].systemMessage.systemMessage
  assert.match(envScoutMsg, /只读会话上下文已达收敛水位/)
  assert.doesNotMatch(envScoutMsg, writeForbidden)

  // Doc-quoted placeholder or meta tag beyond 8 KiB must NOT be misclassified as read-only.
  const nonRev = join(cwd, 'non-rev.jsonl')
  writeFileSync(nonRev, '<!-- meta: {"role":"implementer|reviewer|fixer"} -->\n' + 'a'.repeat(9000) + '\n<!-- meta: {"role":"reviewer"} -->\n' + codexU(230_000))
  const nonRevWrap = runHook({ hook_event_name: 'PreToolUse', session_id: 'non-rev', cwd, transcript_path: nonRev, tool_name: 'Bash', tool_input: { command: 'git status' } }, { cwd })
  assert.match(nonRevWrap.hookSpecificOutput.additionalContext, /上下文逼近压缩区/)
  assert.match(nonRevWrap.hookSpecificOutput.additionalContext, /HANDOFF_NEEDED/)

  // R1: Real Codex Orca transcript with AGENTS.md + environment_context + response_item/user === TASK === at ~75 KiB.
  const realCodexRev = join(cwd, 'real-codex-rev.jsonl')
  const realPrefix = [
    JSON.stringify({ type: 'session_meta', payload: { instructions: 's'.repeat(28_000) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'd'.repeat(40_000) }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nfoo\n</INSTRUCTIONS>' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/repo</cwd></environment_context>' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\n\n=== TASK ===\n<!-- meta: {"role":"reviewer","workItem":"Batch1","round":2} -->\nReview diff' }] } })
  ].join('\n') + '\n'
  writeFileSync(realCodexRev, realPrefix + codexU(180_000))
  const realRevSoft = runHook({ hook_event_name: 'PreToolUse', session_id: 'real-rev', cwd, transcript_path: realCodexRev, tool_name: 'Bash', tool_input: { command: 'git diff' } }, { cwd })
  assert.match(realRevSoft.hookSpecificOutput.additionalContext, /只读会话上下文已达收敛水位/)
  assert.doesNotMatch(realRevSoft.hookSpecificOutput.additionalContext, writeForbidden)
  writeFileSync(realCodexRev, realPrefix + codexU(300_000))
  assert.deepEqual(
    runHook({ hook_event_name: 'PreToolUse', session_id: 'real-rev', cwd, transcript_path: realCodexRev, tool_name: 'Bash', tool_input: { command: 'git diff' } }, { cwd, env: { JSK_HARD_HANDOFF_TOKENS: '1' } }),
    {}
  )

  // R1 negative: leading implementer meta followed by body quoting TASK:/=== TASK === reviewer,
  // or normal first response_item/user followed by a second response_item/user quoting reviewer, stays worker.
  const implQuotesRev = join(cwd, 'impl-quotes-rev.jsonl')
  writeFileSync(implQuotesRev, [
    JSON.stringify({ type: 'session_meta', payload: { instructions: 's'.repeat(12_000) } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '<!-- meta: {"role":"implementer","round":1} -->\nBody cites:\nTASK:\n<!-- meta: {"role":"reviewer"} -->' } }),
    codexU(230_000)
  ].join('\n') + '\n')
  const implWrap = runHook({ hook_event_name: 'PreToolUse', session_id: 'impl-q', cwd, transcript_path: implQuotesRev, tool_name: 'Bash', tool_input: { command: 'git status' } }, { cwd })
  assert.match(implWrap.hookSpecificOutput.additionalContext, /HANDOFF_NEEDED/)

  const codexSecondTurnRev = join(cwd, 'codex-second-turn-rev.jsonl')
  writeFileSync(codexSecondTurnRev, [
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Normal first user question without meta' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '=== TASK ===\n<!-- meta: {"role":"reviewer"} -->' }] } }),
    codexU(230_000)
  ].join('\n') + '\n')
  const secondTurnWrap = runHook({ hook_event_name: 'PreToolUse', session_id: 'second-turn', cwd, transcript_path: codexSecondTurnRev, tool_name: 'Bash', tool_input: { command: 'git status' } }, { cwd })
  assert.match(secondTurnWrap.hookSpecificOutput.additionalContext, /HANDOFF_NEEDED/)

  const agyNormalThenQuote = join(cwd, 'agy-normal-quote.jsonl')
  writeFileSync(agyNormalThenQuote, [
    JSON.stringify({ type: 'USER_INPUT', content: 'Normal user prompt without meta header' }),
    JSON.stringify({ type: 'USER_INPUT', content: '<!-- meta: {"role":"reviewer"} -->\nquoted later' }),
    agyU(360_000)
  ].join('\n') + '\n')
  const agyNormalWrap = runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-norm', cwd, transcriptPath: agyNormalThenQuote }, { cwd })
  assert.match(agyNormalWrap.injectSteps[0].systemMessage.systemMessage, /HANDOFF_NEEDED/)

  // R2: AGY read-only requires valid tokens; large no-token transcript does not burn softWarned or bypass JSK_SOFT_WARN_TOKENS=0.
  const bigNoTok = join(cwd, 'agy-big-notok.jsonl')
  writeFileSync(bigNoTok, 'x'.repeat(450_000) + '\n')
  assert.deepEqual(
    runHook({ hookEventName: 'PreInvocation', conversationId: 'scout-notok', cwd, transcriptPath: bigNoTok }, { cwd, env: { JSK_ROLE: 'scout', JSK_SOFT_WARN_TOKENS: '0' } }),
    {}
  )
  assert.deepEqual(
    runHook({ hookEventName: 'PreInvocation', conversationId: 'scout-notok', cwd, transcriptPath: bigNoTok }, { cwd, env: { JSK_ROLE: 'scout' } }),
    {}
  )
  writeFileSync(bigNoTok, 'x'.repeat(450_000) + '\n' + agyU(180_000))
  const scoutLater = runHook({ hookEventName: 'PreInvocation', conversationId: 'scout-notok', cwd, transcriptPath: bigNoTok }, { cwd, env: { JSK_ROLE: 'scout' } })
  assert.match(scoutLater.injectSteps[0].systemMessage.systemMessage, /只读会话上下文已达收敛水位（tokens=180000 >= 180000）/)
  assert.deepEqual(
    runHook({ hookEventName: 'PreInvocation', conversationId: 'scout-off', cwd, transcriptPath: bigNoTok }, { cwd, env: { JSK_ROLE: 'scout', JSK_SOFT_WARN_TOKENS: '0' } }),
    {}
  )

  // R4: AGY bound with explicit worker role (fixer/implementer) stays Worker (260k/360k), while legacy roleless bind stays Coordinator (160k).
  const fixerT = join(cwd, 'agy-fixer.jsonl')
  writeFileSync(fixerT, agyU(165_000))
  runHook(undefined, { cwd, args: ['bind', '#88', '--role', 'fixer', '--root', cwd], env: { ANTIGRAVITY_CONVERSATION_ID: 'bound-fixer' } })
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'bound-fixer', cwd, transcriptPath: fixerT }, { cwd }), {})
  writeFileSync(fixerT, agyU(360_000))
  const fixerWrap = runHook({ hookEventName: 'PreInvocation', conversationId: 'bound-fixer', cwd, transcriptPath: fixerT }, { cwd })
  assert.match(fixerWrap.injectSteps[0].systemMessage.systemMessage, /HANDOFF_NEEDED/)

  runHook(undefined, { cwd, args: ['bind', '#88', '--root', cwd], env: { ANTIGRAVITY_CONVERSATION_ID: 'bound-legacy' } })
  writeFileSync(fixerT, agyU(165_000))
  const legacyCoord = runHook({ hookEventName: 'PreInvocation', conversationId: 'bound-legacy', cwd, transcriptPath: fixerT }, { cwd })
  assert.match(legacyCoord.injectSteps[0].systemMessage.systemMessage, /hook\.mjs handoff/)
})

test('doctor verifies Codex config.toml trust and repo AGY PreToolUse without recording synthetic events', t => {
  const dir = makeTemp(t)
  const codexHome = makeTemp(t)
  const globalHooks = join(codexHome, 'hooks.json')
  const configToml = join(codexHome, 'config.toml')
  git(dir, 'init', '-b', 'main')
  mkdirSync(join(dir, '.codex'), { recursive: true })
  mkdirSync(join(dir, '.agents'), { recursive: true })
  writeFileSync(globalHooks, JSON.stringify({
    hooks: {
      SessionStart: [{ matcher: '^(startup|compact|resume)$', hooks: [{ type: 'command', command: 'node hook.mjs' }] }],
      PreToolUse: [{ matcher: 'Bash|exec|exec_command|shell_command|write_stdin|apply_patch', hooks: [{ type: 'command', command: 'node hook.mjs' }] }]
    }
  }))
  writeFileSync(join(dir, '.codex', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ matcher: '^(compact|resume)$', hooks: [{ type: 'command', command: 'node .agents/skills/jsk-workflow-orca/scripts/hook.mjs' }] }] } }))
  writeFileSync(join(dir, '.agents', 'hooks.json'), JSON.stringify({
    'jsk-recovery': {
      PreInvocation: [{ type: 'command', command: 'node ./skills/jsk-workflow-orca/scripts/hook.mjs' }],
      PreToolUse: [{ matcher: 'run_command|edit_file|write_file|mcp_agy-fast_fast_run_checks|mcp_agy-fast_fast_apply_edits', hooks: [{ type: 'command', command: 'node ./skills/jsk-workflow-orca/scripts/hook.mjs' }] }]
    }
  }))

  // Both SessionStart and PreToolUse enabled on Codex + repo AGY PreToolUse mounted -> OK.
  writeFileSync(configToml, [
    `[hooks.state."${globalHooks}:session_start:0:0"]`,
    'enabled = true',
    `[hooks.state."${globalHooks}:pre_tool_use:0:0"]`,
    'enabled = true'
  ].join('\n') + '\n')
  const outEnabled = runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir], env: { CODEX_HOME: codexHome } })
  assert.match(outEnabled, /Git root:/)
  assert.match(outEnabled, /jsk-sessions/)
  assert.match(outEnabled, /软水位 \(JSK_SOFT_WARN_TOKENS\): 默认 Coordinator Codex 140k\/Agy 160k · Worker Codex 190k\/Agy 260k · 只读 180k.*JSK_SOFT_WARN_BYTES=250000 bytes/)
  assert.match(outEnabled, /高水位 \/ 硬交接 \(JSK_HARD_HANDOFF_TOKENS\): 默认 Coordinator Codex 190k\/Agy 240k · Worker Codex 230k\/Agy 360k \/ 55%（只读不触发）/)
  // R5: Non-numeric threshold env falls back to default in doctor just like runtime (never falsely reports disabled).
  const outInvalidEnv = runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir], env: { CODEX_HOME: codexHome, JSK_SOFT_WARN_TOKENS: 'abc', JSK_HARD_HANDOFF_TOKENS: 'NaN' } })
  assert.match(outInvalidEnv, /软水位 \(JSK_SOFT_WARN_TOKENS\): 默认 Coordinator/)
  assert.match(outInvalidEnv, /高水位 \/ 硬交接 \(JSK_HARD_HANDOFF_TOKENS\): 默认 Coordinator/)
  assert.match(outEnabled, /未检测到 v2 skills-lock\.json/)
  assert.match(outEnabled, /SessionStart: 已挂载 \(config\.toml: enabled\); PreToolUse: 已挂载 \(config\.toml: enabled\)/)
  assert.match(outEnabled, /绝对 worktree 路径/)
  assert.match(outEnabled, /\.agents\/hooks\.json: 已挂载 hook\.mjs \(PreInvocation, PreToolUse\)/)
  assert.match(outEnabled, /PreToolUse 挂载核验: OK/)
  assert.match(outEnabled, /尚无触发记录/)
  assert.match(outEnabled, /Codex SessionStart\(compact\): PASS/)
  assert.match(outEnabled, /Agy PreInvocation\(CHECKPOINT\+5\): PASS/)
  assert.match(outEnabled, /Pi resume: PASS/)
  assert.match(outEnabled, /Coordinator PreToolUse\(deny heavy build & post-compact dispatch\): PASS/)
  assert.equal(existsSync(join(dir, '.git', 'jsk-sessions', 'last-fire-codex.json')), false)
  assert.equal(existsSync(join(dir, '.git', 'jsk-sessions', 'last-fire-agy.json')), false)

  assert.match(outEnabled, /role.*未绑定/)
  const env = { CODEX_HOME: codexHome, ANTIGRAVITY_CONVERSATION_ID: 'coord' }
  runHook(undefined, { cwd: dir, args: ['bind', '#42', '--role', 'coordinator'], env })
  writeFileSync(join(dir, '.agents', 'hooks.json'), JSON.stringify({
    'jsk-recovery': { PreToolUse: [
      { matcher: 'run_command|edit_file|write_file', hooks: [{ command: 'node hook.mjs' }] },
      { matcher: '.*', enabled: false, hooks: [{ command: 'node hook.mjs' }] },
      { matcher: '.*', hooks: [{ command: 'node unrelated.mjs' }] }
    ] }
  }))
  const partial = runHook(undefined, { cwd: dir, args: ['doctor'], env })
  assert.match(partial, /role.*coordinator/)
  assert.match(partial, /PreToolUse 挂载核验: WARN.*matcher.*mcp_agy-fast_fast_run_checks.*mcp_agy-fast_fast_apply_edits/)

  const config = JSON.parse(readFileSync(globalHooks, 'utf8'))
  config.hooks.PreToolUse[0].matcher = '^Bash$'
  writeFileSync(globalHooks, JSON.stringify(config))
  const codexPartial = runHook(undefined, { cwd: dir, args: ['doctor'], env })
  assert.match(codexPartial, /PreToolUse 挂载核验: WARN.*Codex matcher.*write_stdin.*apply_patch/)

  // Disabled global Codex SessionStart and PreToolUse emit explicit warnings.
  writeFileSync(configToml, [
    `[hooks.state."${globalHooks}:session_start:0:0"]`,
    'enabled = false',
    `[hooks.state."${globalHooks}:pre_tool_use:0:0"]`,
    'enabled = false'
  ].join('\n') + '\n')
  const outDisabled = runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir], env: { CODEX_HOME: codexHome } })
  assert.match(outDisabled, /SessionStart: 已挂载 \(config\.toml: disabled\); PreToolUse: 已挂载 \(config\.toml: disabled\)/)
  assert.match(outDisabled, /SessionStart 当前状态为 disabled/)
  assert.match(outDisabled, /PreToolUse 当前状态为 disabled/)
  assert.match(outDisabled, /PreToolUse 挂载核验: WARN/)

  // Untrusted (missing state sections) emits warnings.
  writeFileSync(configToml, '[features]\nhooks = true\n')
  const outUntrusted = runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir], env: { CODEX_HOME: codexHome } })
  assert.match(outUntrusted, /SessionStart: 已挂载 \(config\.toml: untrusted\); PreToolUse: 已挂载 \(config\.toml: untrusted\)/)
  assert.match(outUntrusted, /PreToolUse 当前状态为 untrusted/)

  // Missing Codex PreToolUse and missing repo AGY PreToolUse emit warnings instead of green light.
  writeFileSync(globalHooks, JSON.stringify({
    hooks: { SessionStart: [{ matcher: '^(startup|compact|resume)$', hooks: [{ type: 'command', command: 'node hook.mjs' }] }] }
  }))
  writeFileSync(configToml, `[hooks.state."${globalHooks}:session_start:0:0"]\nenabled = true\n`)
  writeFileSync(join(dir, '.agents', 'hooks.json'), JSON.stringify({
    'jsk-recovery': {
      SessionStart: [{ type: 'command', command: 'node ./skills/jsk-workflow-orca/scripts/hook.mjs' }],
      PreInvocation: [{ type: 'command', command: 'node ./skills/jsk-workflow-orca/scripts/hook.mjs' }]
    }
  }))
  const outMissingPreTool = runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir], env: { CODEX_HOME: codexHome } })
  assert.match(outMissingPreTool, /SessionStart: 已挂载 \(config\.toml: enabled\); PreToolUse: 缺失/)
  assert.match(outMissingPreTool, /缺失 PreToolUse/)
  assert.match(outMissingPreTool, /Codex 未挂载 PreToolUse hook\.mjs/)
  assert.match(outMissingPreTool, /仓内 .*\.agents\/hooks\.json 缺失或未启用 PreToolUse hook\.mjs/)
  assert.match(outMissingPreTool, /PreToolUse 挂载核验: WARN/)

  // Disabled repo AGY PreToolUse also warns.
  writeFileSync(join(dir, '.agents', 'hooks.json'), JSON.stringify({
    'jsk-recovery': {
      PreToolUse: [{ enabled: false, matcher: 'run_command', hooks: [{ type: 'command', command: 'node ./skills/jsk-workflow-orca/scripts/hook.mjs' }] }]
    }
  }))
  const outDisabledAgyPreTool = runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir], env: { CODEX_HOME: codexHome } })
  assert.match(outDisabledAgyPreTool, /仓内 .*\.agents\/hooks\.json 缺失或未启用 PreToolUse hook\.mjs/)

  writeFileSync(globalHooks, JSON.stringify({ note: 'node hook.mjs' }))
  const unrelated = runHook(undefined, { cwd: dir, args: ['doctor'], env: { CODEX_HOME: codexHome } })
  assert.ok(unrelated.includes(`${globalHooks}: 未识别到有效的 SessionStart / PreToolUse hook.mjs`))
})

test('SessionStart checks the executing installation and event worktree against their own locks', t => {
  const { mainDir, wtDir } = linkedTrees(t)
  function install(root, version) {
    const dir = join(root, '.agents/skills/jsk-workflow-orca')
    const files = { 'SKILL.md': 'same\n', 'scripts/hook.mjs': readFileSync(hookPath, 'utf8') + '\n// ' + version }
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data)
    const computedHash = skillV2Hash(files)
    writeFileSync(join(root, 'skills-lock.json'), JSON.stringify({
      version: 2, skills: { 'jsk-workflow-orca': { computedHash } }
    }))
    return { entry: join(dir, 'scripts/hook.mjs'), hash: computedHash }
  }
  const main = install(mainDir, 'main')
  const wt = install(wtDir, 'wt')
  const codex = { hook_event_name: 'SessionStart', source: 'startup', cwd: wtDir }
  const agy = { hookEventName: 'SessionStart', cwd: mainDir }
  for (const [event, runtime, work, client] of [[codex, main, wt, 'codex'], [agy, wt, main, 'agy']]) {
    assert.deepEqual(runHook(event, { cwd: event.cwd, entry: work.entry }), {})
    const warning = runHook(event, { cwd: event.cwd, entry: runtime.entry })
    const msg = warning.hookSpecificOutput?.additionalContext ?? warning.injectSteps[0].systemMessage.systemMessage
    assert.match(msg, /实际执行/)
    for (const token of [runtime.entry, runtime.hash.slice(0, 12), work.hash.slice(0, 12)]) assert.ok(msg.includes(token), msg)
    const fire = JSON.parse(readFileSync(join(mainDir, '.git/jsk-sessions', 'last-fire-' + client + '.json')))
    assert.equal(fire.entry, runtime.entry)
    assert.equal(fire.cwd, event.cwd)
    assert.equal(fire.skillHash, runtime.hash)
  }
  install(wtDir, 'main')
  assert.deepEqual(runHook(codex, { cwd: wtDir, entry: main.entry }), {})
  writeFileSync(main.entry, readFileSync(main.entry, 'utf8') + '\n// drift')
  const actual = runHook(codex, { cwd: wtDir, entry: main.entry })
  assert.match(actual.hookSpecificOutput.additionalContext, /实际执行.*skills-lock\.json/)
  assert.match(runHook(undefined, { cwd: wtDir, entry: main.entry, args: ['doctor'] }), /实际执行.*skills-lock\.json/)
  rmSync(join(mainDir, 'skills-lock.json'))
  assert.match(runHook(codex, { cwd: wtDir, entry: main.entry }).hookSpecificOutput.additionalContext, /实际执行.*未检测到/)
  rmSync(wt.entry)
  assert.match(runHook(undefined, { cwd: wtDir, args: ['doctor'] }), /缺失.*hook\.mjs/)
})

test('SessionStart detects skills-lock.json v2 drift and fails open on non-v2 lock', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const skillDir = join(dir, '.agents', 'skills', 'jsk-workflow-orca')
  mkdirSync(join(skillDir, 'scripts'), { recursive: true })
  const skillContent = '---\nname: jsk-workflow-orca\n---\nhello\n'
  writeFileSync(join(skillDir, 'SKILL.md'), skillContent)
  writeFileSync(join(skillDir, 'scripts/hook.mjs'), '// hook\r\n')
  writeFileSync(join(skillDir, 'metadata.json'), '{"local":true}\n')
  const expected = skillV2Hash({ 'SKILL.md': skillContent, 'scripts/hook.mjs': '// hook\n' })
  writeFileSync(join(dir, 'skills-lock.json'), JSON.stringify({
    version: 2,
    skills: { 'jsk-workflow-orca': { computedHash: expected } }
  }))

  // Matching hash stays silent on startup and fresh Agy SessionStart; doctor reports consistent.
  assert.deepEqual(runHook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'd1', cwd: dir }, { cwd: dir }), {})
  assert.deepEqual(runHook({ hookEventName: 'SessionStart', conversationId: 'd2', cwd: dir }, { cwd: dir }), {})
  assert.match(runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir] }), /技能锁一致性 \(skills-lock\.json\): 一致/)

  // Tampered SKILL.md warns on both Codex startup and fresh Agy SessionStart and doctor.
  writeFileSync(join(skillDir, 'SKILL.md'), 'stale content\n')
  const codexDrift = runHook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'd1', cwd: dir }, { cwd: dir })
  assert.match(codexDrift.systemMessage, /技能漂移提醒/)
  assert.match(codexDrift.hookSpecificOutput.additionalContext, /与 skills-lock\.json 不一致/)
  const agyDrift = runHook({ hookEventName: 'SessionStart', conversationId: 'd2', cwd: dir }, { cwd: dir })
  assert.match(agyDrift.injectSteps[0].systemMessage.systemMessage, /与 skills-lock\.json 不一致/)
  assert.match(runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir] }), /与 skills-lock\.json 不一致/)

  // Non-v2 lock fails open silently.
  writeFileSync(join(dir, 'skills-lock.json'), JSON.stringify({ version: 1, skills: { 'jsk-workflow-orca': { computedHash: expected } } }))
  assert.deepEqual(runHook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'd1', cwd: dir }, { cwd: dir }), {})
})

test('Coordinator PreToolUse enforces hard guardrails on Codex and Agy without blocking non-coordinators', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')

  // Unbound and non-coordinator sessions pass freely.
  assert.deepEqual(runHook({ hook_event_name: 'PreToolUse', session_id: 'imp-1', cwd: dir, tool_name: 'Bash', tool_input: { command: 'cargo test' } }, { cwd: dir }), {})
  runHook(undefined, { cwd: dir, args: ['bind', '#11', '--root', dir], env: { CODEX_SESSION_ID: 'imp-2' } })
  assert.deepEqual(runHook({ hook_event_name: 'PreToolUse', session_id: 'imp-2', cwd: dir, tool_name: 'Bash', tool_input: { command: 'cargo test' } }, { cwd: dir }), {})

  // Bind Codex coordinator.
  const bindOut = runHook(undefined, { cwd: dir, args: ['bind', '#11', '--role', 'coordinator', '--root', dir], env: { CODEX_SESSION_ID: 'coord-c' } })
  assert.match(bindOut, /role=coordinator/)

  for (const [tool_name, tool_input] of [
    ['Bash', { command: 'just verify' }],
    ['Bash', { command: 'just verify-custom' }],
    ['Bash', { command: 'make check-all' }],
    ['exec_command', { cmd: 'cargo test --workspace' }],
    ['Bash', { command: 'pnpm --filter web run typecheck' }],
    ['Bash', { command: 'go test ./...' }],
    ['Bash', { command: 'node --test' }],
    ['Bash', { command: 'sleep 15' }],
    ['Bash', { command: "bash -lc 'node --test'" }],
    ['Bash', { command: 'sh -c "git status | vitest"' }],
    ['Bash', { command: "rg 'a|vitest|b' && node --test" }],
    ['Bash', { command: 'orca orchestration worker-read --task t1' }],
    ['write_stdin', { session_id: 1, chars: '' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: README.md\n@@\n' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: .github/workflows/ci.yml\n@@\n' }]
  ]) {
    const res = runHook({ hook_event_name: 'PreToolUse', session_id: 'coord-c', cwd: dir, tool_name, tool_input }, { cwd: dir })
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny', `expected deny for ${tool_name}: ${JSON.stringify(tool_input)}`)
  }

  for (const [tool_name, tool_input] of [
    ['Bash', { command: 'rtk orca orchestration worker-show' }],
    ['Bash', { command: "sh -c 'orca orchestration inbox'" }],
    ['Bash', { command: 'git status --short' }],
    ['Bash', { command: "rg 'a|vitest|b'" }],
    ['Bash', { command: 'rg -n "test|node --test|sleep 15|orca orchestration inbox"' }],
    ['Bash', { command: `bash -c 'rg "a|vitest|b"'` }],
    ['Bash', { command: 'git merge --ff-only origin/main' }],
    ['Bash', { command: 'just pr-preflight' }],
    ['Bash', { command: 'just skills-install' }],
    ['Bash', { command: 'npx skills install --frozen-lockfile' }],
    ['Bash', { command: 'node .agents/skills/jsk-pr/scripts/merge-gate.mjs 25 --watch' }],
    ['Bash', { command: 'node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs patch 11 rev "验收=cargo test 全绿" --apply' }],
    ['Bash', { command: 'orca orchestration worker-start --task t1 --prompt "运行 just verify 并回传"' }]
  ]) {
    const res = runHook({ hook_event_name: 'PreToolUse', session_id: 'coord-c', cwd: dir, tool_name, tool_input }, { cwd: dir })
    assert.deepEqual(res, {}, `expected allow for ${tool_input.command}`)
  }

  // Escape hatch disables guard temporarily.
  assert.deepEqual(
    runHook(
      { hook_event_name: 'PreToolUse', session_id: 'coord-c', cwd: dir, tool_name: 'Bash', tool_input: { command: 'just verify' } },
      { cwd: dir, env: { JSK_COORDINATOR_GUARD: '0' } }
    ),
    {}
  )

  // Compaction increments compactionCount and blocks subsequent worker-start.
  runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 'coord-c', cwd: dir }, { cwd: dir })
  const postCompactDispatch = runHook(
    { hook_event_name: 'PreToolUse', session_id: 'coord-c', cwd: dir, tool_name: 'Bash', tool_input: { command: 'orca orchestration worker-start --task t2' } },
    { cwd: dir }
  )
  assert.equal(postCompactDispatch?.hookSpecificOutput?.permissionDecision, 'deny')
  assert.match(postCompactDispatch.hookSpecificOutput.permissionDecisionReason, /compactionCount=1/)

  // R3: JSK_ROLE=coordinator enables hard guardrails even when meta.role is implementer (OR semantics on Codex & Agy).
  runHook(undefined, { cwd: dir, args: ['bind', '#11', '--role', 'implementer', '--root', dir], env: { CODEX_SESSION_ID: 'imp-or-c' } })
  assert.equal(
    runHook({ hook_event_name: 'PreToolUse', session_id: 'imp-or-c', cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm run build' } }, { cwd: dir, env: { JSK_ROLE: 'coordinator' } })?.hookSpecificOutput?.permissionDecision,
    'deny'
  )
  assert.equal(
    runHook({ hook_event_name: 'PreToolUse', session_id: 'imp-or-c', cwd: dir, tool_name: 'apply_patch', tool_input: { input: '*** Begin Patch\n*** Update File: README.md\n@@\n' } }, { cwd: dir, env: { JSK_ROLE: 'coordinator' } })?.hookSpecificOutput?.permissionDecision,
    'deny'
  )
  const orT = join(dir, 'or-coord.jsonl')
  writeFileSync(orT, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200_000 }, model_context_window: 900_000 } } }) + '\n')
  assert.equal(
    runHook({ hook_event_name: 'PreToolUse', session_id: 'imp-or-c', cwd: dir, transcript_path: orT, tool_name: 'Bash', tool_input: { command: 'orca orchestration worker-start --task t1' } }, { cwd: dir, env: { JSK_ROLE: 'coordinator' } })?.hookSpecificOutput?.permissionDecision,
    'deny'
  )
  runHook(undefined, { cwd: dir, args: ['bind', '#11', '--role', 'implementer', '--root', dir], env: { ANTIGRAVITY_CONVERSATION_ID: 'imp-or-a' } })
  assert.equal(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'imp-or-a', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'npm run build' } } }, { cwd: dir, env: { JSK_ROLE: 'coordinator' } }).decision,
    'deny'
  )
  assert.equal(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'imp-or-a', cwd: dir, toolCall: { name: 'edit_file', args: { Path: join(dir, 'README.md') } } }, { cwd: dir, env: { JSK_ROLE: 'coordinator' } }).decision,
    'deny'
  )
  const orAgyT = join(dir, 'or-coord-agy.jsonl')
  writeFileSync(orAgyT, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 250_000 }) + '\n')
  assert.equal(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'imp-or-a', cwd: dir, transcriptPath: orAgyT, toolCall: { name: 'run_command', args: { CommandLine: 'orca orchestration worker-start --task t1' } } }, { cwd: dir, env: { JSK_ROLE: 'coordinator' } }).decision,
    'deny'
  )

  // Agy coordinator deny / allow shapes for worktree vs scratch writes.
  runHook(undefined, { cwd: dir, args: ['bind', '#11', '--role', 'coordinator', '--root', dir], env: { ANTIGRAVITY_CONVERSATION_ID: 'coord-a' } })
  const agyClippy = runHook({ hookEventName: 'PreToolUse', conversationId: 'coord-a', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'cargo clippy --workspace' } } }, { cwd: dir })
  assert.equal(agyClippy.decision, 'deny')
  const agyEditWorktree = runHook({ hookEventName: 'PreToolUse', conversationId: 'coord-a', cwd: dir, toolCall: { name: 'edit_file', args: { Path: join(dir, 'packages/app/index.ts') } } }, { cwd: dir })
  assert.equal(agyEditWorktree.decision, 'deny')
  const agyEditRelative = runHook({ hookEventName: 'PreToolUse', conversationId: 'coord-a', cwd: dir, toolCall: { name: 'write_file', args: { Path: 'docs/notes.md' } } }, { cwd: dir })
  assert.equal(agyEditRelative.decision, 'deny')
  const agyEditOtherRepo = runHook({ hookEventName: 'PreToolUse', conversationId: 'coord-a', cwd: dir, toolCall: { name: 'edit_file', args: { Path: '/other-repo/pkg/lib.rs' } } }, { cwd: dir })
  assert.equal(agyEditOtherRepo.decision, 'deny')
  const agyTmpDoc = runHook({ hookEventName: 'PreToolUse', conversationId: 'coord-a', cwd: dir, toolCall: { name: 'write_file', args: { Path: '/tmp/spec.md' } } }, { cwd: dir })
  assert.deepEqual(agyTmpDoc, {})
  const agyScratchDoc = runHook({ hookEventName: 'PreToolUse', conversationId: 'coord-a', cwd: dir, toolCall: { name: 'write_file', args: { Path: '/Users/dev/orca/chat-scratch/c1/draft.md' } } }, { cwd: dir })
  assert.deepEqual(agyScratchDoc, {})
})

function runHookRaw(input, { cwd = rootDir, args = [], env = {} } = {}) {
  return spawnSync(process.execPath, [hookPath, ...args], {
    cwd,
    env: { ...baseEnv, ...env },
    input: input === undefined ? undefined : typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8'
  })
}

function makeFakeOrca(t, dir, behavior) {
  const logPath = join(dir, 'orca-calls.jsonl')
  const configPath = join(dir, 'orca-config.json')
  const binPath = join(dir, 'fake-orca')
  writeFileSync(configPath, JSON.stringify(behavior))
  const script = [
    `#!${process.execPath}`,
    "const fs = require('node:fs')",
    "const args = process.argv.slice(2)",
    `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n')`,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'))`,
    "const key = args.slice(0, 2).join(' ')",
    "const spec = cfg[key] || { status: 0, json: { ok: true, result: {} } }",
    "if (spec.stderr) process.stderr.write(spec.stderr)",
    "if (spec.stdout !== undefined) process.stdout.write(spec.stdout)",
    "else if (spec.json !== undefined) process.stdout.write(JSON.stringify(spec.json))",
    "process.exit(spec.status ?? 0)"
  ].join('\n') + '\n'
  writeFileSync(binPath, script)
  chmodSync(binPath, 0o755)
  const readCalls = () => existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []
  const setBehavior = next => writeFileSync(configPath, JSON.stringify(next))
  return { binPath, readCalls, setBehavior }
}

test('handoffCoordinator (AGY) launches focused successor before renaming tabs, updating card, unbinding, and blocking duplicate handoff', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'feat/wave')
  const env = {
    ANTIGRAVITY_CONVERSATION_ID: 'agy-coord-1',
    ORCA_AGENT_SESSION_ID: 'sess-old-1',
    ORCA_STRUCTURED_SESSION: '1'
  }
  const fake = makeFakeOrca(t, dir, {
    'agent show': {
      json: { ok: true, result: { places: [{ agent: 'antigravity', worktreeId: 'repo1::/tmp/wt-1238' }] } }
    },
    'orchestration run-current': {
      json: { ok: true, result: { run: { id: 'run_active', coordinator_handle: null } } }
    },
    'agent launch': {
      json: {
        ok: true,
        result: {
          outcome: {
            kind: 'structured',
            sessionId: 'sess-new-2',
            handle: 'structured-agent-session-sess-new-2',
            tabId: 'structured-agent-session-sess-new-2'
          },
          prompt: { outcome: 'journaled' },
          operationId: 'op_ok'
        }
      }
    },
    'chat rename': { json: { ok: true } },
    'worktree set': { json: { ok: true } }
  })

  runHook(undefined, { cwd: dir, args: ['bind', '#1238', '--role', 'coordinator', '--root', dir], env })
  const out = runHook(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W4', '--rev', 'r99', '--note', '继续推进\n独审', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.match(out, /已交接至新会话: structured-agent-session-sess-new-2/)
  assert.match(out, /新标签: ▶ W4 #1238 \| 旧标签: ✓ #1238 已交接/)
  assert.match(out, /Run: run_active/)
  assert.match(out, /请立即结束本回合/)

  const calls = fake.readCalls()
  const idx = prefix => calls.findIndex(c => c.slice(0, prefix.length).join(' ') === prefix.join(' '))
  const launchIdx = idx(['agent', 'launch'])
  const newRenameIdx = calls.findIndex(c => c[0] === 'chat' && c[1] === 'rename' && c.includes('--session'))
  const selfRenameIdx = calls.findIndex(c => c[0] === 'chat' && c[1] === 'rename' && !c.includes('--session'))
  const cardIdx = idx(['worktree', 'set'])
  assert.ok(launchIdx >= 0 && newRenameIdx > launchIdx && selfRenameIdx > launchIdx && cardIdx > launchIdx)

  const launchArgs = calls[launchIdx]
  assert.ok(launchArgs.includes('--focus'))
  assert.equal(launchArgs[launchArgs.indexOf('--agent') + 1], 'antigravity')
  const prompt = launchArgs[launchArgs.indexOf('--prompt') + 1]
  assert.match(prompt, /^\/jsk-workflow-orca 续接 W4 #1238：/)
  assert.match(prompt, /checkpoint\.mjs summary 1238（预期 rev r99）/)
  assert.match(prompt, /orca orchestration run-use --id run_active 接管原 Run/)
  assert.match(prompt, /hook\.mjs bind '#1238' --role coordinator/)
  assert.match(prompt, /继续推进 独审/)
  assert.equal(calls[newRenameIdx][calls[newRenameIdx].indexOf('--session') + 1], 'sess-new-2')
  assert.equal(calls[newRenameIdx][calls[newRenameIdx].indexOf('--name') + 1], '▶ W4 #1238')
  assert.equal(calls[selfRenameIdx][calls[selfRenameIdx].indexOf('--name') + 1], '✓ #1238 已交接')
  assert.equal(calls[cardIdx][calls[cardIdx].indexOf('--worktree') + 1], 'id:repo1::/tmp/wt-1238')
  assert.equal(calls[cardIdx][calls[cardIdx].indexOf('--comment') + 1], '活跃: W4 #1238 · run_active')

  // Session is unbound after handoff (no PreToolUse coordinator block).
  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'agy-coord-1', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'cargo test' } } }, { cwd: dir }),
    {}
  )

  // Duplicate handoff is blocked and names the successor handle.
  const dup = runHookRaw(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W4', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.equal(dup.status, 1)
  assert.match(dup.stderr, /structured-agent-session-sess-new-2/)

  // --force overrides duplicate guard.
  const forced = runHook(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W4', '--force', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.match(forced, /已交接至新会话: structured-agent-session-sess-new-2/)
})

test('handoffCoordinator (Codex fallback) ignores foreign/absent Run, honors --no-run, and supports --dry-run without mutating state', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const env = { CODEX_SESSION_ID: 'codex-1' }
  const fake = makeFakeOrca(t, dir, {
    'orchestration run-current': {
      json: { ok: true, result: { run: { id: 'run_foreign', coordinator_handle: 'term_other' } } }
    },
    'worktree current': {
      json: { ok: true, result: { worktree: { address: { worktree: 'identity:wt2:local:abc' } } } }
    }
  })

  runHook(undefined, { cwd: dir, args: ['bind', '#99', '--role', 'coordinator', '--root', dir], env })
  const dryForeign = runHook(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W2', '--dry-run', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.match(dryForeign, /\[dry-run\] agent=codex target=#99 run=\(无活跃 Run\)/)
  assert.match(dryForeign, /\$jsk-workflow-orca 续接 W2 #99：/)
  assert.doesNotMatch(dryForeign, /run_foreign|run-use/)

  fake.setBehavior({
    'orchestration run-current': { status: 1, json: { ok: false, error: { message: 'no bound run' } } },
    'worktree current': {
      json: { ok: true, result: { worktree: { address: { worktree: 'identity:wt2:local:abc' } } } }
    }
  })
  const dryAbsent = runHook(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W2', '--dry-run', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.match(dryAbsent, /\[dry-run\] agent=codex target=#99 run=\(无活跃 Run\)/)
  assert.doesNotMatch(dryAbsent, /run-use/)

  fake.setBehavior({
    'orchestration run-current': {
      json: { ok: true, result: { run: { id: 'run_bound', coordinator_handle: null } } }
    },
    'worktree current': {
      json: { ok: true, result: { worktree: { address: { worktree: 'identity:wt2:local:abc' } } } }
    }
  })
  const dryNoRun = runHook(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W2', '--no-run', '--dry-run', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.match(dryNoRun, /\[dry-run\] agent=codex target=#99 run=\(无活跃 Run\)/)
  assert.doesNotMatch(dryNoRun, /run_bound|run-use/)

  const calls = fake.readCalls()
  assert.ok(!calls.some(c => c[0] === 'agent' && c[1] === 'launch'))
  assert.ok(!calls.some(c => c[0] === 'chat' && c[1] === 'rename'))
  assert.ok(!calls.some(c => c[0] === 'worktree' && c[1] === 'set'))

  // Session remains bound with coordinator role after dry-run.
  const guard = runHook(
    { hook_event_name: 'PreToolUse', session_id: 'codex-1', cwd: dir, tool_name: 'Bash', tool_input: { command: 'cargo test' } },
    { cwd: dir }
  )
  assert.equal(guard?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('handoffCoordinator keeps state untouched on launch failure and succeeds via --retry-launch', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const env = {
    ANTIGRAVITY_CONVERSATION_ID: 'agy-fail-1',
    ORCA_AGENT_SESSION_ID: 'sess-fail-1',
    ORCA_STRUCTURED_SESSION: '1'
  }
  const fake = makeFakeOrca(t, dir, {
    'agent show': {
      json: { ok: true, result: { places: [{ agent: 'antigravity', worktreeId: 'repo1::/tmp/wt-fail' }] } }
    },
    'orchestration run-current': {
      json: { ok: true, result: { run: { id: 'run_1', coordinator_handle: 'orca_session_id:sess-fail-1' } } }
    },
    'agent launch': {
      status: 1,
      json: { ok: false, error: { message: 'transport timeout', operationId: 'op_123' } }
    }
  })

  runHook(undefined, { cwd: dir, args: ['bind', '#77', '--role', 'coordinator', '--root', dir], env })
  const failed = runHookRaw(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W1', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /transport timeout/)
  assert.match(failed.stderr, /--retry-launch op_123/)

  const failedCalls = fake.readCalls()
  assert.ok(!failedCalls.some(c => c[0] === 'chat' && c[1] === 'rename'))
  assert.ok(!failedCalls.some(c => c[0] === 'worktree' && c[1] === 'set'))

  // Coordinator binding stays intact after failed launch.
  const stillGuarded = runHook(
    { hookEventName: 'PreToolUse', conversationId: 'agy-fail-1', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'cargo test' } } },
    { cwd: dir }
  )
  assert.equal(stillGuarded.decision, 'deny')

  fake.setBehavior({
    'agent show': {
      json: { ok: true, result: { places: [{ agent: 'antigravity', worktreeId: 'repo1::/tmp/wt-fail' }] } }
    },
    'orchestration run-current': {
      json: { ok: true, result: { run: { id: 'run_1', coordinator_handle: 'orca_session_id:sess-fail-1' } } }
    },
    'agent launch': {
      json: {
        ok: true,
        result: {
          outcome: {
            kind: 'structured',
            sessionId: 'sess-retried',
            handle: 'structured-agent-session-sess-retried',
            tabId: 'structured-agent-session-sess-retried'
          },
          prompt: { outcome: 'journaled' },
          operationId: 'op_123'
        }
      }
    },
    'chat rename': { json: { ok: true } },
    'worktree set': { json: { ok: true } }
  })
  const retried = runHook(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W1', '--retry-launch', 'op_123', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.match(retried, /已交接至新会话: structured-agent-session-sess-retried/)
  const retryLaunchArgs = fake.readCalls().filter(c => c[0] === 'agent' && c[1] === 'launch').at(-1)
  assert.equal(retryLaunchArgs[retryLaunchArgs.indexOf('--retry-launch') + 1], 'op_123')
})

test('handoffCoordinator skips settled Runs automatically while keeping explicit --run, empty, active, and live/unverifiable Runs', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const env = { CODEX_SESSION_ID: 'codex-settled' }
  const baseRun = {
    'orchestration run-current': {
      json: { ok: true, result: { run: { id: 'run_settled', coordinator_handle: null } } }
    },
    'worktree current': {
      json: { ok: true, result: { worktree: { address: { worktree: 'identity:wt2:local:s1' } } } }
    }
  }
  const fake = makeFakeOrca(t, dir, {
    ...baseRun,
    'orchestration task-list': {
      json: { ok: true, result: { tasks: [{ id: 't1', status: 'completed' }] } }
    },
    'orchestration worker-list': {
      json: { ok: true, result: { workers: [{ state: 'succeeded', liveness: 'exited' }] } }
    }
  })

  const skipped = runHook(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W3', '--target', '#10', '--dry-run', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.match(skipped, /run=\(无活跃 Run\)/)
  assert.doesNotMatch(skipped, /run_settled|run-use/)

  const explicit = runHook(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W3', '--target', '#10', '--run', 'run_settled', '--dry-run', '--root', dir],
    env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.match(explicit, /run=run_settled/)
  assert.match(explicit, /orca orchestration run-use --id run_settled/)

  for (const [label, tasks, workers] of [
    ['empty tasks', [], []],
    ['active task', [{ id: 't1', status: 'in_progress' }], []],
    ['live worker', [{ id: 't1', status: 'completed' }], [{ state: 'succeeded', liveness: 'live' }]],
    ['unverifiable worker', [{ id: 't1', status: 'completed' }], [{ state: 'succeeded', liveness: 'unverifiable' }]]
  ]) {
    fake.setBehavior({
      ...baseRun,
      'orchestration task-list': { json: { ok: true, result: { tasks } } },
      'orchestration worker-list': { json: { ok: true, result: { workers } } }
    })
    const kept = runHook(undefined, {
      cwd: dir,
      args: ['handoff', '--label', 'W3', '--target', '#10', '--dry-run', '--root', dir],
      env: { ...env, ORCA_CLI_COMMAND: fake.binPath }
    })
    assert.match(kept, /run=run_settled/, `expected kept run for ${label}`)
    assert.match(kept, /orca orchestration run-use --id run_settled/, `expected run-use for ${label}`)
  }
})

test('handoffCoordinator fails closed when agent cannot be identified', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const fake = makeFakeOrca(t, dir, {})
  const res = runHookRaw(undefined, {
    cwd: dir,
    args: ['handoff', '--label', 'W1', '--root', dir],
    env: { ORCA_CLI_COMMAND: fake.binPath }
  })
  assert.equal(res.status, 1)
  assert.match(res.stderr, /无法识别当前执行端/)
  assert.ok(!fake.readCalls().some(c => c[0] === 'agent' && c[1] === 'launch'))
})

test('softwarn and hard-handoff reminders point to hook.mjs handoff while unbound PreCompact stays neutral', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const transcript = join(dir, 'big.jsonl')
  writeFileSync(transcript, 'x'.repeat(200) + '\n')

  runHook(undefined, { cwd: dir, args: ['bind', '#1238', '--role', 'coordinator', '--root', dir], env: { ANTIGRAVITY_CONVERSATION_ID: 'msg-a' } })
  const soft = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'msg-a', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
  )
  assert.match(soft.injectSteps[0].systemMessage.systemMessage, /hook\.mjs handoff/)

  writeFileSync(transcript, 'x'.repeat(200) + '\n' + JSON.stringify({ type: 'CHECKPOINT', step_index: 1 }) + '\n')
  runHook({ hookEventName: 'PreInvocation', conversationId: 'msg-a', cwd: dir, transcriptPath: transcript }, { cwd: dir })
  const hard = runHook(
    { hookEventName: 'PreToolUse', conversationId: 'msg-a', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'orca orchestration worker-start --task t9' } } },
    { cwd: dir }
  )
  assert.equal(hard.decision, 'deny')
  assert.ok(hard.reason.includes(`node "${hookPath}" handoff`))

  const unboundPre = runHook({ hookEventName: 'PreCompact', conversationId: 'msg-unbound', cwd: dir }, { cwd: dir })
  assert.doesNotMatch(unboundPre.injectSteps[0].systemMessage.systemMessage, /checkpoint\.mjs|Wave|交接|handoff/)
})

test('A06: bindTarget and events.jsonl persist skillHash, skillsLockPath, and skillVersionSource across lock present/absent and preserve explicit hash', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const expectedHash = 'a'.repeat(64)
  const lockFile = join(dir, 'skills-lock.json')
  writeFileSync(lockFile, JSON.stringify({
    version: 2,
    skills: { 'jsk-workflow-orca': { computedHash: expectedHash } }
  }))

  const env = { CODEX_SESSION_ID: 'a06-sess-1' }
  runHook(undefined, { cwd: dir, args: ['bind', '#55', '--role', 'coordinator', '--root', dir], env })
  const sessionsDir = join(dir, '.git', 'jsk-sessions')
  const key = createHash('sha256').update('a06-sess-1').digest('hex')
  const meta = JSON.parse(readFileSync(join(sessionsDir, `${key}.meta.json`), 'utf8'))
  assert.equal(meta.role, 'coordinator')
  assert.equal(meta.skillHash, expectedHash)
  assert.equal(meta.sessionLoadedHash, null)
  assert.equal(meta.skillsLockPath, lockFile)
  assert.equal(meta.skillVersionSource, 'repo_lock')

  // Guard denied event also carries skillHash from targetCwd lock, never masquerading as runtime_loaded
  runHook(
    { hook_event_name: 'PreToolUse', session_id: 'a06-sess-1', cwd: dir, tool_name: 'Bash', tool_input: { command: 'node --test' } },
    { cwd: dir }
  )
  const events = readFileSync(join(sessionsDir, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(events.length, 2)
  assert.equal(events[0].kind, 'bind')
  assert.equal(events[0].bound, '#55')
  assert.equal(events[0].skillHash, expectedHash)
  assert.equal(events[0].sessionLoadedHash, null)
  assert.equal(events[0].skillsLockPath, lockFile)
  assert.equal(events[0].skillVersionSource, 'repo_lock')
  assert.equal(events[1].kind, 'guard_denied')
  assert.equal(events[1].skillHash, expectedHash)
  assert.equal(events[1].sessionLoadedHash, null)
  assert.equal(events[1].skillsLockPath, lockFile)
  assert.equal(events[1].skillVersionSource, 'repo_lock')

  // Explicit verified runtime loaded hash via JSK_LOADED_SKILL_HASH marks runtime_loaded and sets sessionLoadedHash
  const runtimeHash = 'b'.repeat(64)
  runHook(undefined, {
    cwd: dir,
    args: ['bind', '#57', '--role', 'fixer', '--root', dir],
    env: { CODEX_SESSION_ID: 'a06-sess-3', JSK_LOADED_SKILL_HASH: runtimeHash }
  })
  const key3 = createHash('sha256').update('a06-sess-3').digest('hex')
  const meta3 = JSON.parse(readFileSync(join(sessionsDir, `${key3}.meta.json`), 'utf8'))
  assert.equal(meta3.skillHash, runtimeHash)
  assert.equal(meta3.sessionLoadedHash, runtimeHash)
  assert.equal(meta3.skillsLockPath, lockFile)
  assert.equal(meta3.skillVersionSource, 'runtime_loaded')
  const eventsAfterRuntime = readFileSync(join(sessionsDir, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(eventsAfterRuntime[2].kind, 'bind')
  assert.equal(eventsAfterRuntime[2].sessionLoadedHash, runtimeHash)
  assert.equal(eventsAfterRuntime[2].skillVersionSource, 'runtime_loaded')

  // Without v2 lock, records null / unknown honestly
  const noLockDir = makeTemp(t)
  git(noLockDir, 'init', '-b', 'main')
  runHook(undefined, { cwd: noLockDir, args: ['bind', '#56', '--root', noLockDir], env: { CODEX_SESSION_ID: 'a06-sess-2' } })
  const key2 = createHash('sha256').update('a06-sess-2').digest('hex')
  const noLockSessions = join(noLockDir, '.git', 'jsk-sessions')
  const meta2 = JSON.parse(readFileSync(join(noLockSessions, `${key2}.meta.json`), 'utf8'))
  assert.equal(meta2.skillHash, null)
  assert.equal(meta2.sessionLoadedHash, null)
  assert.equal(meta2.skillsLockPath, null)
  assert.equal(meta2.skillVersionSource, 'unknown')
  const ev2 = JSON.parse(readFileSync(join(noLockSessions, 'events.jsonl'), 'utf8').trim())
  assert.equal(ev2.kind, 'bind')
  assert.equal(ev2.skillHash, null)
  assert.equal(ev2.sessionLoadedHash, null)
  assert.equal(ev2.skillVersionSource, 'unknown')
})

test('R11: resolveSkillVersion never treats repo_lock or bare skillHash as runtime_loaded sessionLoadedHash', async t => {
  const { resolveSkillVersion, bindTarget } = await import('../skills/jsk-workflow-orca/scripts/hook.mjs')
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const lockHash = 'c'.repeat(64)
  const runtimeHash = 'd'.repeat(64)
  const bareHash = 'e'.repeat(64)
  writeFileSync(join(dir, 'skills-lock.json'), JSON.stringify({
    version: 2,
    skills: { 'jsk-workflow-orca': { computedHash: lockHash } }
  }))

  const fromLock = resolveSkillVersion(dir, {}, {})
  assert.equal(fromLock.skillHash, lockHash)
  assert.equal(fromLock.sessionLoadedHash, null)
  assert.equal(fromLock.skillVersionSource, 'repo_lock')

  const fromBare = resolveSkillVersion(dir, { skillHash: bareHash }, {})
  assert.equal(fromBare.skillHash, bareHash)
  assert.equal(fromBare.sessionLoadedHash, null)
  assert.equal(fromBare.skillVersionSource, 'runtime_hash')

  const fromLoaded = resolveSkillVersion(dir, { sessionLoadedHash: runtimeHash }, {})
  assert.equal(fromLoaded.skillHash, runtimeHash)
  assert.equal(fromLoaded.sessionLoadedHash, runtimeHash)
  assert.equal(fromLoaded.skillVersionSource, 'runtime_loaded')

  const boundLoaded = bindTarget(dir, '#58', 'r11-direct-sess', { sessionLoadedHash: runtimeHash })
  assert.equal(boundLoaded.sessionLoadedHash, runtimeHash)
  assert.equal(boundLoaded.skillVersionSource, 'runtime_loaded')
})
