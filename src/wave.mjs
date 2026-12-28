import { prose } from './rules.mjs'

export const columns = ['Wave', '状态', '负责人 / 分支 / SHA', 'PR / 审查 / CI / 联验', '合并提交', '阻塞与下一步']
export const fields = ['范围', '约束', '派工', '候选', '验收', '审查', '阻塞', '裁决', '下一步', '停止点', '修改权', '未决']

function excerpt(value) {
  if (/bearer\s+|gh[pousr]_|github_pat_|:\/\/[^/\s]+@|(?:password|token|secret|api[_-]?key)\s*[:=]/i.test(value)) {
    return '[敏感字段已隐藏]'
  }
  return value.length > 220 ? value.slice(0, 220) + '…（详见原评论）' : value
}

function execution(comment, pending) {
  const values = {}
  const seen = new Set()
  for (const [line] of prose(comment.body).lines) {
    const match = line.match(/^- ([^：:]+)[：:]\s*(.+)$/)
    if (!match || !fields.includes(match[1])) continue
    const key = match[1]
    if (seen.has(key)) {
      delete values[key]
      pending.push('重复字段 ' + key)
    } else {
      seen.add(key)
      values[key] = excerpt(match[2])
    }
  }
  return values
}

function cells(line) {
  if (!line.startsWith('|') || !line.endsWith('|')) return
  return line.slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim())
}

