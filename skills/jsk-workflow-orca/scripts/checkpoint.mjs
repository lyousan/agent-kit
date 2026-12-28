#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const FIELDS = ['范围', '约束', '派工', '候选', '验收', '审查', '阻塞', '裁决', '下一步']
export const PROGRESS_COLUMNS = ['Wave', '状态', '负责人 / 分支 / SHA', 'PR / 审查 / CI / 联验', '合并提交', '阻塞与下一步']

const FLAG_TO_COLUMN = [
  ['status', '状态'],
  ['owner', '负责人 / 分支 / SHA'],
  ['evidence', 'PR / 审查 / CI / 联验'],
  ['merge', '合并提交'],
  ['next', '阻塞与下一步']
]
const SECRET_RE = /bearer\s+|gh[pousr]_|github_pat_|:\/\/[^/\s]+@|(?:password|token|secret|api[_-]?key)\s*[:=]/i
const TRANSIENT_RE = /unexpected eof|\beof\b|connection reset|broken pipe|timed? ?out|tls handshake|http 50[0234]|bad gateway|service unavailable|gateway timeout/i
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export const normalizeBody = text => String(text || '').replaceAll('\r\n', '\n')
export const redact = value => (SECRET_RE.test(value) ? '[敏感字段已隐藏]' : value)

export function commentRevision(comment) {
  const hash = createHash('sha256').update(normalizeBody(comment.body)).digest('hex').slice(0, 16)
  return `${comment.id}-${hash}`
}

export function repoFromUrl(url) {
  const m = String(url || '').trim().match(/github\.com[:/]([a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+?)(?:\.git)?$/i)
  return m ? m[1] : null
}

function detectRepo(cwd, explicit) {
  if (explicit) {
    if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(explicit)) throw new Error(`无效仓库名: ${explicit}`)
    return explicit
  }
  const res = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' })
  const repo = res.status === 0 && repoFromUrl(res.stdout)
  if (!repo) throw new Error('无法从 origin 推断 GitHub 仓库，请传入 --repo owner/repo')
  return repo
}

function markerSet(repo) {
  const name = repo.split('/')[1]
  return {
    impl: [`<!-- jsk-implement -->`, `<!-- ${name}-implement -->`],
    plan: [`<!-- jsk-wave-plan -->`, `<!-- ${name}-wave-plan -->`],
    progressStart: [`<!-- jsk-wave-progress:start -->`, `<!-- ${name}-wave-progress:start -->`],
    progressEnd: [`<!-- jsk-wave-progress:end -->`, `<!-- ${name}-wave-progress:end -->`]
  }
}

function gh(path, { method = 'GET', body, paginate = false } = {}) {
  const args = ['api', path, '--method', method]
  if (paginate) args.push('--paginate', '--slurp')
  const input = body === undefined ? undefined : JSON.stringify({ body })
  if (input !== undefined) args.push('--input', '-')
  const delays = method === 'GET' ? [500, 1500] : []

  for (let i = 0; ; i++) {
    const res = spawnSync('gh', args, { input, encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024 })
    if (res.status === 0) {
      const parsed = JSON.parse(res.stdout)
      return paginate ? parsed.flat() : parsed
    }
    const detail = (res.stderr || res.error?.message || `gh exit ${res.status}`).trim()
    if (i < delays.length && (res.error?.code === 'ETIMEDOUT' || TRANSIENT_RE.test(detail))) {
      sleep(delays[i])
      continue
    }
    throw new Error(detail)
  }
}

function listComments(repo, issue) {
  return gh(`repos/${repo}/issues/${issue}/comments?per_page=100`, { paginate: true })
}

function readMarked(repo, issue, markers, label, commentId) {
  const comments = listComments(repo, issue)
  if (commentId) {
    const hit = comments.find(c => String(c.id) === String(commentId))
    if (!hit) throw new Error(`#${issue} 中未找到评论 ${commentId}`)
    if (!markers.some(m => normalizeBody(hit.body).startsWith(m))) {
      throw new Error(`评论 ${commentId} 缺少 ${label} 标记，拒绝更新`)
    }
    return { revision: commentRevision(hit), comment: hit }
  }
  const matches = comments.filter(c => markers.some(m => normalizeBody(c.body).startsWith(m)))
  if (matches.length > 1) throw new Error(`存在多个 ${label} 评论，请先核对或传 --comment-id`)
  if (!matches.length) return { revision: 'new', comment: null }
  return { revision: commentRevision(matches[0]), comment: matches[0] }
}

