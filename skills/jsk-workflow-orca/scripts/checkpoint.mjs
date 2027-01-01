#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { bindTarget } from './hook.mjs'

export const FIELDS = ['范围', '约束', '派工', '候选', '验收', '审查', '阻塞', '裁决', '下一步']
export const PROGRESS_COLUMNS = ['Wave', '状态', '负责人 / 分支 / SHA', 'PR / 审查 / CI / 联验', '合并提交', '阻塞与下一步']
export const SUMMARY_FIELD_LIMIT = 600

const TERMINAL_WAVE_RE = /(?:已合并|已核销|已关闭|已完成|已取消|已归档|已跳过|(?:^|[\s✅⏭️\-])跳过(?:$|[\s（(·/，,]))/

const FLAG_TO_COLUMN = [
  ['status', '状态'],
  ['owner', '负责人 / 分支 / SHA'],
  ['evidence', 'PR / 审查 / CI / 联验'],
  ['merge', '合并提交'],
  ['next', '阻塞与下一步']
]
const SECRET_RE = /bearer\s+|gh[pousr]_|github_pat_|:\/\/[^/\s]+@|(?:password|token|secret|api[_-]?key)\s*[:=]/i
const TRANSIENT_RE = /unexpected eof|\beof\b|connection reset|broken pipe|timed? ?out|tls handshake|http 50[0234]|bad gateway|service unavailable|gateway timeout|stream error|http2|goaway|internal_error/i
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

export function detectRepo(cwd, explicit) {
  if (explicit) {
    if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(explicit)) throw new Error(`无效仓库名: ${explicit}`)
    return explicit
  }
  const origin = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' })
  const fromOrigin = origin.status === 0 && repoFromUrl(origin.stdout)
  if (fromOrigin) return fromOrigin

  const list = spawnSync('git', ['remote', '-v'], { cwd, encoding: 'utf8' })
  if (list.status === 0) {
    let pushFallback = null
    for (const line of list.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^\S+\s+(\S+)(?:\s+\((fetch|push)\))?$/)
      const repo = m && repoFromUrl(m[1])
      if (!repo) continue
      if (m[2] !== 'push') return repo
      if (!pushFallback) pushFallback = repo
    }
    if (pushFallback) return pushFallback
  }
  throw new Error('无法从 git remote 推断 GitHub 仓库，请传入 --repo owner/repo')
}

function markerSet(repo) {
  const name = repo.split('/')[1]
  return {
    impl: [`<!-- jsk-implement -->`, `<!-- ${name}-implement -->`],
    plan: [`<!-- jsk-wave-plan -->`, `<!-- ${name}-wave-plan -->`],
    progressStart: [`<!-- jsk-wave-progress:start -->`, `<!-- ${name}-wave-progress:start -->`],
    progressEnd: [`<!-- jsk-wave-progress:end -->`, `<!-- ${name}-wave-progress:end -->`],
    deferred: [`<!-- jsk-deferred -->`, `<!-- ${name}-deferred -->`],
    deferredStart: [`<!-- jsk-deferred:start -->`, `<!-- ${name}-deferred:start -->`],
    deferredEnd: [`<!-- jsk-deferred:end -->`, `<!-- ${name}-deferred:end -->`]
  }
}

