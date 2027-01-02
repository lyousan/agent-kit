import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluateCoordinatorPreToolUse, eventsPath, reminder } from '../skills/jsk-workflow-orca/scripts/hook.mjs'

for (const key of Object.keys(process.env)) if (key.startsWith('JSK_')) delete process.env[key]

const checks = [
  ['orca orchestration worker-show --task t1 --json'],
  ["sh -c 'orca orchestration inbox --json'"],
  ['orca orchestration inbox --help'],
  ['orca orchestration worker-read --help'],
  ['orca orchestration inbox && orca orchestration worker-show --task t1'],
  ['for i in 1 2; do git status; done; orca orchestration inbox'],
  ['retry_gh() { gh api /user || { sleep 1; gh api /user; }; }'],
  ...[1, 2, 3, 4, 5].map(n => [`sleep ${n} && git status`]),
  ['rg "while true; do orca orchestration inbox; done"'],
  ['orca orchestration worker-read --task t1; echo --help', /轮询/],
  ['orca orchestration inbox --help && sleep 10', /轮询/],
  ['sleep 5; cargo test', /重型/],
  ['orca orchestration worker-show | node --test', /重型/],
  ['sleep 6', /轮询/],
  ['sleep 50', /轮询/],
  ['sleep 1m', /轮询/],
  ['sleep 2 15', /轮询/],
  ['git status || { sleep 10; git status; }', /轮询/],
  ['if true; then sleep 10; fi', /轮询/],
  ['while true; do sleep 1; done', /轮询/],
  ['while [ -d /tmp ]; do sleep 2; done', /轮询/],
  ['for x in 1 2 3; do sleep 5; done', /轮询/],
  ['for x in 1 2; do echo "$x"; done; sleep 1'],
  ['while true; do gh pr checks; done', /轮询/],
  ["bash -lc 'while :; do orca orchestration inbox; sleep 2; done'", /轮询/],
  ['until orca orchestration worker-show --task t1; do sleep 1; done', /轮询/],
  ['for i in 1 2; do orca orchestration inbox; done', /轮询/],
  ['orca orchestration inbox; sleep 1; orca orchestration inbox', /轮询/],
  ['orca orchestration worker-show --task t1; sleep 2; orca orchestration worker-show --task t1', /轮询/],
  ['watch -n 2 orca orchestration worker-show', /轮询/]
]

for (const agy of [false, true]) {
  test(`${agy ? 'Agy' : 'Codex'} distinguishes one-shot checks from polling and still checks sibling commands`, () => {
    for (const [command, denied] of checks) {
      const event = agy
        ? { hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: command } } }
        : { hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: command } }
      const result = evaluateCoordinatorPreToolUse(event, { meta: { role: 'coordinator' }, dryRun: true })
      if (!denied) assert.deepEqual(result, {}, command)
      else {
        assert.equal(agy ? result.decision : result.hookSpecificOutput?.permissionDecision, 'deny', command)
        assert.match(agy ? result.reason : result.hookSpecificOutput.permissionDecisionReason, denied, command)
      }
    }
  })
}

test('worker-wrap limits warm completion to verified work and hands back fresh failures', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-wrap-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const transcript_path = join(dir, 'worker.jsonl')
  writeFileSync(transcript_path, JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 230_000 } } }
  }))
  const event = { hook_event_name: 'PreToolUse', transcript_path, tool_name: 'Bash' }
  const { hookSpecificOutput } = reminder(event, { dryRun: true })
  assert.equal(hookSpecificOutput.permissionDecision, undefined)
  assert.match(hookSpecificOutput.additionalContext, /已通过.*10–15 请求.*收尾/)
  assert.match(hookSpecificOutput.additionalContext, /新红灯.*HANDOFF_NEEDED/)
})

