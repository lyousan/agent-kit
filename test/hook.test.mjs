import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const hookPath = 'skills/jsk-workflow-orca/scripts/hook.mjs'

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

test('Codex SessionStart reminds on compact/resume, includes bound task, and ignores startup', t => {
  const dir = makeTemp(t)
  spawnSync('git', ['init', '-b', 'feat/demo'], { cwd: dir })

  const unbound = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's1', cwd: dir })
  assert.match(unbound.systemMessage, /feat\/demo/)
  assert.doesNotMatch(unbound.systemMessage, /#1238/)
  assert.match(unbound.hookSpecificOutput.additionalContext, /派工后结束回合等唤醒（禁 sleep\/轮询）/)
  assert.match(unbound.hookSpecificOutput.additionalContext, /orca skills get orchestration/)

  const bindOut = runHook(undefined, { args: ['bind', '#1238', '--root', dir], env: { CODEX_SESSION_ID: 's1' } })
  assert.match(bindOut, /已绑定 #1238/)

  const bound = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's1', cwd: dir })
  assert.match(bound.systemMessage, /#1238/)
  assert.match(bound.hookSpecificOutput.additionalContext, /#1238 执行快照/)
  assert.match(bound.hookSpecificOutput.additionalContext, /派工后结束回合等唤醒（禁 sleep\/轮询）/)
  assert.match(bound.hookSpecificOutput.additionalContext, /orca skills get orchestration/)

  // Different session stays unbound.
  const other = runHook({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's2', cwd: dir })
  assert.doesNotMatch(other.systemMessage, /#1238/)

  runHook(undefined, { args: ['unbind', '--root', dir], env: { CODEX_SESSION_ID: 's1' } })
  const afterUnbind = runHook({ hook_event_name: 'SessionStart', source: 'resume', session_id: 's1', cwd: dir })
  assert.doesNotMatch(afterUnbind.systemMessage, /#1238/)

  assert.deepEqual(runHook({ hook_event_name: 'SessionStart', source: 'startup', cwd: dir }), {})
})

test('agy reminds on SessionStart and only after a recent CHECKPOINT on PreInvocation', t => {
  const dir = makeTemp(t)
  const transcript = join(dir, 'transcript.jsonl')

  const start = runHook({ hookEventName: 'SessionStart', conversationId: 'agy-1', cwd: dir })
  assert.match(start.injectSteps[0].systemMessage.systemMessage, /停止点/)

  writeFileSync(transcript, [
    JSON.stringify({ type: 'USER', text: 'hi' }),
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    JSON.stringify({ type: 'USER', text: 'continue' })
  ].join('\n') + '\n')
  const fresh = runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-1', cwd: dir, transcriptPath: transcript })
  assert.match(fresh.injectSteps[0].systemMessage.systemMessage, /AGENTS\.md/)

  writeFileSync(transcript, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    JSON.stringify({ type: 'USER', text: 'a' }),
    JSON.stringify({ type: 'ASSISTANT', text: 'b' }),
    JSON.stringify({ type: 'TOOL', text: 'c' })
  ].join('\n') + '\n')
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'agy-1', cwd: dir, transcriptPath: transcript }), {})
})

test('Pi reminds with bound issue and malformed stdin stays silent', t => {
  const dir = makeTemp(t)
  runHook(undefined, { args: ['bind', '#99', '--root', dir], env: { PI_SESSION_ID: 'pi-1' } })
  const pi = runHook({ client: 'pi', source: 'resume', session_id: 'pi-1', cwd: dir })
  assert.equal(pi.issue, '#99')
  assert.match(pi.systemMessage, /#99/)
  assert.match(pi.additionalContext, /git status/)

  assert.deepEqual(runHook('not-json'), {})
})