function gh(path, { method = 'GET', body, paginate = false, http1 = false } = {}) {
  const args = ['api', path, '--method', method]
  if (paginate) args.push('--paginate', '--slurp')
  const input = body === undefined ? undefined : JSON.stringify({ body })
  if (input !== undefined) args.push('--input', '-')
  const delays = method === 'GET' ? [500, 1500] : []

  for (let i = 0; ; i++) {
    const env = http1 || (i > 0 && !process.env.GODEBUG)
      ? { ...process.env, GODEBUG: [process.env.GODEBUG, 'http2client=0'].filter(Boolean).join(',') }
      : undefined
    const res = spawnSync('gh', args, { input, encoding: 'utf8', env, timeout: 60000, maxBuffer: 16 * 1024 * 1024 })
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

function findMarkedComment(comments, markers, label, commentId, issue) {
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

function readMarked(repo, issue, markers, label, commentId) {
  return findMarkedComment(listComments(repo, issue), markers, label, commentId, issue)
}

function tryAutoBind(cwd, issue) {
  try {
    bindTarget(cwd, `#${issue}`)
  } catch {}
}

function currentSessionKey(env = process.env) {
  const sid = env.ORCA_ACP_DIRECT_MCP_AGENT === 'antigravity'
    ? (env.ANTIGRAVITY_CONVERSATION_ID || null)
    : (env.CODEX_SESSION_ID || env.CODEX_THREAD_ID || env.ANTIGRAVITY_CONVERSATION_ID ||
        env.PI_SESSION_ID || env.ORCA_AGENT_SESSION_ID || env.JSK_SESSION_ID || null)
  return sid ? createHash('sha256').update(sid).digest('hex') : null
}

function appendJskEvent(cwd, entry) {
  if (process.env.JSK_HOOK_NO_RECORD === '1') return
  try {
    const baseDir = resolve(cwd || process.cwd())
    const g = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: baseDir, encoding: 'utf8', timeout: 500 })
    const commonDir = g.status === 0 ? g.stdout.trim() || null : null
    const file = join(commonDir ? join(resolve(baseDir, commonDir), 'jsk-sessions') : join(baseDir, '.jsk', 'sessions'), 'events.jsonl')
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    try {
      if (statSync(file).size >= 2 * 1024 * 1024) renameSync(file, `${file}.1`)
    } catch {}
    const sessionKey = entry.sessionKey !== undefined ? entry.sessionKey : currentSessionKey()
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), sessionKey, ...entry }) + '\n', { mode: 0o600 })
  } catch {}
}

function writeAndRecord(cwd, action, issue, extra, fn) {
  try {
    const res = fn()
    appendJskEvent(cwd, { kind: 'checkpoint', action, issue: String(issue), ok: true, ...extra })
    return res
  } catch (err) {
    if (/变化|冲突|revision/i.test(err?.message || '')) {
      appendJskEvent(cwd, { kind: 'checkpoint', action: 'conflict', issue: String(issue), ok: false, ...extra })
    }
    throw err
  }
}

export function formatSnapshotField(field, value, { full = false, limit = SUMMARY_FIELD_LIMIT } = {}) {
  const v = value || '待核'
  if (full || v.length <= limit) return `${field}：${v}`
  return `${field}：${v.slice(0, limit)}…（详见原评论，或加 --full）`
}

function writeVerified(repo, issue, current, body, reader, rebase) {
  const before = reader()
  if (before.revision !== current.revision) {
    if (rebase && current.comment && current.comment.id === before.comment?.id) {
      const merged = rebase(before.comment.body)
      // Recheck once without another rebase. GitHub PATCH is not an atomic compare-and-swap.
      if (merged !== undefined) return writeVerified(repo, issue, before, merged, reader)
    }
    throw new Error('评论版本已变化，请先重读核对人工编辑与在途任务')
  }
  const normalized = normalizeBody(body)
  if (before.comment && normalizeBody(before.comment.body) === normalized) return before

  const path = before.comment
    ? `repos/${repo}/issues/comments/${before.comment.id}`
    : `repos/${repo}/issues/${issue}/comments`
  const method = before.comment ? 'PATCH' : 'POST'
  for (let attempt = 0; ; attempt++) {
    let writeErr
    try {
      gh(path, { method, body: normalized, http1: attempt > 0 })
    } catch (err) {
      writeErr = err
      console.error(`写入响应异常，正在回读核实: ${err.message}`)
    }
    const after = reader()
    if (after.comment && (!before.comment || before.comment.id === after.comment.id) &&
        normalizeBody(after.comment.body) === normalized) return after
    if (attempt === 0 && method === 'PATCH' && writeErr && TRANSIENT_RE.test(writeErr.message) &&
        after.revision === before.revision) continue
    throw new Error(`回读不一致，请先重读核对现场，禁止盲目重发${writeErr ? `（${writeErr.message}）` : ''}`)
  }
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

function locateProgressTable(lines, repoName = null) {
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
  return { tblStart, tblEnd, headers }
}

export function extractActiveWaveRows(planBody, repoName = null) {
  const normalized = normalizeBody(planBody)
  if (!normalized.trim()) return { found: false, total: 0, active: [], text: '' }
  const lines = normalized.split('\n')
  if (lines.at(-1) === '') lines.pop()
  let table
  try {
    table = locateProgressTable(lines, repoName)
  } catch {
    return { found: false, total: 0, active: [], text: '' }
  }
  const { tblStart, tblEnd } = table
  const rows = []
  for (let i = tblStart + 2; i < tblEnd; i++) {
    const cells = parseTableRow(lines[i])
    if (!cells || cells.length !== PROGRESS_COLUMNS.length) return { found: false, total: 0, active: [], text: '' }
    rows.push({ wave: cells[0], status: cells[1], cells, raw: lines[i] })
  }
  if (!rows.length) return { found: true, total: 0, active: [], text: '' }
  const active = rows.filter(r => !TERMINAL_WAVE_RE.test(r.status))
  if (!active.length) {
    return { found: true, total: rows.length, active: [], text: `Wave 进度：全部已收口（共 ${rows.length} 波）` }
  }
  const text = [
    `Wave 进度（活跃 ${active.length} / 共 ${rows.length} 波）：`,
    lines[tblStart],
    lines[tblStart + 1],
    ...active.map(r => redact(r.raw))
  ].join('\n')
  return { found: true, total: rows.length, active, text }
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

  const { tblStart, tblEnd, headers } = locateProgressTable(lines, repoName)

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
    row: targetIdx - tblStart - 1,
    before: beforeLine,
    after: afterLine,
    changed: beforeLine !== afterLine
  }
}