function writeVerified(repo, issue, expected, body, reader, { createAllowed = true } = {}) {
  const normalized = normalizeBody(body)
  const before = reader()
  if (before.comment && normalizeBody(before.comment.body) === normalized) return before
  if (before.revision !== expected) throw new Error('评论版本已变化，请先重读核对人工编辑与在途任务')
  if (!before.comment && !createAllowed) throw new Error('目标评论不存在，无法更新')

  const path = before.comment
    ? `repos/${repo}/issues/comments/${before.comment.id}`
    : `repos/${repo}/issues/${issue}/comments`
  const method = before.comment ? 'PATCH' : 'POST'
  let writeErr = null
  try {
    gh(path, { method, body: normalized })
  } catch (err) {
    writeErr = err
    console.error(`写入响应异常，正在回读核实: ${err.message}`)
  }
  const after = reader()
  if (!after.comment || normalizeBody(after.comment.body) !== normalized) {
    throw new Error(`回读不一致，请先重读核对现场，禁止盲目重发${writeErr ? `（${writeErr.message}）` : ''}`)
  }
  return after
}

export function parseSnapshotFields(body) {
  const values = {}
  for (const line of normalizeBody(body).split('\n')) {
    const m = line.match(/^- ([^：:]+)[：:]\s*(.+)$/)
    if (!m || !FIELDS.includes(m[1])) continue
    if (Object.hasOwn(values, m[1])) throw new Error(`执行评论存在重复字段: ${m[1]}`)
    values[m[1]] = redact(m[2])
  }
  return values
}

export function buildSnapshotBody(issue, draft, marker = '<!-- jsk-implement -->') {
  const lines = normalizeBody(draft).split('\n').map(l => l.trim()).filter(Boolean)
  const valid = lines.length === FIELDS.length &&
    FIELDS.every((f, idx) => lines[idx].startsWith(`- ${f}：`) && lines[idx].slice(f.length + 3).trim().length > 0)
  if (!valid) throw new Error(`草稿须按顺序逐行填写全部 9 个字段：${FIELDS.join('、')}`)
  for (const line of lines) {
    if (redact(line) !== line) throw new Error('草稿包含疑似敏感凭据，请脱敏后再写入')
  }
  return `${marker}\n## 执行状态 · #${issue}\n\n${lines.join('\n')}`
}

export function patchSnapshotBody(body, updates) {
  const fields = parseSnapshotFields(body)
  let next = normalizeBody(body)
  const applied = {}
  for (const item of updates) {
    const idx = item.indexOf('=')
    const field = idx > 0 ? item.slice(0, idx) : ''
    const value = idx > 0 ? item.slice(idx + 1).trim() : ''
    if (!Object.hasOwn(fields, field) || Object.hasOwn(applied, field) || !value || /[\r\n]/.test(value)) {
      throw new Error(`更新项格式错误或字段不存在: ${item}`)
    }
    if (redact(value) !== value || fields[field] === '[敏感字段已隐藏]') {
      throw new Error(`字段「${field}」含敏感内容，请先人工核对`)
    }
    applied[field] = value
    next = next.replace(new RegExp(`^- ${field}[：:] *.+$`, 'm'), () => `- ${field}：${value}`)
  }
  return { body: next, applied }
}

function parseTableRow(line) {
  const s = line.trim()
  if (!s.startsWith('|') || !s.endsWith('|')) return null
  const cells = s.slice(1, -1).split(/(?<!\\)\|/).map(c => c.trim())
  return cells.length >= 2 ? cells : null
}

