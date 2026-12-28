// Exercise the Runtime's internal grants, including stale generations and
// exact receipt replay. The distributed CLI only accepts session-based input.
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { projectAt } from '../skills/jsk-swarm/scripts/project.mjs'
import { runtime } from '../skills/jsk-swarm/scripts/runtime.mjs'

// Child processes in a plain test shell share one fixture session.
process.env.JSK_SESSION_ID ??= 'runtime-test'
const [verb, ...args] = process.argv.slice(2)
const command = ['checkpoint', 'control', 'review', 'handoff', 'publication'].includes(verb)
  ? verb + ' ' + args.shift() : verb
const internal = ['accept', 'resume', 'handoff claim', 'handoff prepare', 'control pause', 'control cancel',
  'control resume'].includes(command) || args.some(a => ['--binding', '--claim', '--invite'].includes(a))
if (!internal || !args.includes('--json')) {
  await import('../bin/jsk.mjs')
} else {
  const options = {}
  for (const name of ['stopped', 'fact', 'isolated', 'refresh', 'retry', 'yes', 'publish', 'json']) {
    options[name] = {type: 'boolean'}
  }
  for (const name of ['write', 'writer', 'file', 'set']) options[name] = {type: 'string', multiple: true}
  for (const flag of args.filter(a => a.startsWith('--'))) options[flag.slice(2)] ??= {type: 'string'}
  const {values} = parseArgs({args, options})
  try {
    if (values.report === '-') values.report = readFileSync(0, 'utf8')
    const project = projectAt(values.root)
    console.log(JSON.stringify({schemaVersion: 1, ...runtime(command, project, values)}))
  } catch (error) {
    console.error(error.code, error.message)
    console.log(JSON.stringify({schemaVersion: 1, error: error.code, message: error.message, ...error.details}))
    process.exitCode = 1
  }
}
