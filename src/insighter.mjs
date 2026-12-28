import {readFileSync} from 'node:fs'
import {check} from './project.mjs'

// Orca sessions and provider sessions have different identities.
function link(step, nodes, graph) {
  const host = step.host
  const observed = {at: graph.generatedAt, dispatch: 'unlinked', session: 'unlinked'}
  if (!host.dispatchId || !host.runId || !host.taskId || host.runId !== graph.run.runId) return observed
  const matches = nodes.filter(node => node.linkEvidence?.runRecord?.dispatchId === host.dispatchId)
  if (!matches.length) return observed
  const [node] = matches
  const {runRecord, identityEvidence} = node.linkEvidence
  if (matches.length !== 1 || runRecord.runId !== host.runId || runRecord.taskId !== host.taskId ||
      (host.sessionId && runRecord.assigneeOrcaSessionId && host.sessionId !== runRecord.assigneeOrcaSessionId) ||
      (node.workspacePath && node.workspacePath !== step.root)) {
    return {...observed, dispatch: 'conflict'}
  }
  observed.dispatch = 'exact'
  if (typeof node.sessionId !== 'string' || !node.sessionId) return observed
  if (identityEvidence?.status === 'bound_exact' && identityEvidence.confidence === 'exact' &&
      node.confidence === 'exact' && host.sessionId && runRecord.assigneeOrcaSessionId === host.sessionId) {
    observed.session = 'exact'
    if (Number.isSafeInteger(node.tokens) && node.tokens >= 0) observed.tokens = node.tokens
  } else if (identityEvidence?.status === 'inferred' && node.confidence === 'inferred') {
    observed.session = 'inferred'
  } else return observed
  observed.providerSessionId = node.sessionId
  return observed
}

export function annotate(runs, file) {
  let graph
  try {
    graph = JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'))
  } catch {
    check(false, 'INVALID_GRAPH', '无法读取 Insighter 快照，请核对输入')
  }
  check(graph?.run?.source === 'orca' && graph.tree?.kind === 'run' &&
    Number.isSafeInteger(graph.generatedAt) && Math.abs(graph.generatedAt) <= 8.64e15,
    'INVALID_GRAPH', '请使用 Insighter run --full --json 导出的 Orca 树')
  const nodes = []
  const queue = [graph.tree]
  while (queue.length) {
    const node = queue.pop()
    check(Array.isArray(node?.children), 'INVALID_GRAPH', 'Insighter 树缺少子节点列表')
    if (node.kind === 'dispatch') nodes.push(node)
    for (const child of node.children) queue.push(child)
  }
  for (const run of runs) {
    for (const step of run.steps) {
      if (step.host?.adapter === 'orca') step.insighter = link(step, nodes, graph)
    }
  }
}

export function showLink(observation) {
  const {dispatch, session, providerSessionId, tokens, at} = observation
  const result = ['  Insighter', new Date(at).toISOString()]
  if (dispatch === 'exact') {
    result.push('派工匹配', {exact: '会话匹配', inferred: '推测会话，待核实', unlinked: '会话待核实'}[session])
    if (providerSessionId) result.push(providerSessionId)
    if (tokens !== undefined) result.push(tokens + ' tokens')
  } else result.push(dispatch === 'conflict' ? '派工引用冲突，核对原回执' : '未找到对应派工')
  return result.join(' · ')
}
