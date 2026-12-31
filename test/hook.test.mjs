import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
  assert.doesNotMatch(unbound.hookSpecificOutput.additionalContext, /派工|orchestration|checkpoint\.mjs/)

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

test('Codex uses the latest tail usage, warns once at 120k and gates dispatch at 150k or 55%', t => {
  const cwd = makeTemp(t)
  const transcript_path = join(cwd, 'rollout-test.jsonl')
  const event = { hook_event_name: 'PreToolUse', session_id: 'coord', cwd, transcript_path, tool_name: 'Bash' }
  runHook(undefined, { cwd, args: ['bind', '#42', '--role', 'coordinator'], env: { CODEX_THREAD_ID: 'coord' } })
  const fire = (command, env) => runHook({ ...event, tool_input: { command } }, { cwd, env }).hookSpecificOutput
  const dispatch = 'orca orchestration worker-start --task t1'
  const usage = (input_tokens, model_context_window = 900_000) => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens }, model_context_window } }
  })
  writeFileSync(transcript_path, ['x'.repeat(1_500_000), usage(200_000), usage(119_999), '{"partial"'].join('\n'))
  assert.equal(fire(dispatch), undefined)
  writeFileSync(transcript_path, usage(120_000))
  assert.equal(fire('git status', { JSK_SOFT_WARN_TOKENS: '0' }), undefined)
  const warn = fire('git status')
  assert.equal(warn.hookEventName, 'PreToolUse')
  assert.match(warn.additionalContext, /软水位/)
  assert.notEqual(warn.permissionDecision, 'deny')
  assert.equal(fire(dispatch), undefined)
  assert.equal(fire(dispatch, { JSK_HARD_HANDOFF_TOKENS: '120000' }).permissionDecision, 'deny')
  writeFileSync(transcript_path, usage(150_000))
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
  writeFileSync(transcript, 'x'.repeat(500_000) + '\n' + usage(99_999))
  assert.deepEqual(fire(agy), {})
  writeFileSync(transcript, usage(100_000))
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
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 70_000, cache_read_tokens: 50_000 }),
    trailing
  ].join('\n') + '\n')
  const soft = runHook({ hookEventName: 'PreInvocation', conversationId: 'tail-soft', cwd, transcriptPath: transcript }, { cwd })
  assert.match(soft.injectSteps[0].systemMessage.systemMessage, /上下文已达软水位（tokens=120000 >= 120000）/)

  writeFileSync(transcript, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100_000, cache_read_tokens: 55_000 }),
    trailing
  ].join('\n') + '\n')
  const wrap = runHook({ hookEventName: 'PreInvocation', conversationId: 'tail-wrap', cwd, transcriptPath: transcript }, { cwd })
  assert.match(wrap.injectSteps[0].systemMessage.systemMessage, /上下文逼近压缩区（tokens=155000 >= 150000）/)
  const coordDeny = runHook(
    { hookEventName: 'PreToolUse', conversationId: 'tail-coord', cwd, transcriptPath: transcript, toolCall: { name: 'run_command', args: { CommandLine: 'orca orchestration worker-start' } } },
    { cwd, env: { JSK_ROLE: 'coordinator' } }
  )
  assert.equal(coordDeny.decision, 'deny')
  assert.match(coordDeny.reason, /tokens=155000 >= 150000/)
})

