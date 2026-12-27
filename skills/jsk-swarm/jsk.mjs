import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

// A pinned CLI must still accept pause and cancel when a Skill file is missing.
if (existsSync(new URL('../../src/kit.mjs', import.meta.url))) {
  await import('../../bin/jsk.mjs')
} else {
  const {locate} = await import('./locate.mjs')
  const directory = fileURLToPath(new URL('.', import.meta.url))
  const skill = new URL('SKILL.md', import.meta.url)
  const {entry, required} = locate(directory, existsSync(skill) ? readFileSync(skill, 'utf8') : '')
  if (entry) await import(pathToFileURL(entry))
  else {
    const message = '请提供匹配的 jsk CLI ' + (required || '') + ' 并运行 jsk doctor'
    console.error(message)
    if (process.argv.includes('--json')) console.log(JSON.stringify({schemaVersion: 1, error: 'MISSING_CLI', message}))
    process.exitCode = 1
  }
}
