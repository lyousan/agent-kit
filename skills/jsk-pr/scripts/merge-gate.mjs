#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, realpathSync, renameSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const ALLOWED_RUN_CONCLUSIONS = new Set(['success', 'neutral', 'skipped'])
const TRANSIENT_RE = /unexpected eof|\beof\b|connection reset|broken pipe|timed? ?out|tls handshake|http 50[0234]|bad gateway|service unavailable|gateway timeout|stream error|http2|goaway|internal_error/i
const syncSleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// Self-contained copy (skills are installed and hashed independently).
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

export function repoFromUrl(url) {
  const m = String(url || '').trim().match(/github\.com[:/]([a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+?)(?:\.git)?$/i)
  return m ? m[1] : null
}

function detectRepo(cwd, explicit) {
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

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (res.status !== 0) throw new Error((res.stderr || res.error?.message || 'git failed').trim())
  return res.stdout.trim()
}

function ghJson(path, { paginate = false } = {}) {
  const args = ['api', path]
  if (paginate) args.push('--paginate', '--slurp')
  const delays = [500, 1500]
  for (let i = 0; ; i++) {
    const env = i > 0 && !process.env.GODEBUG ? { ...process.env, GODEBUG: 'http2client=0' } : undefined
    const res = spawnSync('gh', args, { encoding: 'utf8', env, timeout: 60000, maxBuffer: 16 * 1024 * 1024 })
    if (res.status === 0) return JSON.parse(res.stdout)
    const detail = (res.stderr || res.error?.message || `gh exit ${res.status}`).trim()
    if (i < delays.length && (res.error?.code === 'ETIMEDOUT' || TRANSIENT_RE.test(detail))) {
      syncSleep(delays[i])
      continue
    }
    throw new Error(detail)
  }
}

function pickNewer(prev, cur, tsFn) {
  const prevTs = tsFn(prev)
  const curTs = tsFn(cur)
  if (prevTs > 0 && curTs > 0 && prevTs !== curTs) return curTs > prevTs ? cur : prev
  return Number(cur?.id || 0) >= Number(prev?.id || 0) ? cur : prev
}

function parseTs(value) {
  const t = Date.parse(value || '')
  return Number.isFinite(t) ? t : 0
}

export function dedupeCheckRuns(runs) {
  const latest = new Map()
  for (const run of runs || []) {
    if (!run?.name) continue
    const prev = latest.get(run.name)
    latest.set(run.name, prev ? pickNewer(prev, run, r => parseTs(r?.started_at || r?.completed_at)) : run)
  }
  return [...latest.values()]
}

export function dedupeStatuses(statuses) {
  const latest = new Map()
  for (const st of statuses || []) {
    if (!st?.context) continue
    const prev = latest.get(st.context)
    latest.set(st.context, prev ? pickNewer(prev, st, s => parseTs(s?.updated_at || s?.created_at)) : st)
  }
  return [...latest.values()]
}

export function evaluateMergeGate({
  pr,
  remoteBaseSha,
  localHead,
  dirty = false,
  remoteOnly = false,
  mergeCommit = null,
  checkRuns = [],
  statuses = [],
  requiredChecks = []
}) {
  const blocks = []
  let hardFail = false
  const baseRef = pr?.base?.ref || 'main'
  const baseSha = pr?.base?.sha || ''
  const headSha = pr?.head?.sha || ''
  const mergeCommitSha = pr?.merge_commit_sha || ''
  const treeSha = mergeCommit?.commit?.tree?.sha || ''
  const drift = !remoteBaseSha || baseSha !== remoteBaseSha

  if (pr?.state !== 'open') {
    hardFail = true
    blocks.push(`PR #${pr?.number} 当前状态为 ${pr?.state || 'unknown'}（须为 open）；请确认目标 PR 是否已关闭或已合并。`)
  }
  if (pr?.draft) {
    hardFail = true
    blocks.push(`PR #${pr?.number} 仍为 Draft；请先完成交付并通过 gh pr ready ${pr?.number} 转为正式 PR。`)
  }

  if (!remoteOnly) {
    if (dirty) {
      hardFail = true
      blocks.push('本地工作树存在未提交变更；请先提交/清理工作树（或仅核对远端时传 --remote-only）。')
    }
    if (!localHead || localHead !== headSha) {
      hardFail = true
      blocks.push(`本地 HEAD (${(localHead || '').slice(0, 12) || '缺失'}) 与 PR 远端 head (${headSha.slice(0, 12) || '缺失'}) 不一致；请先拉取/推送对齐分支（或仅核对远端时传 --remote-only）。`)
    }
  }

  if (drift) {
    blocks.push(`远端 ${baseRef} 已推进（PR base=${baseSha.slice(0, 12) || '缺失'}，remote=${(remoteBaseSha || '').slice(0, 12) || '缺失'}）；请先同步基线分支 ${baseRef} 并等待 CI 重跑。`)
  }

  if (pr?.mergeable === null || pr?.mergeable === undefined) {
    blocks.push('GitHub 正在计算合并树（mergeable=null）；请稍后重试 merge-gate.mjs。')
  } else if (pr?.mergeable === false) {
    hardFail = true
    blocks.push(`PR 存在合并冲突（mergeable=false）；请先同步基线分支 ${baseRef} 解冲突并等待 CI 重跑。`)
  }

  if (!mergeCommitSha) {
    blocks.push('PR 缺少 merge_commit_sha；请稍后重试等待 GitHub 生成合并树。')
  } else {
    const parents = mergeCommit?.parents || []
    const exactParents = parents.length === 2 && parents[0]?.sha === remoteBaseSha && parents[1]?.sha === headSha
    if (!exactParents) {
      const actual = parents.map(p => (p?.sha || '').slice(0, 12)).join(', ') || '无'
      blocks.push(`merge_commit (${mergeCommitSha.slice(0, 12)}) 双父校验失败（期望 [${(remoteBaseSha || '').slice(0, 12)}, ${headSha.slice(0, 12)}]，实际 [${actual}]）；请先同步基线 ${baseRef} 并等待 GitHub 重算合并树与 CI。`)
    }
  }

  const dedupedRuns = dedupeCheckRuns(checkRuns)
  const dedupedStatuses = dedupeStatuses(statuses)
  const runByName = new Map(dedupedRuns.map(r => [r.name, r]))
  const statusByContext = new Map(dedupedStatuses.map(s => [s.context, s]))

  for (const run of dedupedRuns) {
    if (run.status !== 'completed') {
      blocks.push(`check-run「${run.name}」尚未完成（status=${run.status}）；请等待 CI 完成后再合并。`)
    } else if (!ALLOWED_RUN_CONCLUSIONS.has(run.conclusion)) {
      hardFail = true
      blocks.push(`check-run「${run.name}」未通过（conclusion=${run.conclusion || 'null'}）；请排查修复或重跑 CI。`)
    }
  }

  for (const st of dedupedStatuses) {
    if (st.state === 'pending') {
      blocks.push(`status「${st.context}」仍在执行（state=pending）；请等待完成后再合并。`)
    } else if (st.state !== 'success') {
      hardFail = true
      blocks.push(`status「${st.context}」未通过（state=${st.state || 'null'}）；请排查修复后再合并。`)
    }
  }

  const reqList = [...new Set((requiredChecks || []).map(s => String(s).trim()).filter(Boolean))]
  for (const name of reqList) {
    const run = runByName.get(name)
    const st = statusByContext.get(name)
    const runOk = run && run.status === 'completed' && run.conclusion === 'success'
    const stOk = st && st.state === 'success'
    if (!runOk && !stOk) {
      if ((run && run.status === 'completed' && run.conclusion !== 'success') ||
          (st && st.state !== 'pending' && st.state !== 'success')) {
        hardFail = true
      }
      const detail = run
        ? `check-run status=${run.status} conclusion=${run.conclusion || 'null'}`
        : st
          ? `status state=${st.state || 'null'}`
          : '缺失'
      blocks.push(`必选检查「${name}」未精确通过（当前：${detail}）；必选检查须为 success，不可缺失、skipped 或 neutral。`)
    }
  }

  const ok = blocks.length === 0
  return {
    ok,
    drift,
    hardFail,
    pending: !ok && !drift && !hardFail,
    pr: pr?.number,
    baseRef,
    baseSha,
    remoteBaseSha: remoteBaseSha || '',
    headSha,
    mergeCommitSha,
    treeSha,
    blocks,
    checks: {
      checkRuns: dedupedRuns.length,
      statuses: dedupedStatuses.length,
      passedRuns: dedupedRuns.filter(r => r.status === 'completed' && ALLOWED_RUN_CONCLUSIONS.has(r.conclusion)).length,
      passedStatuses: dedupedStatuses.filter(s => s.state === 'success').length,
      requiredChecks: reqList
    },
    mergeCommand: `gh pr merge ${pr?.number} --match-head-commit ${headSha}`
  }
}

export function classifyWatchState(result, { initialHeadSha, initialBaseSha } = {}) {
  if (initialHeadSha && result.headSha && result.headSha !== initialHeadSha) {
    return {
      action: 'fail',
      code: 1,
      line: `[WATCH] PR #${result.pr} head changed (${initialHeadSha.slice(0, 12)} -> ${result.headSha.slice(0, 12)})`
    }
  }
  // GitHub can advance both the PR base and the branch ref between two polls.
  if (result.drift || (initialBaseSha && result.baseSha !== initialBaseSha)) {
    return {
      action: 'drift',
      code: 2,
      line: `[WATCH] PR #${result.pr} drift: initial=${(initialBaseSha || result.baseSha).slice(0, 12)} base=${result.baseSha.slice(0, 12)} remote=${result.remoteBaseSha.slice(0, 12)}`
    }
  }
  if (result.ok) {
    return {
      action: 'pass',
      code: 0,
      line: `[WATCH] PR #${result.pr} pass: checks ${result.checks.passedRuns}/${result.checks.checkRuns}, statuses ${result.checks.passedStatuses}/${result.checks.statuses}`
    }
  }
  if (result.hardFail) {
    return {
      action: 'fail',
      code: 1,
      line: `[WATCH] PR #${result.pr} fail: ${result.blocks[0]}`
    }
  }
  return {
    action: 'pending',
    code: null,
    line: `[WATCH] PR #${result.pr} pending: checks ${result.checks.passedRuns}/${result.checks.checkRuns}, statuses ${result.checks.passedStatuses}/${result.checks.statuses} (${result.blocks[0]})`
  }
}

function fetchCheckRuns(repo, sha) {
  const pages = ghJson(`repos/${repo}/commits/${sha}/check-runs?per_page=100`, { paginate: true })
  return pages.flatMap(p => (Array.isArray(p?.check_runs) ? p.check_runs : []))
}

function fetchStatuses(repo, sha) {
  const pages = ghJson(`repos/${repo}/commits/${sha}/statuses?per_page=100`, { paginate: true })
  return pages.flat()
}

function inspectOnce({ cwd, repo, prNumber, remoteOnly, requiredChecks }) {
  const localHead = remoteOnly ? null : git(cwd, 'rev-parse', 'HEAD')
  const dirty = remoteOnly ? false : git(cwd, 'status', '--porcelain').length > 0

  const pr = ghJson(`repos/${repo}/pulls/${prNumber}`)
  const encodedRef = String(pr.base.ref).split('/').map(encodeURIComponent).join('/')
  const refData = ghJson(`repos/${repo}/git/ref/heads/${encodedRef}`)
  const remoteBaseSha = refData?.object?.sha || ''

  const mergeSha = pr.mergeable === true && pr.merge_commit_sha
  const mergeCommit = mergeSha ? ghJson(`repos/${repo}/commits/${mergeSha}`) : null
  const checkRuns = fetchCheckRuns(repo, pr.head.sha)
  if (mergeSha && mergeSha !== pr.head.sha) {
    checkRuns.push(...fetchCheckRuns(repo, mergeSha))
  }
  const statuses = fetchStatuses(repo, pr.head.sha)

  return evaluateMergeGate({
    pr,
    remoteBaseSha,
    localHead,
    dirty,
    remoteOnly,
    mergeCommit,
    checkRuns,
    statuses,
    requiredChecks
  })
}

function buildMergeGateEvent({
  repo,
  prNumber,
  mode,
  result,
  outcome,
  eventResult,
  hardFail,
  pending,
  drift,
  blockCount,
  timeoutSec
}) {
  return {
    kind: 'merge_gate',
    mode,
    repo: repo || null,
    pr: result?.pr ?? Number(prNumber),
    prNumber: result?.pr ?? Number(prNumber),
    outcome,
    result: eventResult,
    blockCount,
    hardFail: Boolean(hardFail),
    pending: Boolean(pending),
    waiting: Boolean(pending),
    drift: Boolean(drift),
    baseRef: result?.baseRef || null,
    baseSha: result?.baseSha || null,
    remoteBaseSha: result?.remoteBaseSha || null,
    headSha: result?.headSha || null,
    mergeCommitSha: result?.mergeCommitSha || null,
    treeSha: result?.treeSha || null,
    ...(timeoutSec !== undefined ? { timeoutSec } : {})
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log([
      'merge-gate.mjs <pr-number> [--repo owner/repo] [--root DIR] [--remote-only] [--require-check NAME]... [--watch] [--interval SEC] [--timeout SEC] [--json]',
      '  校验 PR 开放非草稿、本地工作树对齐、零 base.sha 漂移、精确双父合并树及全检查绿灯无在途。',
      '  --repo owner/repo     显式指定 GitHub 仓库（默认优先 origin，再查 git remote -v）',
      '  --root DIR            本地仓库目录（默认 cwd）',
      '  --remote-only         跳过本地 dirty 与 HEAD 对齐检查',
      '  --require-check NAME  必选检查名（可重复传入，须精确为 success，不可 skipped/neutral）',
      '  --watch               阻塞轮询直到终态（退出码：0 通过 / 1 失败或超时 / 2 基线漂移）',
      '  --interval SEC        --watch 轮询间隔秒数（默认 20，最小 5）',
      '  --timeout SEC         --watch 超时秒数（默认 1800，设 0 不限时）',
      '  --json                输出结构化 JSON（失败仍返回 exit 1）'
    ].join('\n'))
    return
  }

  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      root: { type: 'string' },
      'remote-only': { type: 'boolean' },
      'require-check': { type: 'string', multiple: true },
      watch: { type: 'boolean' },
      interval: { type: 'string' },
      timeout: { type: 'string' },
      json: { type: 'boolean' }
    }
  })

  const prNumber = positionals[0]
  if (!/^[1-9]\d*$/.test(String(prNumber || ''))) throw new Error(`请输入正整数 PR 编号: ${prNumber || '(空)'}`)
  const cwd = values.root || process.cwd()
  const repo = detectRepo(cwd, values.repo)
  const remoteOnly = Boolean(values['remote-only'])
  const requiredChecks = values['require-check'] || []

  if (values.watch) {
    const rawInterval = values.interval === undefined ? 20 : Number(values.interval)
    const rawTimeout = values.timeout === undefined ? 1800 : Number(values.timeout)
    if (!Number.isFinite(rawInterval) || rawInterval < 5) throw new Error('--interval 须为 >= 5 的秒数')
    if (!Number.isFinite(rawTimeout) || rawTimeout < 0) throw new Error('--timeout 须为 >= 0 的秒数')
    const deadline = rawTimeout > 0 ? Date.now() + rawTimeout * 1000 : Infinity
    let initial
    let lastLine = null
    let lastResult = null
    let terminalRecorded = false
    while (Date.now() < deadline) {
      const result = inspectOnce({ cwd, repo, prNumber, remoteOnly, requiredChecks })
      lastResult = result
      initial ??= { initialHeadSha: result.headSha, initialBaseSha: result.baseSha }
      const state = classifyWatchState(result, initial)
      if (state.line !== lastLine) {
        console.log(state.line)
        lastLine = state.line
      }
      if (state.code !== null) {
        if (!terminalRecorded) {
          terminalRecorded = true
          appendJskEvent(cwd, buildMergeGateEvent({
            repo,
            prNumber,
            mode: 'watch',
            result,
            outcome: state.action === 'fail' ? 'blocked' : state.action,
            eventResult: state.action,
            blockCount: result.blocks.length,
            hardFail: result.hardFail || state.action === 'fail',
            pending: false,
            drift: result.drift || state.action === 'drift'
          }))
        }
        process.exitCode = state.code
        return
      }
      await delay(Math.min(rawInterval * 1000, deadline - Date.now()))
    }
    if (!terminalRecorded) {
      terminalRecorded = true
      appendJskEvent(cwd, buildMergeGateEvent({
        repo,
        prNumber,
        mode: 'watch',
        result: lastResult,
        outcome: 'timeout',
        eventResult: 'timeout',
        blockCount: lastResult?.blocks?.length || 0,
        hardFail: false,
        pending: false,
        drift: false,
        timeoutSec: rawTimeout
      }))
    }
    console.log(`[WATCH] PR #${prNumber} timeout after ${rawTimeout}s`)
    process.exitCode = 1
    return
  }

  const result = inspectOnce({ cwd, repo, prNumber, remoteOnly, requiredChecks })
  appendJskEvent(cwd, buildMergeGateEvent({
    repo,
    prNumber,
    mode: 'single',
    result,
    outcome: result.ok ? 'pass' : result.drift ? 'drift' : result.pending ? 'pending' : 'blocked',
    eventResult: result.ok ? 'pass' : result.drift ? 'drift' : result.pending ? 'pending' : 'fail',
    blockCount: result.blocks.length,
    hardFail: result.hardFail,
    pending: result.pending,
    drift: result.drift
  }))

  if (values.json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok) {
    console.log([
      `[PASS] PR #${result.pr} 合并门禁通过`,
      `base: ${result.baseRef} (${result.baseSha.slice(0, 12)})`,
      `head: ${result.headSha.slice(0, 12)}`,
      `merge_commit: ${result.mergeCommitSha.slice(0, 12)}`,
      `tree: ${result.treeSha ? result.treeSha.slice(0, 12) : 'unknown'}`,
      `checks: check-runs ${result.checks.passedRuns}/${result.checks.checkRuns}, statuses ${result.checks.passedStatuses}/${result.checks.statuses}`,
      `下一步合并命令: ${result.mergeCommand}`
    ].join('\n'))
  } else {
    console.log([
      `[FAIL] PR #${result.pr} 合并门禁未通过（${result.blocks.length} 项阻塞）`,
      ...result.blocks.map(b => `[BLOCK] ${b}`)
    ].join('\n'))
  }

  if (!result.ok) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