test('AGY and Codex non-coordinators emit one-shot soft/wrap reminders without deny or Coordinator wording', t => {
  const cwd = makeTemp(t)
  const forbidden = /checkpoint\.mjs|Wave|hook\.mjs handoff|派工|orchestration/
  const agyTranscript = join(cwd, 'agy-worker.jsonl')
  const agyUsage = (input_tokens, cache_read_tokens = 0) => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens, cache_read_tokens }) + '\n'
  const fireAgy = (conversationId, env) => runHook({ hookEventName: 'PreInvocation', conversationId, cwd, transcriptPath: agyTranscript }, { cwd, env })

  writeFileSync(agyTranscript, agyUsage(119_999))
  assert.deepEqual(fireAgy('w-agy'), {})

  writeFileSync(agyTranscript, agyUsage(80_000, 40_000))
  const agySoft = fireAgy('w-agy').injectSteps[0].systemMessage.systemMessage
  assert.match(agySoft, /^jsk · 上下文已达软水位（tokens=120000 >= 120000）\n/)
  assert.match(agySoft, /JSK_SOFT_WARN_TOKENS=0/)
  assert.doesNotMatch(agySoft, forbidden)

  writeFileSync(agyTranscript, agyUsage(125_000))
  assert.deepEqual(fireAgy('w-agy'), {})

  writeFileSync(agyTranscript, agyUsage(150_000))
  const agyWrap = fireAgy('w-agy').injectSteps[0].systemMessage.systemMessage
  assert.match(agyWrap, /^jsk · 上下文逼近压缩区（tokens=150000 >= 150000）\n/)
  assert.match(agyWrap, /HANDOFF_NEEDED/)
  assert.match(agyWrap, /JSK_HARD_HANDOFF_TOKENS=0/)
  assert.doesNotMatch(agyWrap, forbidden)

  writeFileSync(agyTranscript, agyUsage(160_000))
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

  writeFileSync(codexTranscript, codexUsage(119_999))
  assert.deepEqual(fireCodex('w-codex'), {})
  assert.equal(existsSync(join(cwd, '.jsk', 'sessions', 'last-fire-codex.json')), false)

  writeFileSync(codexTranscript, codexUsage(120_000))
  const codexSoft = fireCodex('w-codex')
  assert.equal(codexSoft.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(codexSoft.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codexSoft.hookSpecificOutput.additionalContext, /^jsk · 上下文已达软水位（tokens=120000 >= 120000）\n/)
  assert.doesNotMatch(codexSoft.hookSpecificOutput.additionalContext, forbidden)
  assert.equal(JSON.parse(readFileSync(join(cwd, '.jsk', 'sessions', 'last-fire-codex.json'), 'utf8')).injected, true)

  writeFileSync(codexTranscript, codexUsage(130_000))
  assert.deepEqual(fireCodex('w-codex'), {})

  writeFileSync(codexTranscript, codexUsage(150_000))
  const codexWrap = fireCodex('w-codex')
  assert.equal(codexWrap.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codexWrap.hookSpecificOutput.additionalContext, /^jsk · 上下文逼近压缩区（tokens=150000 >= 150000）\n/)
  assert.match(codexWrap.hookSpecificOutput.additionalContext, /HANDOFF_NEEDED/)
  assert.doesNotMatch(codexWrap.hookSpecificOutput.additionalContext, forbidden)

  writeFileSync(codexTranscript, codexUsage(170_000))
  assert.deepEqual(fireCodex('w-codex'), {})

  // Codex non-coordinator 55% window triggers worker-wrap without deny.
  writeFileSync(codexTranscript, codexUsage(110_000, 200_000))
  const codexPct = fireCodex('w-codex-pct')
  assert.equal(codexPct.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codexPct.hookSpecificOutput.additionalContext, /上下文逼近压缩区（tokens=110000\/200000 >= 55%）/)
  assert.doesNotMatch(codexPct.hookSpecificOutput.additionalContext, forbidden)
  writeFileSync(codexTranscript, codexUsage(125_000, 900_000))
  assert.deepEqual(fireCodex('w-codex-pct'), {})
})

