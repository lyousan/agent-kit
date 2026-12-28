#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { check, projectAt } from './scripts/project.mjs'
import { checkVersions, showGuide } from './scripts/kit.mjs'
import { context } from './scripts/frontier.mjs'
import { showRules } from './scripts/rules.mjs'
import { bindSession, sessionId } from './scripts/session.mjs'
import { showWave } from './scripts/wave.mjs'

const report = ['message', 'candidate', 'evidence', 'todo', 'source']
const commands = {
  init: ['preset', 'skill', 'source', 'offline', 'frozen-lockfile', 'refresh', 'dry-run', 'yes', 'version', 'workflow', 'tracker', 'repo', 'ignore', 'hooks'],
  doctor: ['offline'],
  context: ['task', 'only', 'repo', 'refresh', 'wave', 'write', 'coordinate'],
  pr: ['report', 'repo', 'pull', 'refresh', 'source', 'version', 'authorize', 'yes'],
  spec: ['task', 'report', 'repo', 'parent', 'map', 'refresh', 'source', 'version', 'yes', 'all'],
  'publication reconcile': ['run', 'operation', 'refresh', 'stopped', 'evidence'],
  accept: ['delivery', 'publish', 'report', 'parent', 'map', 'run', 'dispatch', 'task', 'only', 'repo', 'refresh', 'wave', 'write', 'coordinate', 'version', 'owner', 'source', 'stop', 'constraint', 'scope', 'goal', 'verified'],
  status: ['run', 'since'],
  hook: [],
  'review prepare': ['mode', 'reason', 'dispatch', 'candidate', 'reviewer', 'writer', 'base', 'file', 'scope', 'evidence', 'unverified', 'refresh'],
  'review decide': ['review', 'finding', 'decision', 'evidence', 'source', 'cause', 'notify'],
  'review show': ['run', 'review'],
  'review record': ['review', 'source', 'report', 'refresh'],
  board: ['run', 'insighter'],
  hosts: [],
  inspect: ['run', 'dispatch'],
  reconcile: ['run', 'dispatch', 'stopped', 'evidence'],
  dispatch: ['recipient', 'step', 'tree', 'worker', 'write', 'goal', 'through', 'orca', 'task', 'version', 'refresh'],
  'handoff inspect': ['run', 'orca-run'],
  'handoff prepare': ['recipient', 'orca-run', 'run', 'through', 'to', 'source', 'evidence', 'stopped', 'isolated', 'handoff'],
  'handoff claim': ['sequence', 'run', 'handoff', 'through', 'owner', 'source'],
  'handoff confirm': ['sequence', 'run', 'handoff', 'through', 'source', 'refresh'],
  'handoff cancel': ['handoff', 'through', 'source'],
  ask: ['to', 'message'],
  answer: ['reply', 'message'],
  wait: ['step', 'after', 'through'],
  revise: ['recipient', 'worker', 'refresh', 'dispatch', 'candidate', 'evidence', 'through'],
  reassign: ['recipient', 'refresh', 'dispatch', 'worker', 'through', 'source', 'evidence', 'stopped', 'isolated'],
  close: ['dispatch', 'candidate', 'evidence'],
  withdraw: ['dispatch', 'source', 'through', 'stopped', 'isolated', 'evidence'],
  'checkpoint comment': ['source', 'message'],
  'checkpoint github': ['source', 'kind', 'revision', 'set', 'refresh', 'yes'],
  'checkpoint summary': ['run'],
  'checkpoint inspect': ['run', 'operation', 'refresh'],
  'checkpoint reconcile': ['run', 'operation', 'retry', 'attempt', 'stopped', 'evidence', 'refresh'],
  resume: ['run', 'through', 'owner', 'takeover', 'source', 'stopped', 'isolated', 'confirm', 'refresh'],
  'control pause': ['run', 'source'],
  'control resume': ['run', 'source', 'pause'],
  'control cancel': ['run', 'source'],
  progress: [...report, 'decision', 'reject', 'constraint', 'resolved', 'pending', 'settled', 'stopped', 'fact'],
  block: [...report, 'responsible', 'until'],
  complete: [...report, 'unverified', 'stopped', 'settled', 'pending']
}

if (process.argv.includes('--help') || process.argv.length === 2) {
  console.log('jsk <command> [--root DIR] [--json] [--request KEY]')
  for (const [name, fields] of Object.entries(commands)) {
    console.log('  ' + name.padEnd(16) + fields.map(key => '--' + key).join(' '))
  }
  console.log('参数用法见 skills/jsk-swarm/references/commands.md')
  process.exit(0)
}