// Keep original line numbers even if examples contain a second table.
export function progress(body, project, pending) {
  const normalized = body.replaceAll('\r\n', '\n')
  const visible = new Set(prose(normalized).lines.map(match => match.index))
  const lines = [...normalized.matchAll(/^.*$/gm)].map(match => visible.has(match.index) ? match[0].trim() : '')
  const markers = lines.flatMap((line, index) => {
    const marker = line.match(/^<!-- ([a-zA-Z0-9_.-]+)-wave-progress:(start|end) -->$/)
    return marker ? [{project: marker[1], side: marker[2], index}] : []
  })
  let start, end
  if (markers.length) {
    if (markers.length !== 2 || markers.some(item => item.project !== project) ||
        markers[0].side !== 'start' || markers[1].side !== 'end') {
      pending.push('进度区域标记冲突')
      return []
    }
    start = markers[0].index + 1
    end = markers[1].index
  } else {
    const headings = lines.flatMap((line, index) => /^###\s+进度与证据$/.test(line) ? [index] : [])
    if (headings.length !== 1) {
      pending.push('需要唯一的进度与证据章节')
      return []
    }
    start = headings[0] + 1
    end = lines.findIndex((line, index) => index >= start && /^#{1,3}\s/.test(line))
    if (end === -1) end = lines.length
  }
  const table = []
  for (let index = start; index < end; index++) {
    const row = cells(lines[index])
    if (row) table.push({line: index + 1, row})
  }
  if (table.length < 3 || table.some(({line, row}, index) =>
    line !== table[0].line + index || row.length !== columns.length) ||
    columns.some((title, index) => table[0].row[index] !== title) ||
    table[1].row.some(cell => !/^:?-{3,}:?$/.test(cell))) {
    pending.push('需要唯一且完整的六列进度表')
    return []
  }
  const ids = new Set()
  const rows = []
  for (const {line, row} of table.slice(2)) {
    const [id, status, owner, evidence, merge, next] = row
    if (!id || ids.has(id)) {
      pending.push('空白或重复 Wave ' + id)
      return []
    }
    ids.add(id)
    rows.push({id, line, status, owner, evidence, merge, next})
  }
  return rows
}

function links(text, repo, pending) {
  const ids = new Set()
  for (const match of text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\b/gi)) {
    if (match[1].toLowerCase() === repo) ids.add(match[2])
    else pending.push('跨仓 PR ' + match[1] + '#' + match[2])
  }
  for (const match of text.matchAll(/(?:^|[\s·，,])PR\s*#([1-9]\d*)\b/gi)) ids.add(match[1])
  return [...ids]
}

function stage(status) {
  if (/阻塞|受阻|失败|暂停|待前|待 Owner/.test(status)) return 'blocked'
  if (/未核销|待核销|待验|待核|未合并/.test(status)) return 'verify'
  if (/^(?:已合并[，,、·\s]+)?(?:#\d+[、,，\s]*)*已核销$/.test(status)) return 'delivered'
  if (/^(?:施工中|在做|进行中|实施中|审查中|返修中|开发中)/.test(status)) return 'active'
  if (/^(?:待开始|待分配|未开始)/.test(status)) return 'planned'
  return 'verify'
}

// Only historical observations. Neither a comment nor a merged PR grants authority.
export function readWave(issue) {
  const plans = issue.comments.filter(comment => comment.kind === 'wave-plan')
  const snapshots = issue.comments.filter(comment => comment.kind === 'implement')
  if (!plans.length && !snapshots.length) return
  const repo = issue.file.split('#')[0]
  const pending = []
  const sources = [...plans, ...snapshots].map(({kind, id, url, revision}) => ({kind, id, url, revision}))
  for (const comment of [...plans, ...snapshots]) {
    const markers = prose(comment.body).lines.filter(([line]) =>
      /^<!-- (?:bodapi|prismitm)-(?:implement|wave-plan) -->/.test(line.trim()))
    if (markers.length > 1) pending.push('评论标记冲突 ' + comment.id)
  }
  const conflict = pending.length > 0
  if (plans.length !== 1 && (issue.isSpec || plans.length)) pending.push('需要唯一 Wave 计划评论')
  if (snapshots.length !== 1) pending.push(snapshots.length ? '重复执行评论' : '缺少执行评论，核实当前授权和在途工作')
  const values = !conflict && snapshots.length === 1 ? execution(snapshots[0], pending) : {}
  const rows = !conflict && plans.length === 1 ? progress(plans[0].body, repo.split('/')[1], pending) : []
  const candidatePulls = links(values.候选 || '', repo, pending)
  const pullIds = new Set(candidatePulls)
  for (const row of rows) {
    row.stage = stage(row.status)
    row.pulls = links(row.evidence, repo, pending)
    for (const id of row.pulls) pullIds.add(id)
  }
  const firstUnsettled = rows.find(row => row.stage !== 'delivered')?.id ?? null
  return {file: issue.file, sources, values, rows, firstUnsettled, candidatePulls, pullIds: [...pullIds], pending}
}

function checkCandidate(text, pull, pending) {
  const candidate = text?.match(/(?:\bHEAD|当前\s*SHA|\bcandidate)\s*[:=： ]\s*([0-9a-f]{7,40})\b/i)?.[1]
  if (candidate && pull?.head && !pull.head.startsWith(candidate.toLowerCase())) {
    pending.push('PR #' + pull.number + ' 候选变化 ' + candidate + ' → ' + pull.head)
  }
}

// Some completed plans used 已合入 for every row and listed the entire PR history as the candidate.
function completedHistory(issue, wave, tickets, records) {
  if (issue.state !== 'closed' || issue.reason !== 'completed' || issue.pending.length ||
      wave.pending.length || !issue.children.length || !wave.rows.length) return false
  const complete = issue.children.every(file => {
    const child = records.get(file)
    return child?.parent === issue.file && child.reason === 'completed' && !child.pending.length &&
      tickets.some(ticket => ticket.file === file && ticket.accepted)
  })
  const ids = new Set(wave.rows.map(row => row.pulls[0]))
  return complete && ids.size === wave.rows.length && wave.candidatePulls.every(id => ids.has(id)) &&
    wave.rows.every(row => {
      const pull = issue.pulls?.[row.pulls[0]]
      return (row.status === '已合入' || row.stage === 'delivered') && row.pulls.length === 1 &&
        pull?.state === 'merged' && pull.base === 'main' && pull.inMain &&
        /^[a-f0-9]{7,40}$/i.test(row.merge) && pull.merge.startsWith(row.merge.toLowerCase())
    })
}

export function waveContext(issue, only, tickets, records) {
  const wave = readWave(issue)
  if (!wave) return
  const {pending, rows, values} = wave
  const pulls = issue.pulls || {}
  for (const id of wave.pullIds) {
    const pull = pulls[id]
    if (!pull?.head) pending.push('核对 PR #' + id)
    else if (pull.base !== 'main' || pull.state === 'closed') pending.push('核对目标分支或关闭原因 #' + id)
  }
  if (wave.candidatePulls.length === 1) checkCandidate(values.候选, pulls[wave.candidatePulls[0]], pending)
  for (const row of rows) {
    const pull = row.pulls.length === 1 && pulls[row.pulls[0]]
    if (row.pulls.length > 1) pending.push('多个 PR · Wave ' + row.id)
    if (pull) checkCandidate(row.owner, pull, pending)
    if (row.stage === 'delivered') {
      const repo = issue.file.split('#')[0]
      for (const [number] of row.status.matchAll(/#\d+/g)) {
        const ticket = tickets.find(item => item.file === repo + number)
        if (!ticket?.accepted) {
          pending.push('核对子票 ' + number + ' · Wave ' + row.id)
          row.stage = 'verify'
        }
      }
      const merge = row.merge.match(/\b[0-9a-f]{7,40}\b/i)?.[0]
      if (!merge || !pull?.inMain || !pull.merge.startsWith(merge.toLowerCase())) {
        pending.push('核对合并证据 · Wave ' + row.id)
        row.stage = 'verify'
      }
    }
  }
  if (completedHistory(issue, wave, tickets, records)) {
    for (const row of rows) row.stage = 'delivered'
    wave.firstUnsettled = null
  } else {
    if (wave.candidatePulls.length > 1) pending.push('多个候选 PR')
    for (const row of rows) {
      if (row.stage === 'verify' || (row.stage !== 'delivered' && row.pulls.some(id => pulls[id]?.state === 'merged'))) {
        pending.push('核对核销条件 · Wave ' + row.id)
      }
    }
  }
  const reviewFrom = rows.find(row => row.stage !== 'delivered')?.id ?? null
  const notes = []
  for (const {id, body, kind} of [issue, ...issue.comments]) {
    if (kind === 'implement') continue
    for (const [line] of prose(body).lines) {
      if (/(?:指令|约束|裁决|停止点|下一步|instructions?|stop)[:：]/i.test(line)) {
        notes.push({source: id ?? issue.file, text: excerpt(line)})
      }
    }
  }
  return {...wave, only, pulls, reviewFrom, notes}
}

export function showWave(wave) {
  const labels = {delivered: '已交付记录', verify: '待核实', active: '进行中', blocked: '受阻', planned: '待开始'}
  const lines = ['历史现场 ' + wave.file + (wave.only ? ' · 限定票 ' + wave.only : '')]
  for (const note of wave.notes) lines.push('核对原文 ' + note.source + ' · ' + note.text)
  if (wave.rows.length) lines.push('按计划首个未核销 ' + (wave.firstUnsettled ?? '无') +
    ' · 从 ' + (wave.reviewFrom === null ? '项目验收' : 'Wave ' + wave.reviewFrom) + ' 核对')
  for (const row of wave.rows) {
    lines.push('Wave ' + row.id + ' · ' + labels[row.stage] + ' · ' + excerpt(row.status) + ' · ' + excerpt(row.next))
    if (row.id === wave.reviewFrom) lines.push(excerpt(row.owner) + ' · ' + excerpt(row.evidence))
  }
  for (const pull of Object.values(wave.pulls)) {
    if (pull.head) lines.push(['PR #' + pull.number, pull.state, pull.base, pull.head, pull.inMain && '已在 main'].filter(Boolean).join(' · '))
  }
  for (const [field, value] of Object.entries(wave.values)) lines.push(field + ' · ' + value)
  for (const item of wave.pending) lines.push('待核实 ' + item)
  return lines.join('\n')
}