test('jumping directly past 150k triggers only worker-wrap and never backfills worker-soft', t => {
  const cwd = makeTemp(t)
  const agyTranscript = join(cwd, 'agy-jump.jsonl')
  const codexTranscript = join(cwd, 'codex-jump.jsonl')

  writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 160_000 }) + '\n')
  const agyJump = runHook({ hookEventName: 'PreInvocation', conversationId: 'jump-agy', cwd, transcriptPath: agyTranscript }, { cwd })
  assert.match(agyJump.injectSteps[0].systemMessage.systemMessage, /上下文逼近压缩区/)
  writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 130_000 }) + '\n')
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'jump-agy', cwd, transcriptPath: agyTranscript }, { cwd }), {})

  const codexUsage = input_tokens => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens }, model_context_window: 900_000 } }
  }) + '\n'
  writeFileSync(codexTranscript, codexUsage(160_000))
  const codexJump = runHook(
    { hook_event_name: 'PreToolUse', session_id: 'jump-codex', cwd, transcript_path: codexTranscript, tool_name: 'Bash', tool_input: { command: 'git status' } },
    { cwd }
  )
  assert.equal(codexJump.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codexJump.hookSpecificOutput.additionalContext, /上下文逼近压缩区/)
  writeFileSync(codexTranscript, codexUsage(130_000))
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

  writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 125_000 }) + '\n')
  assert.deepEqual(
    runHook({ hookEventName: 'PreInvocation', conversationId: 'off-agy-1', cwd, transcriptPath: agyTranscript }, { cwd, env: { JSK_SOFT_WARN_TOKENS: '0' } }),
    {}
  )
  writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 160_000 }) + '\n')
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

  writeFileSync(codexTranscript, codexUsage(125_000))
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

  // Coordinator PreToolUse dispatch gate also respects JSK_HARD_HANDOFF_TOKENS=0 for both >=150k and >=55%.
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
  writeFileSync(codexTranscript, codexUsage(160_000, 900_000))
  assert.deepEqual(
    runHook(dispatchEvent, { cwd, env: { JSK_ROLE: 'coordinator', JSK_HARD_HANDOFF_TOKENS: '0', JSK_SOFT_WARN_TOKENS: '0' } }),
    {}
  )
})

test('doctor verifies Codex config.toml trust (SessionStart & PreToolUse), checks repo AGY PreToolUse, and stays read-only', t => {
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
  assert.match(outEnabled, /软水位 \(JSK_SOFT_WARN_TOKENS\): 120000 tokens.*JSK_SOFT_WARN_BYTES=250000 bytes/)
  assert.match(outEnabled, /高水位 \/ 硬交接 \(JSK_HARD_HANDOFF_TOKENS\): 150000 tokens \/ 55%/)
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

test('SessionStart detects skills-lock.json v2 drift and fails open on non-v2 lock', t => {
  const dir = makeTemp(t)
  git(dir, 'init', '-b', 'main')
  const skillDir = join(dir, '.agents', 'skills', 'jsk-workflow-orca')
  mkdirSync(skillDir, { recursive: true })
  const skillContent = '---\nname: jsk-workflow-orca\n---\nhello\n'
  writeFileSync(join(skillDir, 'SKILL.md'), skillContent)
  writeFileSync(join(skillDir, 'metadata.json'), '{"local":true}\n')
  const expected = skillV2Hash({ 'SKILL.md': skillContent })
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
  assert.match(codexDrift.hookSpecificOutput.additionalContext, /落后于 skills-lock\.json/)
  const agyDrift = runHook({ hookEventName: 'SessionStart', conversationId: 'd2', cwd: dir }, { cwd: dir })
  assert.match(agyDrift.injectSteps[0].systemMessage.systemMessage, /落后于 skills-lock\.json/)
  assert.match(runHook(undefined, { cwd: dir, args: ['doctor', '--root', dir] }), /落后于 skills-lock\.json/)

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
    ['Bash', { command: 'rtk orca orchestration worker-show' }],
    ['Bash', { command: "sh -c 'orca orchestration inbox'" }],
    ['write_stdin', { session_id: 1, chars: '' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: README.md\n@@\n' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: .github/workflows/ci.yml\n@@\n' }]
  ]) {
    const res = runHook({ hook_event_name: 'PreToolUse', session_id: 'coord-c', cwd: dir, tool_name, tool_input }, { cwd: dir })
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny', `expected deny for ${tool_name}: ${JSON.stringify(tool_input)}`)
  }

  for (const [tool_name, tool_input] of [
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
