import { spawnSync } from 'node:child_process'
import { check, digest } from './project.mjs'
import { loadTasks } from './frontier.mjs'
import { prose } from './rules.mjs'
import { columns, fields } from './wave.mjs'

function updates(args, names) {
  const selected = new Map()
  for (const input of args.set || []) {
    const index = input.indexOf('=')
    const name = input.slice(0, index)
    const value = input.slice(index + 1).trim()
    check(index > 0 && names.includes(name) && !selected.has(name) && value &&
      !/[\n\r\0]|<!--|-->/.test(input), 'INVALID_UPDATE', '核对单行字段 ' + name)
    selected.set(name, value)
  }
  check(selected.size, 'MISSING_FIELD', '请用 --set 字段=值 指定更新')
  return selected
}

function updateFields(body, args) {
  const changes = updates(args, fields)
  const seen = new Set()
  const {lines, fence} = prose(body)
  check(!fence, 'VERIFY_COMMENT', '请核实未闭合的代码块')
  const newline = body.includes('\r\n') ? '\r\n' : '\n'
  let result = ''
  let cursor = 0
  for (const line of lines) {
    const match = line[0].match(/^- ([^：:]+)[：:]\s*/)
    if (!match || !changes.has(match[1])) continue
    check(!seen.has(match[1]), 'VERIFY_COMMENT', '重复字段 ' + match[1])
    result += body.slice(cursor, line.index) + match[0] + changes.get(match[1])
    seen.add(match[1])
    cursor = line.index + line[0].length
  }
  result += body.slice(cursor)
  for (const [name, value] of changes) {
    if (!seen.has(name)) result += newline + '- ' + name + '：' + value
  }
  return result
}

function updateRow(body, row, args) {
  const parts = body.split(/(\r?\n)/)
  const index = (row.line - 1) * 2
  const cells = parts[index].split(/(?<!\\)\|/)
  check(cells.length === columns.length + 2 && cells[1].trim() === row.id, 'VERIFY_WAVE', '请核对原行')
  for (const [name, value] of updates(args, columns.slice(1))) {
    check(!/(?<!\\)\||\\$/.test(value), 'INVALID_UPDATE', '请转义表格竖线')
    const column = columns.indexOf(name) + 1
    const old = cells[column]
    cells[column] = old.trim() ? old.replace(old.trim(), () => value) : ' ' + value + ' '
  }
  parts[index] = cells.join('|')
  return parts.join('')
}

function read(project, run) {
  const {file, only, wave} = run.task
  return loadTasks(project, file, only, {wave, continuing: true, refresh: true})
}

// Bind every other comment, child and dependency. GitHub changes updated_at on a comment write.
function surrounding(graph, kind) {
  const [parent, ...dependencies] = graph.snapshot.issues
  const {updated, version, comments, pulls, ...rest} = parent
  const others = comments.filter(comment => comment.kind !== kind)
  return digest(JSON.stringify([rest, others, dependencies.map(issue => issue.version)]))
}

export function planGithub(project, run, args) {
  const {kind, revision} = args
  check(run.task.wave && ['wave-plan', 'implement'].includes(kind), 'INVALID_SCOPE', '仅支持当前父票的执行评论或计划')
  const graph = read(project, run)
  check(graph.task.version === run.task.version, 'TASK_CHANGED', '请核对父票与当前授权')
  const parent = graph.snapshot.issues[0]
  const matches = parent.comments.filter(comment => comment.kind === kind)
  const previous = matches[0]
  const create = !previous && kind === 'implement' && revision === 'new'
  check(create || (matches.length === 1 && previous.revision === revision), 'VERIFY_COMMENT', '核对唯一标记及评论版本')
  const wave = graph.snapshot.wave
  check(!wave.pending.some(item => /重复字段|标记冲突|重复执行评论/.test(item)), 'VERIFY_COMMENT', '请核实重复字段或标记')
  const [repo, number] = parent.file.split('#')
  const initial = previous?.body ?? '<!-- ' + repo.split('/')[1] + '-implement -->'
  const row = wave.rows.find(item => item.id === run.task.wave)
  const body = kind === 'wave-plan' ? updateRow(initial, row, args) : updateFields(initial, args)
  for (const item of run.dispatches) {
    if (!item.ticket || ['closed', 'cancelled'].includes(item.state)) continue
    check(graph.tickets.find(ticket => ticket.file === item.ticket.file)?.version === item.ticket.version,
      'TASK_CHANGED', '派工票已变动 ' + item.ticket.file)
  }
  return {github: true, kind, revision, comment: previous?.id, target: parent.file, body, before: previous?.body,
    endpoint: '/repos/' + repo + '/issues/' + (create ? number + '/comments' : 'comments/' + previous.id),
    surrounding: surrounding(graph, kind), pulls: parent.pulls || {}, snapshot: graph.snapshot.revision}
}

export function observeGithub(project, run, op) {
  let graph
  try {
    graph = read(project, run)
  } catch (error) {
    if (error.code !== 'VERIFY_WAVE') throw error
    return {state: 'conflict', reason: '原 Wave 无法定位'}
  }
  const parent = graph.snapshot.issues[0]
  const matches = parent.comments.filter(comment => comment.kind === op.kind)
  const current = matches[0]
  const base = {snapshot: graph.snapshot.revision, revision: current?.revision}
  if (matches.length > 1 || (op.comment && current?.id !== op.comment) ||
      surrounding(graph, op.kind) !== op.surrounding ||
      Object.entries(op.pulls).some(([id, pull]) => parent.pulls?.[id] &&
        JSON.stringify(parent.pulls[id]) !== JSON.stringify(pull))) {
    return {...base, state: 'conflict', reason: '其他评论、票据或候选已变化'}
  }
  if (current && current.body.replaceAll('\r\n', '\n') === op.body.replaceAll('\r\n', '\n')) {
    const versions = Object.fromEntries(graph.tickets.map(ticket => [ticket.file, ticket.version]))
    return {...base, state: 'applied', hash: current.revision, task: graph.task, versions}
  }
  if (graph.task.version === run.task.version && current?.body === op.before) return {...base, state: 'unchanged'}
  return {...base, state: 'conflict', reason: '目标评论与预期不符'}
}

export function writeGithub(op) {
  // Even a successful CLI exit needs independent verification against the complete parent snapshot.
  spawnSync('gh', ['api', '--hostname', 'github.com', '--method', op.comment ? 'PATCH' : 'POST',
    op.endpoint, '--input', '-'], {input: JSON.stringify({body: op.body}), encoding: 'utf8', timeout: 30000})
}