function parse() {
  const [verb, ...args] = process.argv.slice(2)
  const command = ['control', 'checkpoint', 'handoff', 'review', 'publication'].includes(verb) ? verb + ' ' + args.shift() : verb
  check(Object.hasOwn(commands, command), 'USAGE', 'jsk ' + Object.keys(commands).join(' | '))
  const options = { json: { type: 'boolean' } }
  const request = !['init', 'doctor', 'checkpoint'].includes(verb) || ['checkpoint comment', 'checkpoint github'].includes(command)
  for (const key of ['root', ...commands[command]]) options[key] = {type: 'string'}
  if (request) options.request = {type: 'string'}
  for (const key of ['write', 'writer', 'file']) if (options[key]) options[key].multiple = true
  if (options.set) options.set.multiple = true
  if (command === 'init') {
    options.source.multiple = true
    options.skill.multiple = true
  }
  for (const key of ['stopped', 'fact', 'isolated', 'refresh', 'retry', 'offline', 'frozen-lockfile', 'dry-run', 'yes', 'publish', 'workflow', 'ignore', 'all']) {
    if (options[key]) options[key].type = 'boolean'
  }
  const {values} = parseArgs({ args, options })
  for (const [key, value] of Object.entries(values)) {
    check(value === true || [value].flat().every(item => item.trim()), 'EMPTY_VALUE', '--' + key)
  }
  if (values.report === '-') values.report = readFileSync(0, 'utf8')
  return {command, values}
}

function explain(reason) {
  const labels = {
    WAITING: '等待前置票验收', MISSING_REFERENCE: '缺少引用', DUPLICATE_ID: '编号重复',
    AMBIGUOUS_TITLE: '标题歧义', CYCLE: '循环依赖', ID_MISMATCH: '标题与文件编号不符',
    STATUS: '状态待核对', INCOMPLETE: '缺少字段', VERIFY_ACCEPTANCE: '待核实项目验收',
    OUT_OF_SCOPE: '范围外', OCCUPIED: '已占用', PAUSED: '已暂停',
    VERIFY_PARENT: '父票待核实', SELECT_TICKET: '请选择子票'
  }
  return [labels[reason.code] || reason.code, reason.chain?.join(' → '), reason.files?.join(', '),
    reason.fields?.join(', '), reason.status, reason.resource, reason.target, reason.occupied, reason.run].filter(Boolean).join(' ')
}

function showWrite(write) {
  if (!write) return ''
  if (write.publication) return '规格发布 · ' + write.publication.join(', ')
  if (write.limit) return '仅协调 · 并发上限 ' + write.limit
  const paths = write.targets.map(({path, target}) => path === target ? path : path + ' → ' + target)
  return [write.branch, '修改路径 ' + paths.join(', ')].filter(Boolean).join(' · ')
}

function showTask({root, task, spec, tickets, frontier, snapshot, busy, write}) {
  if (tickets) {
    const selection = snapshot?.wave ? '依赖与占用初筛 ' : '可选 '
    const lines = [task.title || task.file, showWrite(write), selection + (frontier.join(', ') || '无')]
    if (snapshot) {
      lines.push(task.file + ' · 快照 ' + snapshot.at + (snapshot.refreshed ? ' · 已刷新' : ' · 本地缓存，认领前须刷新'))
      for (const change of snapshot.changes) lines.push('变更 ' + JSON.stringify(change))
      if (task.pending.length) lines.push('待确认 ' + task.pending.join(', '))
      if (snapshot.wave) lines.push(showWave(snapshot.wave))
      if (task.wave) lines.push('协调 Wave ' + task.wave + ' · 授权票 ' + task.only + ' · ' + task.version)
    }
    if (task.file !== spec) lines.push(task.goal, ...task.criteria)
    for (const ticket of tickets) {
      const reasons = ticket.reasons.map(explain)
      if (ticket.accepted) reasons.unshift(snapshot ? '已关闭' : '已验收')
      if (ticket.verify?.length) reasons.push('核实关闭依据 ' + ticket.verify.join(', '))
      let ready = snapshot && !snapshot.refreshed ? '刷新后再认领' : '可认领'
      if (snapshot?.wave) ready = '先核实 Wave、授权和停止点'
      const version = frontier.includes(ticket.file) ? ' ' + ticket.version : ''
      lines.push(ticket.file + ' · ' + (reasons.join('，') || ready) + version)
    }
    return lines.filter(Boolean).join('\n')
  }
  return [
    task.title || task.file, task.goal, root + '/' + task.file, task.version, showWrite(write), busy && explain(busy),
    'Status: ' + (task.status || '?'), 'Blocked by: ' + (task.blockedBy || '?'),
    ...task.criteria, task.pending.length && '待确认 ' + task.pending.join(', ')
  ].filter(Boolean).join('\n')
}