test('events.jsonl records guard_denied with sha256 sessionKey, rotates at 2MB, and respects JSK_HOOK_NO_RECORD', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-events-'))
  t.after(() => {
    delete process.env.JSK_HOOK_NO_RECORD
    rmSync(dir, { recursive: true, force: true })
  })
  const evFile = eventsPath(dir)
  evaluateCoordinatorPreToolUse(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cargo test' } },
    { cwd: dir, sessionId: 'raw-secret-id', meta: { role: 'coordinator' }, dryRun: false }
  )
  assert.equal(existsSync(evFile), true)
  const raw = readFileSync(evFile, 'utf8').trim()
  const rec = JSON.parse(raw)
  assert.equal(rec.kind, 'guard_denied')
  assert.equal(rec.rule, 'heavy_build')
  assert.ok(/^[a-f0-9]{64}$/.test(rec.sessionKey))
  assert.ok(!raw.includes('raw-secret-id'))

  // Rotation at >= 2MB
  writeFileSync(evFile, 'x'.repeat(2 * 1024 * 1024 + 10))
  evaluateCoordinatorPreToolUse(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'sleep 20' } },
    { cwd: dir, sessionId: 'raw-secret-id', meta: { role: 'coordinator' }, dryRun: false }
  )
  assert.equal(existsSync(`${evFile}.1`), true)
  const rotated = JSON.parse(readFileSync(evFile, 'utf8').trim())
  assert.equal(rotated.rule, 'poll_loop')

  // Suppression via JSK_HOOK_NO_RECORD=1
  process.env.JSK_HOOK_NO_RECORD = '1'
  const before = readFileSync(evFile, 'utf8')
  evaluateCoordinatorPreToolUse(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'node --test' } },
    { cwd: dir, sessionId: 'raw-secret-id', meta: { role: 'coordinator' }, dryRun: false }
  )
  assert.equal(readFileSync(evFile, 'utf8'), before)
})

test('P13 (B07): Codex and Agy paired regression allows quoted handoff notes and read-only searches while denying real dispatch/heavy commands', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-p13-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const transcript = join(dir, 'over.jsonl')
  writeFileSync(transcript, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200_000 }, model_context_window: 900_000 } } }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 250_000 })
  ].join('\n') + '\n')

  const cases = [
    // Allowed: handoff notes & read-only search containing command names inside quotes
    { cmd: 'node checkpoint.mjs patch 42 rev "下一步=orca orchestration worker-start --task t2" --apply', deny: null },
    { cmd: 'echo \'handoff note: run orca orchestration worker-start after review\'', deny: null },
    { cmd: 'rg -n "node --test|cargo test|orca orchestration worker-start" docs/', deny: null },
    { cmd: 'grep -rn "just verify" skills/', deny: null },
    // Denied: real restricted dispatch & heavy build commands
    { cmd: 'orca orchestration worker-start --task t2', deny: /硬交接阈值/ },
    { cmd: 'node --test test/retro-score.test.mjs', deny: /重型/ },
    { cmd: 'cargo test --workspace', deny: /重型/ }
  ]

  for (const agy of [false, true]) {
    for (const { cmd, deny } of cases) {
      const event = agy
        ? { hookEventName: 'PreToolUse', cwd: dir, transcriptPath: transcript, toolCall: { name: 'run_command', args: { CommandLine: cmd } } }
        : { hook_event_name: 'PreToolUse', cwd: dir, transcript_path: transcript, tool_name: 'Bash', tool_input: { command: cmd } }
      const res = evaluateCoordinatorPreToolUse(event, { cwd: dir, sessionId: 'p13-coord', meta: { role: 'coordinator' }, dryRun: true })
      if (!deny) {
        assert.equal(agy ? res.decision : res.hookSpecificOutput?.permissionDecision, undefined, `${agy ? 'Agy' : 'Codex'} allow: ${cmd}`)
      } else {
        assert.equal(agy ? res.decision : res.hookSpecificOutput?.permissionDecision, 'deny', `${agy ? 'Agy' : 'Codex'} deny: ${cmd}`)
        assert.match(agy ? res.reason : res.hookSpecificOutput.permissionDecisionReason, deny, `${agy ? 'Agy' : 'Codex'} reason: ${cmd}`)
      }
    }
  }
})
