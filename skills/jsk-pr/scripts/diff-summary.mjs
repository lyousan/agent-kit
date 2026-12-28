#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (res.status !== 0) throw new Error((res.stderr || res.error?.message || 'git failed').trim())
  return res.stdout
}

function defaultBase(cwd) {
  for (const ref of ['origin/main', 'main', 'origin/master', 'master']) {
    if (spawnSync('git', ['rev-parse', '--verify', '--quiet', ref + '^{commit}'], { cwd }).status === 0) return ref
  }
  throw new Error('找不到默认基线分支，请通过 --base <ref> 指定')
}

export function diffSummary(cwd = process.cwd(), base) {
  const target = base || defaultBase(cwd)
  const raw = git(cwd, 'diff', '--numstat', '-z', `${target}...HEAD`)
  const parts = raw.split('\0')
  const groups = new Map()
  let totalFiles = 0
  let totalAdded = 0
  let totalDeleted = 0
  let totalBinary = 0

  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (!entry) continue
    const [a, d, inlinePath] = entry.split('\t')
    // Under -z, renames emit empty inlinePath followed by old\0new\0.
    const file = inlinePath || (i += 2, parts[i])
    if (!file) continue
    const slash = file.indexOf('/')
    const group = slash === -1 ? '(root)' : file.slice(0, slash + 1)
    const binary = a === '-' || d === '-'
    const added = binary ? 0 : Number(a)
    const deleted = binary ? 0 : Number(d)
    const row = groups.get(group) || { group, files: 0, added: 0, deleted: 0, binary: 0 }
    row.files++
    row.added += added
    row.deleted += deleted
    if (binary) row.binary++
    groups.set(group, row)
    totalFiles++
    totalAdded += added
    totalDeleted += deleted
    if (binary) totalBinary++
  }

  if (!totalFiles) return `基线 \`${target}\` → \`HEAD\`：无文件变更`

  const sorted = [...groups.values()].sort((x, y) => (y.added + y.deleted) - (x.added + x.deleted) || x.group.localeCompare(y.group))
  const lines = [
    `基线 \`${target}\` → \`HEAD\`：共 ${totalFiles} 个文件，+${totalAdded} / -${totalDeleted}` + (totalBinary ? `（含 ${totalBinary} 个二进制文件）` : ''),
    '',
    '| 区域 | 文件数 | 变更行 |',
    '| --- | ---: | ---: |',
    ...sorted.map(r => `| \`${r.group}\` | ${r.files} | +${r.added} / -${r.deleted}${r.binary ? ` (${r.binary} bin)` : ''} |`)
  ]
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { base: { type: 'string' }, root: { type: 'string' } } })
    console.log(diffSummary(values.root || process.cwd(), values.base))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