function showRun({run, database, session, receipt, execute, operations, operation, observation, next, claims = []}) {
  const others = claims.filter(row => row.id !== run?.id).map(row =>
    ['占用', row.phase === 'reserved' ? '预留待接手' : row.owner, row.id, row.root, row.file, row.state, showWrite(row.write) || '全仓'].join(' · '))
  if (!run) return ['当前工作树无在途任务 · ' + database, '会话 ' + (session || '待确认'), ...others].join('\n')
  const lines = [
    [run.id, run.state, run.recovering && '待确认', run.blocked && '受阻',
      run.stopped && '已停写', run.held && '持权', run.owner, run.role, run.phase].filter(Boolean).join(' · '),
    session && '会话 ' + session,
    'through ' + run.through + ' · controlRev ' + run.controlRev + ' · contextRev ' + run.contextRev,
    '停止点 ' + run.stop, run.delivery && '交付上限 ' + run.delivery, run.constraint, showWrite(run.write), ...others, run.blocked && '阻塞 ' + run.blocked.message,
    run.task.wave && 'Wave ' + run.task.wave + ' · 授权票 ' + run.task.only,
    run.task.github && '认领快照 ' + run.task.at,
    (run.state === 'paused' || run.recovering) && '只核对恢复材料，待恢复确认且 active 后再读取业务输入',
    run.pending && '在途 ' + run.pending, run.summary, run.todo && '待办 ' + run.todo
  ]
  if (run.dispatch) {
    lines.push('派工 ' + run.dispatch + ' · ' + run.step, '原票目录 ' + run.taskRoot,
      ...run.sharedDecisions.map(d => JSON.stringify(d)))
    if (run.needsRecovery) lines.push('先恢复并确认本轮控制和共同约束')
  }
  if (operations || operation) {
    for (const op of operations || [operation]) lines.push(JSON.stringify(op))
    if (observation) lines.push('现场 ' + JSON.stringify(observation))
    if (next) lines.push(next)
    if (execute === false) lines.push('本次未执行写入')
    return lines.filter(Boolean).join('\n')
  }
  if (run.operations?.length) {
    const last = run.operations.at(-1)
    lines.push('最近评论 ' + last.id + ' · ' + last.state + ' · ' + last.target)
  }
  if (!receipt || ['accept', 'resume'].includes(receipt.command)) {
    lines.push('库 ' + database, '任务 ' + run.task.file, run.goal, '范围 ' + run.scope, run.source,
      ...run.task.criteria, ...run.decisions.map(d => JSON.stringify(d)),
      ...run.controls.map(c => JSON.stringify(c)), '候选 ' + (run.candidate || '待定'),
      '轮次 ' + run.round + ' · ' + run.skill + ' · CLI ' + run.cli,
      run.roleGuide && showGuide(run.roleGuide), '完整材料版本与历史请用 status --json')
    if (run.blocked) lines.push('解除条件 ' + run.blocked.until + ' · ' + run.blocked.responsible)
  }
  if (execute === false) lines.push('重复请求，原回执位置 ' + receipt.through)
  if (receipt?.review) {
    lines.push('审查 ' + receipt.review)
    if (run.roleGuide?.name === 'Fixer') lines.push(showGuide(run.roleGuide))
  }
  if (receipt?.dispatch) lines.push('派工 ' + receipt.dispatch)
  if (receipt?.dispatch) {
    const item = run.dispatches.find(item => item.id === receipt.dispatch)
    if (item?.state === 'reserved' && item.roleGuide) lines.push(showGuide(item.roleGuide))
    const host = item?.host
    if (host) lines.push({delivered: 'Orca 已投递，查看 board 核对接手', cleared: '已核清原启动，允许撤回',
      uncertain: '启动待核实，请保留占用'}[host.state])
  }
  if (run.handoff) lines.push('交接 ' + run.handoff.id + ' · ' + run.handoff.state)
  if (run.handoff?.host) lines.push('用 handoff inspect --run ' + run.id + ' 核对 Orca 归属和消息，禁止重复切换')
  return lines.filter(Boolean).join('\n')
}

