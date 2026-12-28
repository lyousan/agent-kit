import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const hookPath = 'skills/jsk-workflow-orca/scripts/hook.mjs'

function runHook(input, cwd = rootDir) {
  const res = spawnSync(process.execPath, [hookPath], {
    cwd,
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8'
  })
  assert.equal(res.status, 0, res.stderr)
  return JSON.parse(res.stdout)
}

function makeTemp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsk-hook-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('Codex SessionStart reminds on compact/resume and ignores startup', t => {
  const dir = makeTemp(t)
  spawnSync('git', ['init', '-b', 'feat/demo'], { cwd: dir })

  const hit = runHook({ hook_event_name: 'SessionStart', source: 'compact', cwd: dir })
  assert.match(hit.systemMessage, /feat\/demo/)
  assert.match(hit.hookSpecificOutput.additionalContext, /AGENTS\.md/)

  assert.deepEqual(runHook({ hook_event_name: 'SessionStart', source: 'startup', cwd: dir }), {})
})

test('agy reminds on SessionStart and only after a recent CHECKPOINT on PreInvocation', t => {
  const dir = makeTemp(t)
  const transcript = join(dir, 'transcript.jsonl')

  const start = runHook({ hookEventName: 'SessionStart', cwd: dir })
  assert.match(start.injectSteps[0].systemMessage.systemMessage, /停止点/)

  writeFileSync(transcript, [
    JSON.stringify({ type: 'USER', text: 'hi' }),
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    JSON.stringify({ type: 'USER', text: 'continue' })
  ].join('\n') + '\n')
  const fresh = runHook({ hookEventName: 'PreInvocation', cwd: dir, transcriptPath: transcript })
  assert.match(fresh.injectSteps[0].systemMessage.systemMessage, /AGENTS\.md/)

  writeFileSync(transcript, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3 }),
    JSON.stringify({ type: 'USER', text: 'a' }),
    JSON.stringify({ type: 'ASSISTANT', text: 'b' }),
    JSON.stringify({ type: 'TOOL', text: 'c' })
  ].join('\n') + '\n')
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', cwd: dir, transcriptPath: transcript }), {})
})

test('Pi reminds on compact/resume and malformed stdin stays silent', () => {
  const pi = runHook({ client: 'pi', source: 'resume' })
  assert.match(pi.systemMessage, /压缩或续接/)
  assert.match(pi.additionalContext, /git status/)

  assert.deepEqual(runHook('not-json'), {})
})