function findDeferredAnchors(lines, repoName = null) {
  const match = (re) => lines.flatMap((l, i) => {
    const m = l.trim().match(re)
    return m && (!repoName || m[1] === 'jsk' || m[1] === repoName) ? [{ i, name: m[1] }] : []
  })
  return {
    starts: match(/^<!-- ([a-zA-Z0-9_.-]+)-deferred:start -->$/),
    ends: match(/^<!-- ([a-zA-Z0-9_.-]+)-deferred:end -->$/)
  }
}

export function parseDeferredItems(body, repoName = null, { preserveWhitespace = false } = {}) {
  const normalized = normalizeBody(body)
  if (!normalized.trim()) return []
  const lines = normalized.split('\n')
  const { starts, ends } = findDeferredAnchors(lines, repoName)
  const scoped = (starts.length === 1 && ends.length === 1 && starts[0].name === ends[0].name && starts[0].i < ends[0].i)
    ? lines.slice(starts[0].i + 1, ends[0].i)
    : lines
  const items = []
  for (const rawLine of scoped) {
    const trimmed = rawLine.trim()
    const m = trimmed.match(/^- \[([ xX])\] \[([^\]]+)\]\s+(.+)$/)
    if (!m) continue
    items.push({
      checked: m[1].toLowerCase() === 'x',
      tag: redact(m[2].trim()),
      text: redact(m[3].trim()),
      raw: redact(preserveWhitespace ? rawLine : trimmed)
    })
  }
  return items
}

// A numbered selection must still refer to exactly one original entry. Only allow appends.
function deferredPrefixUnchanged(original, latest, repoName) {
  const lines = body => parseDeferredItems(body, repoName, { preserveWhitespace: true }).map(item => item.raw)
  const prev = lines(original)
  const next = lines(latest)
  return prev.every((line, i) => line === next[i]) &&
    !next.includes('[敏感字段已隐藏]') && new Set(next.map(line => line.trim())).size === next.length
}