export function updatePlanRow(body, wave, updates, repoName = null) {
  const waveKey = String(wave || '').trim()
  if (!waveKey) throw new Error('Wave 编号不能为空')
  const entries = Object.entries(updates)
  if (!entries.length) throw new Error('至少指定一个待更新列（--status/--owner/--evidence/--merge/--next）')

  const cleaned = {}
  for (const [col, val] of entries) {
    if (!PROGRESS_COLUMNS.slice(1).includes(col)) throw new Error(`未知进度列: ${col}`)
    if (/[\r\n]/.test(val) || /(?<!\\)\|/.test(val)) throw new Error(`列「${col}」不能含换行或未转义竖线 |`)
    const trimmed = val.trim()
    if (!trimmed) throw new Error(`列「${col}」的值不能为空`)
    cleaned[col] = trimmed
  }

  const normalized = normalizeBody(body)
  const trailing = normalized.endsWith('\n')
  const lines = normalized.split('\n')
  if (trailing) lines.pop()

  const starts = lines.flatMap((l, i) => {
    const m = l.trim().match(/^<!-- ([a-zA-Z0-9_.-]+)-wave-progress:start -->$/)
    return m && (!repoName || m[1] === 'jsk' || m[1] === repoName) ? [{ i, name: m[1] }] : []
  })
  const ends = lines.flatMap((l, i) => {
    const m = l.trim().match(/^<!-- ([a-zA-Z0-9_.-]+)-wave-progress:end -->$/)
    return m && (!repoName || m[1] === 'jsk' || m[1] === repoName) ? [{ i, name: m[1] }] : []
  })

  let regionStart, regionEnd
  if (starts.length || ends.length) {
    if (starts.length !== 1 || ends.length !== 1 || starts[0].name !== ends[0].name || starts[0].i >= ends[0].i) {
      throw new Error('进度区域锚点不完整、前缀不一致、顺序错误或重复')
    }
    regionStart = starts[0].i + 1
    regionEnd = ends[0].i
  } else {
    const headings = lines.flatMap((l, i) => (/^###\s+进度与证据\s*$/.test(l.trim()) ? [i] : []))
    if (headings.length !== 1) throw new Error('未找到唯一的进度锚点或「### 进度与证据」章节')
    regionStart = headings[0] + 1
    const nextHeading = lines.findIndex((l, i) => i >= regionStart && /^#{1,3}\s+/.test(l.trim()))
    regionEnd = nextHeading === -1 ? lines.length : nextHeading
  }

  const tables = []
  for (let i = regionStart; i < regionEnd; i++) {
    if (parseTableRow(lines[i])) {
      const start = i
      while (i < regionEnd && parseTableRow(lines[i])) i++
      tables.push([start, i])
    }
  }
  if (tables.length !== 1) throw new Error(`进度区域内须有且仅有 1 张表（实际 ${tables.length} 张）`)

  const [tblStart, tblEnd] = tables[0]
  if (tblEnd - tblStart < 3) throw new Error('进度表缺少表头、分隔行或数据行')
  const headers = parseTableRow(lines[tblStart])
  if (JSON.stringify(headers) !== JSON.stringify(PROGRESS_COLUMNS)) {
    throw new Error(`进度表表头不匹配，期望: ${PROGRESS_COLUMNS.join(' | ')}`)
  }
  const sep = parseTableRow(lines[tblStart + 1])
  if (!sep || sep.length !== PROGRESS_COLUMNS.length || !sep.every(c => /^:?-{3,}:?$/.test(c))) {
    throw new Error('进度表分隔行格式无效')
  }

  const matches = []
  for (let i = tblStart + 2; i < tblEnd; i++) {
    const cells = parseTableRow(lines[i])
    if (!cells || cells.length !== PROGRESS_COLUMNS.length) throw new Error(`第 ${i + 1} 行列数与表头不一致`)
    if (cells[0] === waveKey) matches.push([i, cells])
  }
  if (matches.length !== 1) throw new Error(`进度表中须存在唯一 Wave ${waveKey} 行（实际 ${matches.length} 行）`)

  const [targetIdx, oldCells] = matches[0]
  const newCells = [...oldCells]
  for (const [col, val] of Object.entries(cleaned)) newCells[headers.indexOf(col)] = val
  const beforeLine = lines[targetIdx]
  const afterLine = '| ' + newCells.join(' | ') + ' |'
  lines[targetIdx] = afterLine

  return {
    body: lines.join('\n') + (trailing ? '\n' : ''),
    wave: waveKey,
    line: targetIdx + 1,
    before: beforeLine,
    after: afterLine,
    changed: beforeLine !== afterLine
  }
}

function requireIssue(val) {
  if (!/^[1-9]\d*$/.test(String(val || ''))) throw new Error(`请输入正整数 Issue 编号: ${val || '(空)'}`)
  return String(val)
}

function showRowPreview(info, revision) {
  return [
    revision && `revision ${revision}`,
    `[preview] Wave ${info.wave} (line ${info.line}, changed=${info.changed})`,
    `- ${info.before}`,
    `+ ${info.after}`
  ].filter(Boolean).join('\n')
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log([
      'checkpoint.mjs <summary|save|patch|row> [options]',
      '  summary <issue> [--repo owner/repo]',
      '  save    <issue> <revision|new> <draftFile|-> [--repo owner/repo]',
      '  patch   <issue> <revision> 字段=值... [--apply] [--repo owner/repo]',
      '  row     (--issue N | --input FILE) --wave W [--status ...] [--owner ...] [--evidence ...] [--merge ...] [--next ...] [--revision REV --apply] [--output FILE] [--repo owner/repo]'
    ].join('\n'))
    return
  }

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      repo: { type: 'string' }, root: { type: 'string' }, apply: { type: 'boolean' },
      issue: { type: 'string' }, input: { type: 'string' }, output: { type: 'string' },
      'comment-id': { type: 'string' }, wave: { type: 'string' }, revision: { type: 'string' },
      status: { type: 'string' }, owner: { type: 'string' }, evidence: { type: 'string' },
      merge: { type: 'string' }, next: { type: 'string' }
    }
  })
  const cwd = values.root || process.cwd()

  if (cmd === 'summary') {
    const issue = requireIssue(positionals[0])
    const repo = detectRepo(cwd, values.repo)
    const { revision, comment } = readMarked(repo, issue, markerSet(repo).impl, '执行快照')
    console.log(`revision ${revision}`)
    if (comment) console.log(comment.html_url)
    const fields = comment ? parseSnapshotFields(comment.body) : {}
    for (const f of FIELDS) {
      const v = fields[f] || '待核'
      console.log(`${f}：${v.length <= 220 ? v : v.slice(0, 220) + '…（详见原评论）'}`)
    }
    return
  }

  if (cmd === 'save') {
    const issue = requireIssue(positionals[0])
    const expected = positionals[1]
    const draftArg = positionals[2]
    if (!expected || !draftArg) throw new Error('用法: checkpoint.mjs save <issue> <revision|new> <draftFile|->')
    const repo = detectRepo(cwd, values.repo)
    const markers = markerSet(repo).impl
    const reader = () => readMarked(repo, issue, markers, '执行快照')
    const existing = reader().comment
    const marker = existing ? markers.find(m => normalizeBody(existing.body).startsWith(m)) : markers[0]
    const draft = draftArg === '-' ? readFileSync(0, 'utf8') : readFileSync(draftArg, 'utf8')
    const body = buildSnapshotBody(issue, draft, marker)
    const res = writeVerified(repo, issue, expected, body, reader, { createAllowed: true })
    console.log(`revision ${res.revision}\n${res.comment.html_url}`)
    return
  }

  if (cmd === 'patch') {
    const issue = requireIssue(positionals[0])
    const expected = positionals[1]
    const updates = positionals.slice(2)
    if (!expected || !updates.length) throw new Error('用法: checkpoint.mjs patch <issue> <revision> 字段=值... [--apply]')
    const repo = detectRepo(cwd, values.repo)
    const markers = markerSet(repo).impl
    const reader = () => readMarked(repo, issue, markers, '执行快照')
    const current = reader()
    if (!current.comment || current.revision !== expected) throw new Error('执行评论不存在或版本已变化，请先 summary')
    const { body, applied } = patchSnapshotBody(current.comment.body, updates)
    if (!values.apply) {
      console.log(`preview ${current.revision} ${JSON.stringify(applied)}`)
      return
    }
    const res = writeVerified(repo, issue, expected, body, reader, { createAllowed: false })
    console.log(`revision ${res.revision}\n${res.comment.html_url}`)
    return
  }

  if (cmd === 'row') {
    const updates = Object.fromEntries(FLAG_TO_COLUMN.filter(([k]) => values[k] !== undefined).map(([k, col]) => [col, values[k]]))
    if (values.input) {
      if (values.apply) throw new Error('--input 为纯本地模式，不能与 --apply 同时使用')
      const repoName = values.repo ? values.repo.split('/')[1] : null
      const info = updatePlanRow(readFileSync(values.input, 'utf8'), values.wave, updates, repoName)
      if (values.output) writeFileSync(values.output, info.body, 'utf8')
      console.log(showRowPreview(info))
      return
    }
    const issue = requireIssue(values.issue)
    if (values.apply && !values.revision) throw new Error('--apply 必须提供 --revision')
    const repo = detectRepo(cwd, values.repo)
    const markers = markerSet(repo).plan
    const reader = () => readMarked(repo, issue, markers, 'Wave 计划', values['comment-id'])
    const current = reader()
    if (!current.comment) throw new Error(`#${issue} 中未找到 Wave 计划评论`)
    if (values.apply && current.revision !== values.revision) throw new Error('计划版本已变化，请重新预览核对人工编辑')
    const info = updatePlanRow(current.comment.body, values.wave, updates, repo.split('/')[1])
    if (values.output) writeFileSync(values.output, info.body, 'utf8')
    if (!values.apply) {
      console.log(showRowPreview(info, current.revision))
      return
    }
    const res = writeVerified(repo, issue, values.revision, info.body, reader, { createAllowed: false })
    console.log(`revision ${res.revision}\n${res.comment.html_url}\n${showRowPreview(info)}`)
    return
  }

  throw new Error(`未知子命令: ${cmd}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
