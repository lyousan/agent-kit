import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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

test('agy soft watermark warns once only for bound sessions and can be disabled with 0', t => {
  const dir = makeTemp(t)
  const transcript = join(dir, 'big.jsonl')
  writeFileSync(transcript, 'x'.repeat(200) + '\n')

  // Unbound sub-workers never receive Coordinator softwarn.
  assert.deepEqual(
    runHook(
      { hookEventName: 'PreInvocation', conversationId: 'sw-unbound', cwd: dir, transcriptPath: transcript },
      { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '100' } }
    ),
    {}
  )

  runHook(undefined, { cwd: dir, args: ['bind', '#1238', '--root', dir], env: { ANTIGRAVITY_CONVERSATION_ID: 'sw-1' } })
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

  runHook(undefined, { cwd: dir, args: ['bind', '#1238', '--root', dir], env: { ANTIGRAVITY_CONVERSATION_ID: 'sw-2' } })
  const disabled = runHook(
    { hookEventName: 'PreInvocation', conversationId: 'sw-2', cwd: dir, transcriptPath: transcript },
    { cwd: dir, env: { JSK_SOFT_WARN_BYTES: '0' } }
  )
  assert.deepEqual(disabled, {})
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
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node hook.mjs' }] }]
    }
  }))
  writeFileSync(join(dir, '.codex', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ matcher: '^(compact|resume)$', hooks: [{ type: 'command', command: 'node .agents/skills/jsk-workflow-orca/scripts/hook.mjs' }] }] } }))
  writeFileSync(join(dir, '.agents', 'hooks.json'), JSON.stringify({
    'jsk-recovery': {
      PreInvocation: [{ type: 'command', command: 'node ./skills/jsk-workflow-orca/scripts/hook.mjs' }],
      PreToolUse: [{ matcher: 'run_command|edit_file|write_file', hooks: [{ type: 'command', command: 'node ./skills/jsk-workflow-orca/scripts/hook.mjs' }] }]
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
  assert.match(outEnabled, /250000 bytes/)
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
    ['write_stdin', { session_id: 1, chars: '' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: README.md\n@@\n' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: .github/workflows/ci.yml\n@@\n' }]
  ]) {
    const res = runHook({ hook_event_name: 'PreToolUse', session_id: 'coord-c', cwd: dir, tool_name, tool_input }, { cwd: dir })
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny', `expected deny for ${tool_name}: ${JSON.stringify(tool_input)}`)
  }

  for (const [tool_name, tool_input] of [
    ['Bash', { command: 'git status --short' }],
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
