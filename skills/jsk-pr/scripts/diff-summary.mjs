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

function resolveCommit(cwd, ref) {
  return git(cwd, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim()
}

function changedFiles(cwd, start, end) {
  const raw = git(cwd, 'diff', '--name-only', '--no-renames', '-z', start, end, '--')
  return raw.split('\0').filter(Boolean)
}

function fileList(paths) {
  if (!paths.length) return '无'
  const head = paths.slice(0, 12).map(p => `\`${p}\``).join('、')
  return paths.length <= 12 ? head : `${head} …另有 ${paths.length - 12} 项`
}

function defaultBase(cwd) {
  for (const ref of ['origin/main', 'main', 'origin/master', 'master']) {
    if (spawnSync('git', ['rev-parse', '--verify', '--quiet', ref + '^{commit}'], { cwd }).status === 0) return ref
  }
  throw new Error('找不到默认基线分支，请通过 --base <ref> 指定')
}

const typeOrder = ['源码', '测试', '文档', 'CI与运维', '配置']

function classifyType(file) {
  if (/^(?:test|tests)\/|(?:^|\/)__tests__\/|\.(?:test|spec)\.[a-z0-9]+$/i.test(file)) return '测试'
  if (/^docs\/|\.(?:md|mdx)$|(?:^|\/)(?:README|CHANGELOG|AGENTS|GLOSSARY|LICENSE)(?:\.[^/]+)?$/i.test(file)) return '文档'
  if (/^(?:\.github|ops|scripts|compose|\.agents)\/|(?:^|\/)(?:justfile|Makefile|Dockerfile(?:\.[^/]+)?|\.dockerignore)$/i.test(file)) return 'CI与运维'
  if (/(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|Cargo\.(?:toml|lock)|tsconfig(?:\.[^/]+)?\.json|\.(?:gitignore|gitattributes|env(?:\.[^/]+)?))|\.(?:jsonc?|ya?ml|toml)$/i.test(file)) return '配置'
  return '源码'
}

function addTo(map, key, added, deleted, binary) {
  const row = map.get(key) || { key, files: 0, added: 0, deleted: 0, binary: 0 }
  row.files++
  row.added += added
  row.deleted += deleted
  if (binary) row.binary++
  map.set(key, row)
}

function formatTable(header, rows) {
  return [
    `| ${header} | 文件数 | 变更行 |`,
    '| --- | ---: | ---: |',
    ...rows.map(r => `| ${r.label} | ${r.files} | +${r.added} / -${r.deleted}${r.binary ? ` (${r.binary} bin)` : ''} |`)
  ]
}

export function diffSummary(cwd = process.cwd(), base, previous) {
  const target = base || defaultBase(cwd)
  const head = resolveCommit(cwd, 'HEAD')
  const tree = git(cwd, 'rev-parse', 'HEAD^{tree}').trim()
  const baseSha = resolveCommit(cwd, target)
  const dirty = git(cwd, 'status', '--porcelain').trim().length > 0
  const raw = git(cwd, 'diff', '--numstat', '-z', `${target}...HEAD`)
  const parts = raw.split('\0')
  const byDir = new Map()
  const byType = new Map()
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
    const dir = slash === -1 ? '(root)' : file.slice(0, slash + 1)
    const binary = a === '-' || d === '-'
    const added = binary ? 0 : Number(a)
    const deleted = binary ? 0 : Number(d)
    addTo(byDir, dir, added, deleted, binary)
    addTo(byType, classifyType(file), added, deleted, binary)
    totalFiles++
    totalAdded += added
    totalDeleted += deleted
    if (binary) totalBinary++
  }

  const lines = [
    `HEAD \`${head.slice(0, 12)}\` · tree \`${tree.slice(0, 12)}\` · ${dirty ? '工作树有未提交变更' : '工作树干净'}`
  ]

  if (!totalFiles) {
    lines.push(`基线 \`${target}\` (\`${baseSha.slice(0, 12)}\`) → \`HEAD\`：无文件变更`)
  } else {
    const typeRows = typeOrder.filter(t => byType.has(t)).map(t => ({ ...byType.get(t), label: t }))
    const dirRows = [...byDir.values()]
      .sort((x, y) => (y.added + y.deleted) - (x.added + x.deleted) || x.key.localeCompare(y.key))
      .map(r => ({ ...r, label: `\`${r.key}\`` }))
    lines.push(
      `基线 \`${target}\` (\`${baseSha.slice(0, 12)}\`) → \`HEAD\`：共 ${totalFiles} 个文件，+${totalAdded} / -${totalDeleted}` +
        (totalBinary ? `（含 ${totalBinary} 个二进制文件）` : ''),
      '',
      ...formatTable('类型', typeRows),
      '',
      ...formatTable('区域', dirRows)
    )
  }

  if (previous) {
    const prevSha = resolveCommit(cwd, previous)
    const mergeBase = git(cwd, 'merge-base', baseSha, head).trim()
    const prevFork = git(cwd, 'merge-base', prevSha, baseSha).trim()
    const scope = new Set(changedFiles(cwd, mergeBase, head))
    const prevScope = changedFiles(cwd, prevFork, prevSha)
    const candidateAll = new Set([...scope, ...prevScope])
    const delta = changedFiles(cwd, prevSha, head)
    const upstream = changedFiles(cwd, prevFork, baseSha)
    const overlap = upstream.filter(f => candidateAll.has(f))
    lines.push(
      '',
      `上审 \`${prevSha.slice(0, 12)}\` → \`HEAD\` 增量（${delta.length}）：${fileList(delta)}`,
      `基线主线变动（${upstream.length}）与候选交集（${overlap.length}）：${fileList(overlap)}`
    )
  }

  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const { values } = parseArgs({
      options: { base: { type: 'string' }, previous: { type: 'string' }, root: { type: 'string' } }
    })
    console.log(diffSummary(values.root || process.cwd(), values.base, values.previous))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
