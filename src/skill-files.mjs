import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { check } from './project.mjs'

export function inside(root, path) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function folderName(name) {
  const normalized = name.toLowerCase().normalize('NFC')
  const slug = normalized.replace(/[^a-z0-9._]+/g, '-').replace(/^[.-]+|[.-]+$/g, '')
  if (/[a-z0-9]/.test(slug)) return slug.slice(0, 255)
  const unicode = normalized.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
  check(unicode && Buffer.byteLength(unicode) <= 255, 'INVALID_NAME', name)
  return unicode
}

// Reproduce the two skills@1.11.0 lock formats without invoking its migration path.
export function folderSnapshot(directory, version = 2, fileOnly = false) {
  const root = realpathSync(directory)
  const files = []
  function collect(path, prefix, ancestors) {
    const real = realpathSync(path)
    check(inside(root, real) && !ancestors.has(real), 'UNSAFE_LINK', path)
    const visited = new Set(ancestors).add(real)
    for (const entry of readdirSync(path, {withFileTypes: true})) {
      const file = join(path, entry.name)
      const name = prefix + entry.name
      if (entry.name === '.git' || (version === 2 && entry.name === 'metadata.json')) continue
      if (fileOnly && name !== 'SKILL.md') continue
      let type = entry
      if (entry.isSymbolicLink()) {
        if (version === 1) continue
        const target = realpathSync(file)
        check(inside(root, target) && !relative(root, target).split(sep).includes('.git'), 'UNSAFE_LINK', file)
        type = lstatSync(target)
      }
      if (type.isDirectory()) {
        const ignored = version === 1 ? ['node_modules'] : ['__pycache__', '__pypackages__']
        if (!ignored.includes(entry.name)) collect(file, name + '/', visited)
      } else if (type.isFile()) files.push(name)
      else check(false, 'UNSUPPORTED_FILE', file)
    }
  }
  collect(directory, '', new Set())
  const hash = createHash('sha256')
  files.sort((a, b) => version === 1 ? a.localeCompare(b) : Buffer.compare(Buffer.from(a), Buffer.from(b)))
  for (const name of files) {
    let bytes = readFileSync(join(directory, name))
    hash.update(name.replaceAll('\\', '/'))
    if (version === 2) {
      if (!bytes.includes(0) && bytes.includes('\r\n')) {
        bytes = Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
      }
      hash.update('\0' + bytes.length + '\0')
    }
    hash.update(bytes)
  }
  return {files, computedHash: hash.digest('hex')}
}

export function skillHeader(text, path) {
  const header = text.replace(/^\uFEFF/, '').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)?.[1]
  const names = [...(header || '').matchAll(/^name:[ \t]*(.+)$/gm)]
  const name = names[0]?.[1].trim().replace(/\s+#.*$/, '').replace(/^(['"])(.*)\1$/, '$2')
  check(names.length === 1 && name && !/[\\/\0]/.test(name) && !/^[>|[\]{}]/.test(name), 'INVALID_SKILL', path)
  folderName(name)
  const requires = header.match(/^metadata:[ \t]*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+jsk-requires:[ \t]*(.+)$/m)?.[1]
  const dependencies = requires?.replace(/["']/g, '').split(',').map(s => s.trim()).filter(Boolean) || []
  return {name, dependencies, userOnly: /^disable-model-invocation:[ \t]*true\s*$/m.test(header)}
}

export function discover(directory) {
  if (existsSync(join(directory, 'SKILL.md'))) return [directory]
  const results = []
  for (const item of readdirSync(directory, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (item.isDirectory() && !['.git', 'node_modules', '.agents', '.jsk'].includes(item.name)) {
      results.push(...discover(join(directory, item.name)))
    }
  }
  return results
}