if (process.argv[2] === 'hook') {
  try {
    const {sessionHint} = await import('./scripts/session.mjs')
    console.log(JSON.stringify(sessionHint(JSON.parse(readFileSync(0, 'utf8')))))
  } catch {
    console.log('{}')
  }
  process.exit(0)
}

try {
  const { command, values } = parse()
  const project = projectAt(values.root)
  if (command === 'accept' || (values.yes && !values['dry-run'] && !values['frozen-lockfile'] &&
      !values.hooks?.startsWith('remove-'))) checkVersions()
  const reading = ['context', 'status', 'init', 'doctor', 'review show', 'hosts', 'board', 'inspect',
    'handoff inspect', 'checkpoint summary', 'checkpoint inspect'].includes(command)
  const preview = !values.yes && (command === 'pr' || (command === 'spec' && (values.task || values.report)))
  if (!reading && !preview) {
    if (['dispatch', 'revise', 'reassign', 'handoff prepare'].includes(command) && !values.orca &&
        !(command === 'handoff prepare' && values.run)) {
      check(/^[a-f0-9]{64}$/.test(values.recipient), 'RECIPIENT_REQUIRED', '请核实接收者 status --json 的 session，传入 --recipient')
    }
    if (values.confirm) check(/^[1-9]\d*$/.test(values.confirm), 'STALE_CONFIRMATION', '请确认恢复轮次 run.round')
    bindSession(project, command, values)
  }
  let result
  let render
  if (command === 'init' || command === 'doctor') {
    const {preview, showPreview} = await import('./scripts/preview.mjs')
    result = await preview(project.root, command, values)
    render = showPreview
    if (result.blocked) process.exitCode = 1
  } else if (command === 'spec' || command === 'pr' || command === 'publication reconcile') {
    const {publication, showPublication} = await import('./scripts/publication.mjs')
    result = publication(project, command, values)
    render = showPublication
  } else if (command === 'context') {
    result = context(project, values.task, values.only, values)
    render = data => [data.task && showTask(data), showRules(data.rules)].filter(Boolean).join('\n')
  } else {
    result = (await import('./scripts/runtime.mjs')).runtime(command, project, values)
    if (command === 'review show') render = (await import('./scripts/review.mjs')).showPackage
    else if (command === 'hosts') render = host => host.available ? 'Orca 本机 · ' + host.agents.join('、') : '可用手工工作包'
    else if (command === 'handoff inspect') render = host => [
      'Orca ' + host.runId + ' · 代次 ' + host.generation + (host.bound ? ' · 当前会话持有' : host.idle ? ' · 当前会话空闲' : ' · 归属待核实'),
      '消息位置 ' + host.sequence + ' · 未读 ' + host.unread.length + (host.gap ? ' · 消息有缺口' : ''),
      ...host.workers.map(w => w.task + ' · ' + w.dispatch + ' · ' + w.state)
    ].join('\n')
    else if (command === 'inspect') render = view => 'Orca · ' + view.state + (view.exact ? ' · 精确关联' : ' · 待核实')
    else render = command === 'board' ? (await import('./scripts/dispatch.mjs')).showBoard : showRun
  }
  if (command === 'status') {
    result.session = sessionId()
    const {versionStatus} = await import('./scripts/preview.mjs')
    result.versions = versionStatus(project.root, result.run)
    if (!values.json) {
      const {cli, skills, mismatches} = result.versions
      console.log('CLI ' + cli, ...skills.map(s => s.name + ' ' + (s.version || '?') +
        (s.lockedCommit ? ' · 锁 ' + s.lockedCommit.slice(0, 12) : '')))
      if (mismatches.length) console.log('版本或锁偏差 ' + mismatches.join(', ') + ' · 请核对 doctor --offline')
    }
  }
  for (const field of ['binding', 'claim', 'invite', 'confirm']) delete result[field]
  if (values.json) console.log(JSON.stringify({ schemaVersion: 1, ...result }))
  else if (result.confirmed === false) console.log('已取消')
  else console.log(render(result))
} catch (error) {
  const code = error.code || 'ERROR'
  console.error(code + ' ' + error.message)
  if (error.details?.request && !process.argv.includes('--json')) console.error('原请求 ' + error.details.request)
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({schemaVersion: 1, error: code, message: error.message, ...error.details}))
  }
  process.exitCode = 1
}