export function appendDeferredItem(body, opts = {}) {
  const {
    issue,
    source,
    kind = 'Should fix',
    summary,
    note = '',
    marker = '<!-- jsk-deferred -->',
    repoName = null
  } = opts
  const cleanField = (val, label, required = true) => {
    const s = String(val ?? '').trim()
    if (required && !s) throw new Error(`暂存项缺少必填字段: ${label}`)
    if (/[\r\n]/.test(s)) throw new Error(`字段「${label}」不能包含换行`)
    if (redact(s) !== s) throw new Error(`字段「${label}」含疑似敏感凭据，请脱敏后再写入`)
    return s
  }
  const cleanSource = cleanField(source, 'source')
  const cleanKind = cleanField(kind, 'kind')
  const cleanSummary = cleanField(summary, 'summary')
  const cleanNote = cleanField(note, 'note', false)
  if (/[\]·]/.test(cleanSource) || /[\]·]/.test(cleanKind)) {
    throw new Error('字段「source」与「kind」不能包含 ] 或 ·')
  }

  const tag = `${cleanSource} · ${cleanKind}`
  const text = `${cleanSummary}${cleanNote ? `（${cleanNote}）` : ''}`
  const line = `- [ ] [${tag}] ${text}`

  const normalized = normalizeBody(body)
  if (!normalized.trim()) {
    const heading = issue ? ` · #${issue}` : ''
    const nextBody = [
      marker,
      `## 非阻塞项与过程优化暂存${heading}`,
      '',
      '> 执行中暂存的 `Should fix`、`Optional`、过程优化与后置决策；全部子票与阻塞合入后统一整理规划，决定丢弃、沉淀文档或新开低优先级附属清单票。',
      '',
      '<!-- jsk-deferred:start -->',
      line,
      '<!-- jsk-deferred:end -->'
    ].join('\n')
    return { body: nextBody, line, changed: true }
  }

  const trailing = normalized.endsWith('\n')
  const lines = normalized.split('\n')
  if (trailing) lines.pop()
  const { starts, ends } = findDeferredAnchors(lines, repoName)
  const hasAnyAnchor = starts.length > 0 || ends.length > 0
  if (hasAnyAnchor) {
    if (starts.length !== 1 || ends.length !== 1 || starts[0].name !== ends[0].name || starts[0].i >= ends[0].i) {
      throw new Error('非阻塞暂存锚点不完整、前缀不一致、顺序错误或重复')
    }
  }

  const existing = parseDeferredItems(normalized, repoName)
  const isDuplicate = existing.some(
    item =>
      item.tag === tag &&
      (item.text === text ||
        item.text === cleanSummary ||
        item.text.startsWith(`${cleanSummary}（`) ||
        item.text.startsWith(`${cleanSummary}(`))
  )
  if (isDuplicate) return { body: normalized, line, changed: false }

  if (hasAnyAnchor) {
    lines.splice(ends[0].i, 0, line)
    return { body: lines.join('\n') + (trailing ? '\n' : ''), line, changed: true }
  }

  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  lines.push(
    '',
    '### 非阻塞项与过程优化暂存',
    '',
    '<!-- jsk-deferred:start -->',
    line,
    '<!-- jsk-deferred:end -->'
  )
  return { body: lines.join('\n') + (trailing ? '\n' : ''), line, changed: true }
}

