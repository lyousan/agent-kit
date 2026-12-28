import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { kit } from './kit.mjs'
import { check, digest } from './project.mjs'

export function invoke(args, input) {
  const command = process.env.ORCA_CLI_COMMAND ||
    (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca')
  const result = spawnSync(command, [...args, '--environment', 'local', '--json'], {
    input, encoding: 'utf8', timeout: input ? 75000 : 10000, maxBuffer: 4 * 1024 * 1024
  })
  try {
    return JSON.parse(result.stdout)
  } catch {
    return {ok: false, error: {code: result.error?.code || 'NO_RECEIPT'}}
  }
}

export function capabilities() {
  const reply = invoke(['agent', 'installed'])
  const agents = reply.ok ? reply.result?.agents?.map(agent => agent.id) : []
  return {adapter: 'orca', environment: 'local', runtime: reply._meta?.runtimeId,
    agents: agents || [], manual: true, available: Boolean(agents?.length && reply._meta?.runtimeId)}
}

export function prepare(agent, root) {
  const host = capabilities()
  check(host.available && host.agents.includes(agent), 'ORCA_UNAVAILABLE', '请核对本机 Agent 或使用手工工作包')
  const reply = invoke(['worktree', 'show', '--worktree', 'path:' + root])
  const tree = reply.result?.worktree
  check(reply.ok && reply._meta?.runtimeId === host.runtime && tree?.path === root && tree.id &&
    tree.identity?.key && tree.hostId === 'local', 'ORCA_WORKTREE', '请核对 Orca 本机工作树')
  return {adapter: 'orca', environment: 'local', runtime: host.runtime, worktree: tree.id,
    selector: 'identity:' + tree.identity.key, agent, state: 'uncertain', launched: false, delivered: false}
}

function workPackage(run, step, invite) {
  const entry = join(kit, 'skills/jsk-swarm/jsk.mjs')
  const args = ['accept', '--run', run.id, '--dispatch', step.id, '--owner', step.owner,
    '--invite', invite, '--request', 'SESSION_REQUEST', '--json']
  if (run.task.github) args.push('--refresh')
  const ticket = step.ticket?.file || run.task.file
  return [
    'jsk ' + step.step + ' · ' + step.goal,
    '仅在工作树 ' + step.root + ' 执行。阅读 ' + join(kit, 'skills/jsk-swarm/SKILL.md') + ' 及其命令规约。',
    '原票 ' + (run.task.github ? ticket + ' · Wave ' + run.task.wave : join(run.root, ticket)) + '。停止点 ' + run.stop,
    '固定 CLI 为 ' + entry + '。先 status --json，再用 Node 按以下 JSON 数组传入参数，将 SESSION_REQUEST 替换为本会话独有请求号，重试沿用原值。凭据仅供自己使用。',
    JSON.stringify([entry, ...args]),
    '核对返回的状态、绑定、sharedDecisions、授权路径及停止点后开工，暂停或接手失败先报告。只写 ' +
      JSON.stringify(step.write.targets.map(target => target.path)),
    '按本项目方式验证，通过 complete 提交 candidate、message、evidence、stopped 和 settled，再向 Orca 报告。'
  ].join('\n')
}

export function launch(run, step, invite) {
  const host = step.host
  const reply = invoke(['orchestration', 'worker-start', '--worktree', host.selector, '--agent', host.agent,
    '--spec-file', '-', '--full'], workPackage(run, step, invite))
  return receipt(host, reply)
}

function receipt(host, reply) {
  const result = reply.result || {}
  const effects = Array.isArray(result.effects) ? result.effects : []
  const terminal = effects.find(effect => effect.kind === 'terminal' && effect.role === 'agent')
  const launched = Boolean(terminal?.action === 'created')
  const delivered = effects.some(effect => effect.kind === 'dispatch_input' && effect.state === 'accepted')
  const matched = reply._meta?.runtimeId === host.runtime &&
    effects.some(effect => effect.kind === 'worktree' && effect.id === host.worktree)
  return {requestId: result.mutation?.requestId || reply.error?.requestId,
    runId: result.runId, taskId: result.taskId, dispatchId: result.dispatchId, sessionId: terminal?.sessionId,
    launched: matched && launched, delivered: matched && delivered,
    state: matched && reply.ok && delivered && launched && result.dispatchId ? 'delivered' : 'uncertain'}
}

export function inspect(host) {
  check(host?.dispatchId, 'NO_REFERENCE', '缺少外部派工号，请核对原请求')
  const reply = invoke(['orchestration', 'worker-show', '--dispatch', host.dispatchId, '--full'])
  const {dispatch, worker} = reply.result || {}
  const exact = Boolean(reply.ok && reply._meta?.runtimeId === host.runtime &&
    dispatch?.id === host.dispatchId && dispatch.runId === host.runId && dispatch.taskId === host.taskId &&
    worker?.worktreeId === host.worktree)
  return {exact, state: exact ? worker.state : 'unknown', stage: exact ? worker.stage : undefined}
}

export function observe(host) {
  check(host, 'NO_REFERENCE', '请核对 Orca 派工引用')
  const reference = {runtime: host.runtime, requestId: host.requestId}
  if (!host.requestId) return {...reference, exact: false, state: 'missing', next: 'verify_host'}
  const reply = invoke(['orchestration', 'request-show', '--request', host.requestId, '--full'])
  const result = reply.result
  if (!reply.ok || reply._meta?.runtimeId !== host.runtime || result?.requestId !== host.requestId) {
    return {...reference, exact: false, state: 'unknown', next: 'verify_host'}
  }
  if (result.state === 'completed' && result.method === 'orchestration.workerStart') {
    const record = receipt(host, {...reply, result: result.receipt})
    if (record.requestId === host.requestId && record.state === 'delivered' &&
        (!host.dispatchId || host.dispatchId === record.dispatchId)) {
      return {...reference, exact: true, state: 'completed', record, next: 'record_receipt'}
    }
  }
  return {...reference, exact: false, state: result.state, next: 'verify_host'}
}

export function reconcile(run, args, observation) {
  const step = run.dispatches?.find(d => d.id === args.dispatch)
  const receiver = args.claim && run.handoff?.state === 'claimed' && run.handoff.claimHash === digest(args.claim)
  check(run.held && (run.binding === args.binding || receiver) && step?.host, 'STALE_BINDING', '请核对原派工和协调权')
  const host = step.host
  check(host.runtime === observation.runtime && host.requestId === observation.requestId,
    'STALE_VIEW', '原请求已变化，请重新查询')
  check(host.state !== 'cleared' && (args.stopped || host.state === 'uncertain'),
    'STALE_VIEW', '原启动已核实，请查最新回执')
  if (observation.exact && !args.stopped) {
    Object.assign(host, observation.record)
  } else if (args.stopped && args.evidence?.trim()) {
    check(step.state === 'reserved' && !run.recovering && observation.state !== 'pending',
      'NOT_RESERVED', '已接手或仍在途，请核实原执行者')
    host.state = 'cleared'
    host.evidence = args.evidence
  } else {
    check(false, 'OPERATION_PENDING', '保留占用。请核对原调用方、启动进程和工作树', {observation})
  }
  return step.id
}
