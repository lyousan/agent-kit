import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function skillVersion(text) {
  return text.match(/\bCLI\s+(\d+\.\d+\.\d+[\w.+-]*)/)?.[1]
}

export function locate(directory, text, source = directory) {
  const required = skillVersion(text)
  if (existsSync(join(source, 'scripts/kit.mjs')) && existsSync(join(source, 'jsk.mjs'))) {
    return {entry: join(directory, 'jsk.mjs'), required}
  }
  const root = resolve(existsSync(directory) ? realpathSync(directory) : directory, '../..')
  const locations = [root, resolve(root, '../node_modules/jsk'), join(homedir(), '.local/share/jsk', required || '')]
  for (const location of locations) {
    const entry = join(location, 'bin/jsk.mjs')
    const file = join(location, 'package.json')
    if (!existsSync(entry) || !existsSync(file)) continue
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    if (pkg.name === 'jsk' && required && pkg.version === required) return {entry, required}
  }
  return {required}
}