export function resolveDeferredItem(body, { match, disposition, repoName = null } = {}) {
  const cleanMatch = String(match ?? '').trim()
  if (!cleanMatch || /[\r\n]/.test(cleanMatch)) throw new Error('字段「match」必须为非空单行序号或唯一子串')
  const cleanDisp = String(disposition ?? '').trim()
  if (!cleanDisp) throw new Error('暂存项缺少必填字段: disposition')
  if (/[\r\n]/.test(cleanDisp)) throw new Error('字段「disposition」不能包含换行')
  if (redact(cleanDisp) !== cleanDisp) throw new Error('字段「disposition」含疑似敏感凭据，请脱敏后再写入')

  const normalized = normalizeBody(body)
  if (!normalized.trim()) throw new Error('暂存清单为空，未找到匹配条目')
  const trailing = normalized.endsWith('\n')
  const lines = normalized.split('\n')
  if (trailing) lines.pop()

  const { starts, ends } = findDeferredAnchors(lines, repoName)
  const hasAnyAnchor = starts.length > 0 || ends.length > 0
  let scopeStart = 0
  let scopeEnd = lines.length
  if (hasAnyAnchor) {
    if (starts.length !== 1 || ends.length !== 1 || starts[0].name !== ends[0].name || starts[0].i >= ends[0].i) {
      throw new Error('非阻塞暂存锚点不完整、前缀不一致、顺序错误或重复')
    }
    scopeStart = starts[0].i + 1
    scopeEnd = ends[0].i
  }

  const entries = []
  for (let i = scopeStart; i < scopeEnd; i++) {
    const trimmed = lines[i].trim()
    const m = trimmed.match(/^- \[([ xX])\] \[([^\]]+)\]\s+(.+)$/)
    if (!m) continue
    entries.push({
      index: entries.length + 1,
      lineIdx: i,
      checked: m[1].toLowerCase() === 'x',
      tag: m[2].trim(),
      text: m[3].trim(),
      trimmed
    })
  }
  if (!entries.length) throw new Error('暂存清单为空，未找到匹配条目')

  let target = null
  if (/^[1-9]\d*$/.test(cleanMatch)) {
    const idx = Number(cleanMatch)
    if (idx > entries.length) throw new Error(`未找到序号 ${idx}（共 ${entries.length} 项）`)
    target = entries[idx - 1]
  } else {
    const exact = entries.filter(e => e.text === cleanMatch || e.trimmed === cleanMatch || `[${e.tag}] ${e.text}` === cleanMatch)
    const hits = exact.length ? exact : entries.filter(e => e.trimmed.includes(cleanMatch))
    if (!hits.length) throw new Error(`未找到匹配「${cleanMatch}」的暂存项`)
    if (hits.length > 1) throw new Error(`匹配「${cleanMatch}」存在歧义（命中 ${hits.length} 项），请改用序号或更长子串`)
    target = hits[0]
  }

  if (target.checked) throw new Error(`第 ${target.index} 项已处置，请勿重复核销`)
  const before = lines[target.lineIdx]
  const after = before.replace(/^(\s*- )\[ \]/, '$1[x]') + ` → 处置：${cleanDisp}`
  lines[target.lineIdx] = after
  return {
    body: lines.join('\n') + (trailing ? '\n' : ''),
    before: before.trim(),
    after: after.trim(),
    index: target.index,
    changed: true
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
      'checkpoint.mjs <summary|save|patch|row|defer> [options]',
      '  summary <issue> [--full] [--repo owner/repo]',
      '  save    <issue> <revision|new> <draftFile|-> [--repo owner/repo]',
      '  patch   <issue> <revision> 字段=值... [--apply] [--repo owner/repo]',
      '  row     (--issue N | --input FILE) --wave W [--status ...] [--owner ...] [--evidence ...] [--merge ...] [--next ...] [--revision REV --apply] [--output FILE] [--repo owner/repo]',
      '  defer list    (<issue> | --issue N | --input FILE) [--comment-id ID] [--repo owner/repo]',
      '  defer add     (<issue> | --issue N | --input FILE) --source S [--kind K] --summary TEXT [--note TEXT] [--revision REV|new --apply] [--output FILE] [--comment-id ID] [--repo owner/repo]',
      '  defer resolve (<issue> | --issue N | --input FILE) --match <序号或唯一子串> --disposition TEXT [--revision REV --apply] [--output FILE] [--comment-id ID] [--repo owner/repo]'
    ].join('\n'))
    return
  }

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      repo: { type: 'string' }, root: { type: 'string' }, apply: { type: 'boolean' }, full: { type: 'boolean' },
      issue: { type: 'string' }, input: { type: 'string' }, output: { type: 'string' },
      'comment-id': { type: 'string' }, wave: { type: 'string' }, revision: { type: 'string' },
      status: { type: 'string' }, owner: { type: 'string' }, evidence: { type: 'string' },
      merge: { type: 'string' }, next: { type: 'string' },
      source: { type: 'string' }, kind: { type: 'string' }, summary: { type: 'string' }, note: { type: 'string' },
      match: { type: 'string' }, disposition: { type: 'string' }
    }
  })
  const cwd = values.root || process.cwd()

  if (cmd === 'summary') {
    const issue = requireIssue(positionals[0])
    const repo = detectRepo(cwd, values.repo)
    const repoName = repo.split('/')[1]
    const markers = markerSet(repo)
    const comments = listComments(repo, issue)
    const { revision, comment } = findMarkedComment(comments, markers.impl, '执行快照', null, issue)
    console.log(`revision ${revision}`)
    if (comment) console.log(comment.html_url)
    const fields = comment ? parseSnapshotFields(comment.body) : {}
    for (const f of FIELDS) {
      console.log(formatSnapshotField(f, fields[f], { full: values.full }))
    }
    try {
      const plan = findMarkedComment(comments, markers.plan, 'Wave 计划', null, issue)
      if (plan.comment) {
        const waveInfo = extractActiveWaveRows(plan.comment.body, repoName)
        if (waveInfo.text) console.log('\n' + waveInfo.text)
      }
    } catch (err) {
      console.log(`\nWave 进度：${err.message}`)
    }
    try {
      const deferred = findMarkedComment(comments, markers.deferred, '非阻塞暂存', null, issue)
      if (deferred.comment) {
        const items = parseDeferredItems(deferred.comment.body, repoName)
        if (items.length) {
          const resolved = items.filter(it => it.checked).length
          console.log(`\n非阻塞暂存：待整理 ${items.length - resolved} 项 / 已处置 ${resolved} 项`)
        }
      }
    } catch {}
    tryAutoBind(cwd, issue)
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
    const current = reader()
    if (current.revision !== expected) {
      appendJskEvent(cwd, { kind: 'checkpoint', action: 'conflict', issue: String(issue), ok: false })
      throw new Error('执行评论版本已变化，请先 summary')
    }
    const existing = current.comment
    const marker = existing ? markers.find(m => normalizeBody(existing.body).startsWith(m)) : markers[0]
    const draft = draftArg === '-' ? readFileSync(0, 'utf8') : readFileSync(draftArg, 'utf8')
    const body = buildSnapshotBody(issue, draft, marker)
    const res = writeAndRecord(cwd, 'save', issue, {}, () => writeVerified(repo, issue, current, body, reader))
    tryAutoBind(cwd, issue)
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
    if (!current.comment || current.revision !== expected) {
      if (values.apply) appendJskEvent(cwd, { kind: 'checkpoint', action: 'conflict', issue: String(issue), ok: false })
      throw new Error('执行评论不存在或版本已变化，请先 summary')
    }
    const { body, applied } = patchSnapshotBody(current.comment.body, updates)
    if (!values.apply) {
      tryAutoBind(cwd, issue)
      console.log(`preview ${current.revision} ${JSON.stringify(applied)}`)
      return
    }
    const res = writeAndRecord(cwd, 'patch', issue, {}, () => writeVerified(repo, issue, current, body, reader, latest => {
      for (const field of Object.keys(applied)) {
        const pattern = new RegExp(`^- ${field}[：:]`)
        const lines = text => normalizeBody(text).split('\n').filter(line => pattern.test(line))
        const prev = lines(current.comment.body)
        const next = lines(latest)
        if (prev.length !== 1 || next.length !== 1 || prev[0] !== next[0]) return
      }
      return patchSnapshotBody(latest, updates).body
    }))
    tryAutoBind(cwd, issue)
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
    if (values.apply && current.revision !== values.revision) {
      appendJskEvent(cwd, { kind: 'checkpoint', action: 'conflict', issue: String(issue), ok: false, wave: String(values.wave) })
      throw new Error('计划版本已变化，请重新预览核对人工编辑')
    }
    const update = body => updatePlanRow(body, values.wave, updates, repo.split('/')[1])
    let info = update(current.comment.body)
    if (values.output) writeFileSync(values.output, info.body, 'utf8')
    if (!values.apply) {
      tryAutoBind(cwd, issue)
      console.log(showRowPreview(info, current.revision))
      return
    }
    const res = writeAndRecord(cwd, 'row', issue, { wave: String(values.wave) }, () => writeVerified(repo, issue, current, info.body, reader, latest => {
      const next = update(latest)
      if (next.row !== info.row || next.before !== info.before) return
      info = next
      if (values.output) writeFileSync(values.output, info.body, 'utf8')
      return info.body
    }))
    tryAutoBind(cwd, issue)
    console.log(`revision ${res.revision}\n${res.comment.html_url}\n${showRowPreview(info)}`)
    return
  }

  if (cmd === 'defer') {
    const sub = positionals[0]
    if (!['list', 'add', 'resolve'].includes(sub)) throw new Error('用法: checkpoint.mjs defer <list|add|resolve> ...')
    if (values.input) {
      if (values.apply) throw new Error('--input 为纯本地模式，不能与 --apply 同时使用')
      const repoName = values.repo ? values.repo.split('/')[1] : null
      const raw = readFileSync(values.input, 'utf8')
      if (sub === 'list') {
        const items = parseDeferredItems(raw, repoName)
        console.log(`共 ${items.length} 项`)
        console.log(items.length ? items.map((it, idx) => `${idx + 1}. ${it.raw}`).join('\n') : '（暂无暂存项）')
        return
      }
      if (sub === 'resolve') {
        const info = resolveDeferredItem(raw, { match: values.match, disposition: values.disposition, repoName })
        if (values.output) writeFileSync(values.output, info.body, 'utf8')
        console.log(`[preview] defer resolve #${info.index} (changed=${info.changed})\n- ${info.before}\n+ ${info.after}`)
        return
      }
      const info = appendDeferredItem(raw, {
        issue: values.issue || null,
        source: values.source,
        kind: values.kind,
        summary: values.summary,
        note: values.note,
        repoName
      })
      if (values.output) writeFileSync(values.output, info.body, 'utf8')
      console.log(`[preview] defer (changed=${info.changed})\n+ ${info.line}`)
      return
    }
    const issue = requireIssue(values.issue || positionals[1])
    const repo = detectRepo(cwd, values.repo)
    const repoName = repo.split('/')[1]
    const markers = markerSet(repo).deferred
    const reader = () => readMarked(repo, issue, markers, '非阻塞暂存', values['comment-id'])
    if (sub === 'list') {
      const { revision, comment } = reader()
      console.log(`revision ${revision}`)
      if (comment) console.log(comment.html_url)
      const items = comment ? parseDeferredItems(comment.body, repoName) : []
      console.log(`共 ${items.length} 项`)
      console.log(items.length ? items.map((it, idx) => `${idx + 1}. ${it.raw}`).join('\n') : '（暂无暂存项）')
      return
    }
    if (sub === 'resolve') {
      if (values.apply && !values.revision) throw new Error('--apply 必须提供 --revision')
      const current = reader()
      if (!current.comment) throw new Error(`#${issue} 中未找到非阻塞暂存评论`)
      if (values.apply && current.revision !== values.revision) {
        appendJskEvent(cwd, { kind: 'checkpoint', action: 'conflict', issue: String(issue), ok: false })
        throw new Error('非阻塞暂存版本已变化，请先 defer list 核对人工编辑')
      }
      const resolve = body => resolveDeferredItem(body, { match: values.match, disposition: values.disposition, repoName })
      const info = resolve(current.comment.body)
      if (!values.apply) {
        console.log(`revision ${current.revision}\n[preview] defer resolve #${info.index} (changed=${info.changed})\n- ${info.before}\n+ ${info.after}`)
        return
      }
      const res = writeAndRecord(cwd, 'defer_resolve', issue, {}, () => writeVerified(repo, issue, current, info.body, reader, latest => {
        if (!deferredPrefixUnchanged(current.comment.body, latest, repoName)) return
        const next = resolve(latest)
        if (next.index === info.index && next.before === info.before) return next.body
      }))
      console.log(`revision ${res.revision}\n${res.comment.html_url}\n- ${info.before}\n+ ${info.after}`)
      return
    }
    if (values.apply && !values.revision) throw new Error('--apply 必须提供 --revision（首次创建传 new）')
    const current = reader()
    if (values.apply && current.revision !== values.revision) {
      appendJskEvent(cwd, { kind: 'checkpoint', action: 'conflict', issue: String(issue), ok: false })
      throw new Error('非阻塞暂存版本已变化，请先 defer list 核对人工编辑')
    }
    const marker = current.comment ? markers.find(m => normalizeBody(current.comment.body).startsWith(m)) : markers[0]
    const append = body => appendDeferredItem(body, {
      issue,
      source: values.source,
      kind: values.kind,
      summary: values.summary,
      note: values.note,
      marker,
      repoName
    })
    const info = append(current.comment?.body)
    if (!values.apply) {
      console.log(`revision ${current.revision}\n[preview] defer (changed=${info.changed})\n+ ${info.line}`)
      return
    }
    const res = writeAndRecord(cwd, 'defer_add', issue, {}, () => writeVerified(repo, issue, current, info.body, reader, latest => {
      if (!deferredPrefixUnchanged(current.comment.body, latest, repoName)) return
      const next = append(latest)
      if (next.changed && deferredPrefixUnchanged(latest, next.body, repoName)) return next.body
    }))
    console.log(`revision ${res.revision}\n${res.comment.html_url}\n+ ${info.line}`)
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
