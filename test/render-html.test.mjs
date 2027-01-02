import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { evaluateFromBundle } from '../skills/jsk-retro/scripts/eval-flow.mjs'
import { renderHtmlReport, serializeSafeJson } from '../skills/jsk-retro/scripts/render-html.mjs'
import { FORMULA_VERSION, splitTimelinePhases } from '../skills/jsk-retro/scripts/score-engine.mjs'

const evalScript = join(process.cwd(), 'skills/jsk-retro/scripts/eval-flow.mjs')

const T0 = Date.parse('2027-01-01T00:00:00.000Z')
const T_END = Date.parse('2027-01-02T00:00:00.000Z')
const H = 3600_000
const M = 60_000

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)
const SHA_D = 'd'.repeat(40)
const TREE_1 = '1'.repeat(40)
const TREE_2 = '2'.repeat(40)
const TREE_3 = '3'.repeat(40)

function makeSanitizedBundle({ xssPayload = false, includeBrokenRef = false, includeEmptyFlow = false } = {}) {
  const xssTitle = xssPayload ? '</script><img src=x onerror=alert(1)> Long ' + 'X'.repeat(120) : 'Alpha delivery one'
  const requests = [
    // run_w1 -> acme/alpha#1 (initial + rework, exact timestamps)
    { requestId: 'r1', sessionId: 'sess-alpha-init-0001', runId: 'run_w1', repo: 'acme/alpha', role: 'implementer', timestampMs: T0 + 1 * H, model: 'model-std', inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 100, cacheReadTokens: 5000, reasoningTokens: 50, estimatedCostUsd: 1.5, deliveryKey: 'acme/alpha#1', effortPhase: 'initial' },
    { requestId: 'r2', sessionId: 'sess-alpha-init-0001', runId: 'run_w1', repo: 'acme/alpha', role: 'implementer', timestampMs: T0 + 1 * H + 60_000, model: 'model-std', inputTokens: 500, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 3000, reasoningTokens: 20, estimatedCostUsd: 0.5, deliveryKey: 'acme/alpha#1', effortPhase: 'initial' },
    { requestId: 'r3', sessionId: 'sess-alpha-fix-0002', runId: 'run_w1', repo: 'acme/alpha', role: 'fixer', timestampMs: T0 + 3 * H, model: 'model-unpriced', inputTokens: 400, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 1000, reasoningTokens: 0, estimatedCostUsd: null, deliveryKey: 'acme/alpha#1', effortPhase: 'rework' },
    { requestId: 'r4', sessionId: 'sess-alpha-fix-0002', runId: 'run_w1', repo: 'acme/alpha', role: 'fixer', timestampMs: T0 + 3 * H + 120_000, model: 'model-std', inputTokens: 300, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 800, reasoningTokens: 0, estimatedCostUsd: 0.25, deliveryKey: 'acme/alpha#1', effortPhase: 'rework' },
    // run_w2 -> acme/alpha#2 (first-pass approved, pre-window request traced)
    { requestId: 'r5', sessionId: 'sess-alpha-w2-0003', runId: 'run_w2', repo: 'acme/alpha', role: 'implementer', timestampMs: T0 - 30 * M, model: 'model-std', inputTokens: 800, outputTokens: 200, cacheWriteTokens: 0, cacheReadTokens: 2000, reasoningTokens: 0, estimatedCostUsd: 1.0, deliveryKey: 'acme/alpha#2', effortPhase: 'initial' },
    { requestId: 'r6', sessionId: 'sess-alpha-w2-0003', runId: 'run_w2', repo: 'acme/alpha', role: 'implementer', timestampMs: T0 - 30 * M + 90_000, model: 'model-std', inputTokens: 400, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 1000, reasoningTokens: 0, estimatedCostUsd: 0.5, deliveryKey: 'acme/alpha#2', effortPhase: 'initial' },
    // run_b1 -> acme/beta#1 (cross-repo same PR number #1, pending M09 receipt -> range!)
    { requestId: 'r7', sessionId: 'sess-beta-0004', runId: 'run_b1', repo: 'acme/beta', role: 'implementer', timestampMs: T0 + 2 * H, model: 'model-std', inputTokens: 1200, outputTokens: 300, cacheWriteTokens: 0, cacheReadTokens: 4000, reasoningTokens: 0, estimatedCostUsd: 2.0, deliveryKey: 'acme/beta#1', effortPhase: 'initial' },
    { requestId: 'r8', sessionId: 'sess-beta-0004', runId: 'run_b1', repo: 'acme/beta', role: 'implementer', timestampMs: T0 + 2 * H + 60_000, model: 'model-std', inputTokens: 600, outputTokens: 200, cacheWriteTokens: 0, cacheReadTokens: 2000, reasoningTokens: 0, estimatedCostUsd: 1.0, deliveryKey: 'acme/beta#1', effortPhase: 'initial' },
    { requestId: 'r9', sessionId: 'sess-beta-fix-0005', runId: 'run_b1', repo: 'acme/beta', role: 'fixer', timestampMs: T0 + 4 * H, model: 'model-std', inputTokens: 500, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 1500, reasoningTokens: 0, estimatedCostUsd: 0.75, deliveryKey: 'acme/beta#1', effortPhase: 'rework' },
    { requestId: 'r10', sessionId: 'sess-beta-fix-0005', runId: 'run_b1', repo: 'acme/beta', role: 'fixer', timestampMs: T0 + 4 * H + 90_000, model: 'model-std', inputTokens: 500, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 1500, reasoningTokens: 0, estimatedCostUsd: 0.75, deliveryKey: 'acme/beta#1', effortPhase: 'rework' },
    // standalone unbound session
    { requestId: 'r11', sessionId: 'sess-unbound-0006', repo: 'acme/alpha', role: 'scout', timestampMs: T0 + 5 * H, model: 'model-std', inputTokens: 200, outputTokens: 50, cacheWriteTokens: 0, cacheReadTokens: 500, reasoningTokens: 0, estimatedCostUsd: 0.1 }
  ]

  if (includeEmptyFlow) {
    requests.push(
      { requestId: 'r12', sessionId: 'sess-nomerge-0007', runId: 'run_nomerge', repo: 'acme/alpha', role: 'implementer', timestampMs: T0 + 6 * H, model: 'model-std', inputTokens: 300, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, estimatedCostUsd: 0.2 }
    )
  }

  const runs = [
    { runId: 'run_w1', source: 'orca', objective: xssTitle, repo: 'acme/alpha', startedAt: T0 + H, endedAt: T0 + 6 * H, workerCount: 2, exactCount: 2, inferredCount: 0, unlinkedCount: 0, workspacePaths: ['/wt/alpha-1'] },
    { runId: 'run_w2', source: 'orca', objective: 'Alpha wave 2', repo: 'acme/alpha', startedAt: T0 - H, endedAt: T0 + 8 * H, workerCount: 1, exactCount: 1, inferredCount: 0, unlinkedCount: 0, workspacePaths: ['/wt/alpha-2'] },
    { runId: 'run_b1', source: 'orca', objective: 'Beta wave 1', repo: 'acme/beta', startedAt: T0 + 2 * H, endedAt: T0 + 9 * H, workerCount: 2, exactCount: 2, inferredCount: 0, unlinkedCount: 0, workspacePaths: ['/wt/beta-1'] }
  ]
  if (includeEmptyFlow) {
    runs.push({ runId: 'run_nomerge', source: 'orca', objective: 'No-merge exploration', repo: 'acme/alpha', startedAt: T0 + 6 * H, endedAt: T0 + 7 * H, workerCount: 1, exactCount: 1, inferredCount: 0, unlinkedCount: 0, workspacePaths: ['/wt/alpha-empty'] })
  }

  const runRetros = {}
  for (const r of runs) {
    runRetros[r.runId] = {
      subject: { id: r.runId, label: r.objective, repo: r.repo, startedAt: r.startedAt, endedAt: r.endedAt, workspacePaths: r.workspacePaths, linkCounts: { exact: r.exactCount, inferred: 0, unlinked: 0 } },
      facts: { totalTokens: 1000, requestCount: 2, sessionCount: r.workerCount, dispatchCount: r.workerCount, costCoveragePct: 100 },
      breakdowns: { byRole: [{ key: 'implementer', dispatches: r.workerCount }], bottlenecks: [], topSessions: [] },
      eventGraphSummary: { loopCount: 0, coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false } },
      findings: [],
      codeOutput: { attribution: 'unavailable', filesChanged: 0, insertions: 0, deletions: 0 }
    }
  }

  const deliveries = [
    {
      repo: 'acme/alpha',
      prNumber: 1,
      title: xssTitle,
      mergedAt: new Date(T0 + 8 * H).toISOString(),
      mergeCommitSha: SHA_A,
      mergeTreeSha: TREE_1,
      issues: [101],
      runIds: ['run_w1'],
      sessionIds: ['sess-alpha-init-0001', 'sess-alpha-fix-0002'],
      worktrees: ['/wt/alpha-1'],
      review: {
        firstVerdict: 'REQUEST_CHANGES',
        secondVerdict: 'APPROVE',
        originalBlockers: [
          { id: 'R1', counterexampleId: 'ce-1', status: 'closed' },
          { id: 'R2', counterexampleId: 'ce-2', status: 'open' }
        ],
        reviewTreeSha: TREE_1,
        lastReviewReceipt: 'verified'
      },
      mergeGate: { status: 'pass', passTreeSha: TREE_1 },
      chain: { reviewed: true, status: 'continuous', issues: [] },
      owner: {
        reviewed: true,
        rounds: [
          { messageId: 'msg-shared-1', kind: 'extra_auth', inWindow: true, summary: 'Shared approval across PRs' },
          { messageId: 'msg-routine-1', kind: 'routine_merge', countsAsIntervention: false, inWindow: true, summary: 'Merge when green' }
        ]
      },
      startMs: T0 + H,
      endMs: T0 + 8 * H,
      phases: [
        { phase: 'init', startMs: T0 + H, endMs: T0 + 2 * H, label: 'Initial impl' },
        { phase: 'wait', startMs: T0 + 2 * H, endMs: T0 + 4 * H, label: 'Wait peak 1', ref: includeBrokenRef ? { sourceType: 'session', id: 'sess-alpha-init-0001', line: 42, missing: true, reason: 'file purged' } : null },
        { phase: 'sync', startMs: T0 + 4 * H, endMs: T0 + 4 * H + 30 * M, label: 'Rebase rerun' },
        { phase: 'wait', startMs: T0 + 6 * H, endMs: T0 + 7 * H, label: 'Wait peak 2' },
        { phase: 'review', startMs: T0 + 7 * H, endMs: T0 + 8 * H, label: 'Final review' }
      ],
      evidenceRefs: includeBrokenRef
        ? [{ sourceType: 'codex_rollout', id: 'sess-alpha-init-0001-full', line: 128, missing: true, reason: 'deleted archive' }]
        : []
    },
    {
      repo: 'acme/alpha',
      prNumber: 2,
      title: 'Alpha delivery two',
      mergedAt: new Date(T0 + 9 * H).toISOString(),
      mergeCommitSha: SHA_B,
      mergeTreeSha: TREE_2,
      issues: [102],
      runIds: ['run_w2'],
      sessionIds: ['sess-alpha-w2-0003'],
      worktrees: ['/wt/alpha-2'],
      review: {
        firstVerdict: 'APPROVE',
        reviewTreeSha: TREE_2,
        lastRoundKind: 'no_rework',
        lastReviewReceipt: 'verified'
      },
      mergeGate: { status: 'pass', passTreeSha: TREE_2 },
      chain: { reviewed: true, status: 'continuous', issues: [] },
      owner: { reviewed: true, rounds: [] },
      startMs: T0 - 30 * M,
      endMs: T0 + 9 * H,
      phases: [
        { phase: 'init', startMs: T0 - 30 * M, endMs: T0 + H, label: 'Cross-window init' },
        { phase: 'wait', startMs: T0 + 2 * H + 30 * M, endMs: T0 + 3 * H + 30 * M, label: 'Wait overlap 1' },
        { phase: 'wait', startMs: T0 + 6 * H + 15 * M, endMs: T0 + 6 * H + 45 * M, label: 'Wait overlap 2' },
        { phase: 'test', startMs: T0 + 7 * H, endMs: T0 + 9 * H, label: 'Integration test' }
      ]
    },
    {
      repo: 'acme/beta',
      prNumber: 1,
      title: 'Beta delivery one (same PR #1 cross-repo)',
      mergedAt: new Date(T0 + 10 * H).toISOString(),
      mergeCommitSha: SHA_C,
      mergeTreeSha: TREE_3,
      issues: [201],
      runIds: ['run_b1'],
      sessionIds: ['sess-beta-0004', 'sess-beta-fix-0005'],
      worktrees: ['/wt/beta-1'],
      review: {
        firstVerdict: 'REQUEST_CHANGES',
        secondVerdict: 'APPROVE',
        originalBlockers: [{ id: 'B1', counterexampleId: 'ce-b1', status: 'closed' }],
        reviewTreeSha: TREE_2, // mismatch!
        lastReviewReceipt: 'pending_receipt'
      },
      mergeGate: { status: 'pass', passTreeSha: TREE_3 },
      chain: { reviewed: true, status: 'continuous', issues: [] },
      owner: {
        reviewed: true,
        rounds: [
          { messageId: 'msg-shared-1', kind: 'extra_auth', inWindow: true, summary: 'Shared approval across PRs' }
        ]
      },
      startMs: T0 + 2 * H,
      endMs: T0 + 10 * H,
      phases: [
        { phase: 'wait', startMs: T0 + 2 * H + 30 * M, endMs: T0 + 3 * H, label: 'Wait beta 1' },
        { phase: 'wait', startMs: T0 + 6 * H + 20 * M, endMs: T0 + 6 * H + 40 * M, label: 'Wait beta 2' },
        { phase: 'fix', startMs: T0 + 4 * H, endMs: T0 + 5 * H, label: 'Beta fix' }
      ]
    }
  ]

  const events = [
    {
      eventId: 'ev_guard_01',
      ts: new Date(T0 + 2 * H).toISOString(),
      kind: 'guard_denied',
      rule: 'heavy_cmd',
      deliveryKey: 'acme/alpha#1',
      runId: 'run_w1',
      sessionId: 'sess-alpha-init-0001',
      skillHash: '112233445566aabbccdd',
      verdict: 'false_positive',
      bucket: 'agent-kit 规则/脚本缺陷',
      detail: xssPayload ? '</script><script>evil()</script> blocked read-only cmd' : 'Blocked read-only command',
      refs: includeBrokenRef ? [{ sourceType: 'event_log', id: 'events.jsonl', line: 99, missing: true, reason: 'log rotated' }] : []
    }
  ]
  if (includeEmptyFlow) {
    events.push({
      eventId: 'ev_risk_nomerge',
      ts: new Date(T0 + 6 * H + 10 * M).toISOString(),
      kind: 'wrong_env',
      severity: 'P0',
      runId: 'run_nomerge',
      sessionId: 'sess-nomerge-0007',
      detail: 'Wrong DB port reported during no-merge exploration'
    })
  }

  return {
    catalog: {
      projects: [
        { id: 'p-alpha', name: 'acme/alpha', repo: 'acme/alpha', path: '/repos/alpha' },
        { id: 'p-beta', name: 'acme/beta', repo: 'acme/beta', path: '/repos/beta' }
      ],
      workspaces: []
    },
    runs: { runs },
    sessions: {
      items: [
        { sessionId: 'sess-alpha-init-0001', runId: 'run_w1', repo: 'acme/alpha', cwd: '/wt/alpha-1', agentRole: 'implementer', startedAt: T0 + H, endedAt: T0 + 2 * H },
        { sessionId: 'sess-alpha-fix-0002', runId: 'run_w1', repo: 'acme/alpha', cwd: '/wt/alpha-1', agentRole: 'fixer', startedAt: T0 + 3 * H, endedAt: T0 + 4 * H },
        { sessionId: 'sess-alpha-w2-0003', runId: 'run_w2', repo: 'acme/alpha', cwd: '/wt/alpha-2', agentRole: 'implementer', startedAt: T0 - 30 * M, endedAt: T0 + H },
        { sessionId: 'sess-beta-0004', runId: 'run_b1', repo: 'acme/beta', cwd: '/wt/beta-1', agentRole: 'implementer', startedAt: T0 + 2 * H, endedAt: T0 + 3 * H },
        { sessionId: 'sess-beta-fix-0005', runId: 'run_b1', repo: 'acme/beta', cwd: '/wt/beta-1', agentRole: 'fixer', startedAt: T0 + 4 * H, endedAt: T0 + 5 * H },
        { sessionId: 'sess-unbound-0006', repo: 'acme/alpha', cwd: '/wt/unbound', agentRole: 'scout', startedAt: T0 + 5 * H, endedAt: T0 + 5 * H + 10 * M },
        ...(includeEmptyFlow ? [{ sessionId: 'sess-nomerge-0007', runId: 'run_nomerge', repo: 'acme/alpha', cwd: '/wt/alpha-empty', agentRole: 'implementer', startedAt: T0 + 6 * H, endedAt: T0 + 7 * H }] : [])
      ],
      linkCoverage: { orcaSourceStatus: 'available' }
    },
    requests,
    deliveries,
    events,
    runRetros
  }
}

function createDomHarness(html) {
  const jsonMatch = html.match(/<script type="application\/json" id="retro-data">([\s\S]*?)<\/script>/)
  assert.ok(jsonMatch, 'missing <script type="application/json" id="retro-data">')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length, 1, 'expected exactly one inline executable <script>')
  const appScript = scripts[0][1]

  const elements = new Map()
  const docListeners = new Map()

  function makeEl(id, tag = 'div') {
    const attrs = new Map()
    const listeners = new Map()
    return {
      id,
      tagName: tag.toUpperCase(),
      innerHTML: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      open: false,
      dataset: {},
      selectionStart: 0,
      focused: false,
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute(k) { return attrs.get(k) ?? null },
      removeAttribute(k) { attrs.delete(k) },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, [])
        listeners.get(type).push(fn)
      },
      dispatch(type, evt = {}) {
        for (const fn of listeners.get(type) || []) fn(evt)
      },
      showModal() { this.open = true },
      close() {
        if (!this.open) return
        this.open = false
        this.dispatch('close')
      },
      focus() {
        this.focused = true
        document.activeElement = this
      },
      scrollIntoView() {},
      querySelector(sel) {
        if (sel === '#draftApplyBtn' || sel === '.chosen') return null
        return null
      },
      closest() { return null }
    }
  }

  for (const id of ['hdrSnap', 'head', 'tabs', 'content', 'modal', 'draftChoices', 'draftCount', 'draftPreview', 'draftApplyBtn', 'workQuery', 'projectSelect', 'draftProject', 'draftLookup']) {
    elements.set(id, makeEl(id, id === 'modal' ? 'dialog' : 'div'))
  }
  const retroDataEl = makeEl('retro-data', 'script')
  retroDataEl.textContent = jsonMatch[1]
  elements.set('retro-data', retroDataEl)

  const document = {
    activeElement: null,
    getElementById(id) { return elements.get(id) || null },
    contains(el) { return Boolean(el) },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    emit(type, evt) {
      for (const fn of docListeners.get(type) || []) fn(evt)
    }
  }

  const sandbox = {
    document,
    location: { hash: '' },
    Intl,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    console
  }
  vm.runInNewContext(appScript, sandbox)

  function clickAction(action, value = '') {
    const btnEl = {
      dataset: { action, value: String(value) },
      disabled: false,
      focus() { this.focused = true; document.activeElement = this },
      closest(sel) { return sel === 'button[data-action]' ? btnEl : null }
    }
    document.activeElement = btnEl
    document.emit('click', { target: btnEl })
    return btnEl
  }

  function changeEl(id, value, extra = {}) {
    const target = { id, value, ...extra }
    document.emit('change', { target })
  }

  function inputEl(id, value) {
    const target = { id, value, selectionStart: value.length }
    document.emit('input', { target })
  }

  function pressKey(key, extra = {}) {
    let prevented = false
    document.emit('keydown', { key, preventDefault() { prevented = true }, ...extra })
    return prevented
  }

  return { elements, document, clickAction, changeEl, inputEl, pressKey, jsonData: JSON.parse(jsonMatch[1]) }
}

test('P18: serializeSafeJson escapes </script>, <, >, &, U+2028, U+2029 and HTML has zero external links / XSS', () => {
  const payloadStr = '</script><img src=x onerror=alert(1)>&\u2028\u2029'
  const safe = serializeSafeJson({ s: payloadStr })
  assert.ok(!safe.includes('<'))
  assert.ok(!safe.includes('>'))
  assert.ok(!safe.includes('&'))
  assert.ok(!safe.includes('\u2028'))
  assert.ok(!safe.includes('\u2029'))
  assert.deepEqual(JSON.parse(safe), { s: payloadStr })

  const bundle = makeSanitizedBundle({ xssPayload: true, includeBrokenRef: true })
  const ev = evaluateFromBundle({
    bundle,
    target: { project: 'all', projects: ['acme/alpha', 'acme/beta'], windowStart: new Date(T0).toISOString(), windowEnd: new Date(T_END).toISOString() },
    windowBounds: { strictFilter: true, startMs: T0, endMs: T_END },
    snapshotAt: new Date(T_END).toISOString(),
    timezone: 'UTC',
    includeFactSet: true
  })
  const html = renderHtmlReport(ev)

  // Strictly offline: no external stylesheet/script/img/font URLs
  assert.doesNotMatch(html, /<(?:script|link|img|iframe)[^>]+(?:src|href)=["']https?:/i)
  assert.doesNotMatch(html, /fonts\.googleapis\.com|cdn\.jsdelivr|unpkg\.com/i)
  // XSS tag must NOT appear unescaped anywhere in HTML
  assert.ok(!html.includes('</script><img src=x onerror=alert(1)>'))
  assert.ok(!html.includes('<script>evil()</script>'))
  // Responsive breakpoints present
  assert.match(html, /@media\(max-width:950px\)/)
  assert.match(html, /@media\(max-width:700px\)/)
  assert.match(html, /@media\(max-width:620px\)/)
  assert.match(html, /@media\(max-width:420px\)/)
  assert.match(html, /overflow-x:\s*auto/)
  assert.match(html, /font-variant-numeric:\s*tabular-nums/)

  const h = createDomHarness(html)
  // Overview & Work escape XSS titles safely
  h.clickAction('tab', 1)
  assert.ok(h.elements.get('content').innerHTML.includes('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(!h.elements.get('content').innerHTML.includes('<img src=x onerror=alert(1)>'))

  // Broken evidence ref retains source type, full ID, line number, and missing notice
  h.clickAction('eventDetail', 'ev_guard_01')
  const modalHtml = h.elements.get('modal').innerHTML
  assert.match(modalHtml, /event_log/)
  assert.match(modalHtml, /events\.jsonl:L99/)
  assert.match(modalHtml, /无法定位/)
  assert.match(modalHtml, /log rotated/)

  // Escape closes modal and restores focus to the opener button!
  h.clickAction('closeModal')
  assert.equal(h.elements.get('modal').open, false)
  const triggerBtn = h.clickAction('eventDetail', 'ev_guard_01')
  assert.equal(h.elements.get('modal').open, true)
  h.pressKey('Escape')
  assert.equal(h.elements.get('modal').open, false)
  assert.equal(h.document.activeElement, triggerBtn)

  // All 5 tabs render non-empty content and ArrowRight cycles tabs
  assert.match(h.elements.get('tabs').innerHTML, /role="tablist"|data-action="tab"/)
  for (let i = 0; i < 5; i++) {
    h.clickAction('tab', i)
    assert.ok(h.elements.get('content').innerHTML.length > 50, `tab ${i} empty`)
  }
  const tabEl = { closest: sel => sel === '[role="tab"]' ? tabEl : null }
  h.clickAction('tab', 0)
  h.pressKey('ArrowRight', { target: tabEl })
  assert.match(h.elements.get('tabs').innerHTML, /id="tab-work"[^>]*aria-selected="true"/)
})

test('P01 + P17: CLI, JSON, Markdown and HTML (inlined v2 engine) match 100%, including scope picker recomputation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-html-p01-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bundlePath = join(dir, 'bundle.json')
  const htmlPath = join(dir, 'report.html')
  writeFileSync(bundlePath, JSON.stringify(makeSanitizedBundle()))

  const cliRes = spawnSync(process.execPath, [
    evalScript,
    '--projects', 'all',
    '--bundle', bundlePath,
    '--since-hours', '24',
    '--until-hours', '0',
    '--snapshot-at', new Date(T_END).toISOString(),
    '--timezone', 'UTC',
    '--out', dir,
    '--no-gh',
    '--no-ledger',
    '--report',
    '--html', htmlPath,
    '--json'
  ], { encoding: 'utf8' })
  assert.equal(cliRes.status, 0, cliRes.stderr)
  const json = JSON.parse(cliRes.stdout)
  assert.equal(json.formulaVersion, FORMULA_VERSION)
  assert.equal(json.isRange, true, 'acme/beta#1 pending_receipt creates M09 range')
  assert.ok(!('factSet' in json), 'CLI --json output stays compact without raw factSet')
  assert.ok(existsSync(htmlPath))
  assert.ok(existsSync(json.paths.report))

  const md = readFileSync(json.paths.report, 'utf8')
  const html = readFileSync(htmlPath, 'utf8')
  const expectedRange = `${json.scoreLow}–${json.scoreHigh}`
  assert.ok(md.includes(expectedRange), `Markdown missing range ${expectedRange}`)

  const h = createDomHarness(html)
  // Initial HTML score ring & KPIs match JSON exactly
  assert.ok(h.elements.get('content').innerHTML.includes(expectedRange))
  assert.ok(h.elements.get('content').innerHTML.includes(`$${json.windowResources.tokens.estimatedCostUsd.toFixed(2)}`))
  assert.ok(h.elements.get('content').innerHTML.includes(String(json.commonCount) + '/' + String(json.totalMerged)))

  // Compare filtered CLI run for acme/alpha [run_w1, run_w2] vs interactive HTML Scope Picker!
  const alphaCli = spawnSync(process.execPath, [
    evalScript,
    '--project', 'acme/alpha',
    '--scope-kind', 'flow',
    '--select', 'run_w1,run_w2',
    '--bundle', bundlePath,
    '--since-hours', '24',
    '--until-hours', '0',
    '--snapshot-at', new Date(T_END).toISOString(),
    '--timezone', 'UTC',
    '--out', dir,
    '--no-gh',
    '--no-ledger',
    '--json'
  ], { encoding: 'utf8' })
  assert.equal(alphaCli.status, 0, alphaCli.stderr)
  const alphaJson = JSON.parse(alphaCli.stdout)

  // Open scope picker: Clear disables apply button; Cancel preserves previous view
  h.clickAction('openScope')
  h.clickAction('draftClear')
  assert.equal(h.elements.get('draftApplyBtn').disabled, true)
  h.clickAction('closeModal')
  assert.ok(h.elements.get('content').innerHTML.includes(expectedRange), 'cancel must preserve previous view')

  // Switch project in picker (clears stale selections), select flow mode, search, pick matching, apply
  h.clickAction('openScope')
  h.changeEl('draftProject', 'acme/alpha')
  assert.equal(h.elements.get('draftApplyBtn').disabled, false)
  // Search nonexistent term -> empty hint
  h.inputEl('draftLookup', 'does-not-exist-xyz')
  assert.match(h.elements.get('draftChoices').innerHTML, /没有匹配项/)
  // Search alpha -> select matching -> apply
  h.inputEl('draftLookup', 'alpha')
  h.clickAction('draftMatch')
  h.clickAction('draftApply')
  assert.ok(h.elements.get('content').innerHTML.includes(alphaJson.score.toFixed(1)), `HTML filtered score mismatch, expected ${alphaJson.score.toFixed(1)}`)
  assert.ok(h.elements.get('content').innerHTML.includes(`$${alphaJson.windowResources.tokens.estimatedCostUsd.toFixed(2)}`))
  // Verify sensitivity table on Resources tab shows 60s/120s/300s
  h.clickAction('tab', 2)
  h.clickAction('costMode', 'money')
  const moneyHtml = h.elements.get('content').innerHTML
  assert.match(moneyHtml, /60s/)
  assert.match(moneyHtml, /120s/)
  assert.match(moneyHtml, /300s/)
  assert.match(moneyHtml, /model-unpriced/)
  // Verify M10 cross-PR dedupe note in Owner tab
  h.clickAction('resetScope')
  h.clickAction('tab', 2)
  h.clickAction('costMode', 'owner')
  assert.match(h.elements.get('content').innerHTML, /按消息 ID 去重/)
  assert.match(h.elements.get('content').innerHTML, /例行合并许可/)
})

test('P08: Bottleneck tab preserves phase sum === row duration, layout toggle invariance, and double peak concurrency', () => {
  const bundle = makeSanitizedBundle()
  const ev = evaluateFromBundle({
    bundle,
    target: { project: 'all', projects: ['acme/alpha', 'acme/beta'], windowStart: new Date(T0).toISOString(), windowEnd: new Date(T_END).toISOString() },
    windowBounds: { strictFilter: true, startMs: T0, endMs: T_END },
    snapshotAt: new Date(T_END).toISOString(),
    timezone: 'UTC',
    includeFactSet: true
  })

  // Phase sum strictly equals row duration across both window and full modes
  for (const mode of ['window', 'full']) {
    for (const tl of ev.timelines[mode]) {
      const sum = tl.segments.reduce((s, seg) => s + seg.durationMs, 0)
      assert.equal(sum, tl.rowDurationMs, `${tl.deliveryKey} (${mode}) phase sum != rowDurationMs`)
    }
  }
  // Double peak concurrency of 3 overlapping PRs (alpha#1, alpha#2, beta#1)
  assert.equal(ev.timelines.waitConcurrency.window.peakCount, 3)
  assert.equal(ev.timelines.waitConcurrency.window.peaks.length, 2)

  // Also sanity-check direct splitTimelinePhases export matches cross-window span recovery
  const alpha2Win = ev.timelines.window.find(r => r.deliveryKey === 'acme/alpha#2')
  const alpha2Full = ev.timelines.full.find(r => r.deliveryKey === 'acme/alpha#2')
  assert.ok(alpha2Full.rowDurationMs > alpha2Win.rowDurationMs)
  assert.equal(alpha2Win.crossWindow, true)
  assert.deepEqual(alpha2Full.segments.reduce((s, x) => s + x.durationMs, 0), splitTimelinePhases(bundle.deliveries[1], { windowStartMs: T0, windowEndMs: T_END, mode: 'full' }).rowDurationMs)

  const html = renderHtmlReport(ev, { defaultTab: 'cost/time' })
  const h = createDomHarness(html)
  const clockHtml = h.elements.get('content').innerHTML
  assert.match(clockHtml, /3 笔同时待回复峰值/)
  assert.match(clockHtml, /换树复验共/)
  assert.match(clockHtml, /完整 9 阶段排行/)
  const totalMatchClock = clockHtml.match(/累计 PR 历时 [^<]+/)?.[0]

  // Switch layout to rank -> numeric totals stay identical
  h.clickAction('layout', 'rank')
  const rankHtml = h.elements.get('content').innerHTML
  const totalMatchRank = rankHtml.match(/累计 PR 历时 [^<]+/)?.[0]
  assert.equal(totalMatchRank, totalMatchClock)

  // Click peak detail -> lists all 3 overlapping PRs
  h.clickAction('layout', 'clock')
  h.clickAction('peakDetail', '0')
  const peakModal = h.elements.get('modal').innerHTML
  assert.match(peakModal, /acme\/alpha#1/)
  assert.match(peakModal, /acme\/alpha#2/)
  assert.match(peakModal, /acme\/beta#1/)

  // Switch to full trace -> cross-window total grows
  h.clickAction('clockMode', 'full')
  assert.notEqual(h.elements.get('content').innerHTML.match(/累计 PR 历时 [^<]+/)?.[0], totalMatchClock)
})

test('P15: single Session and no-merge Flow hide empty PR sections while preserving cost, risk, and gaps', () => {
  const bundle = makeSanitizedBundle({ includeEmptyFlow: true })
  const ev = evaluateFromBundle({
    bundle,
    target: { project: 'all', projects: ['acme/alpha', 'acme/beta'], windowStart: new Date(T0).toISOString(), windowEnd: new Date(T_END).toISOString() },
    windowBounds: { strictFilter: true, startMs: T0, endMs: T_END },
    snapshotAt: new Date(T_END).toISOString(),
    timezone: 'UTC',
    includeFactSet: true
  })
  const html = renderHtmlReport(ev)
  const h = createDomHarness(html)

  // Filter to no-merge Flow (has P0 wrong_env event and $0.20 cost, 0 PRs)
  h.clickAction('openScope')
  h.clickAction('draftClear')
  h.inputEl('draftLookup', 'run_nomerge')
  h.clickAction('draftMatch')
  h.clickAction('draftApply')
  const nmOverview = h.elements.get('content').innerHTML
  assert.match(nmOverview, /无合入/)
  assert.match(nmOverview, /wrong_env/)
  assert.match(nmOverview, /\$0\.20/)
  assert.ok(!nmOverview.includes('等待与历时摘要'), 'no-merge flow should hide empty wait summary')
  h.clickAction('tab', 1)
  assert.ok(!h.elements.get('content').innerHTML.includes('>PR ('), 'no-merge flow should hide PR granularity')
  h.clickAction('tab', 2)
  assert.ok(!h.elements.get('content').innerHTML.includes('Owner 介入'), 'no-merge flow should hide empty Owner tab')
  assert.match(h.elements.get('content').innerHTML, /会话工时排行/)

  // Switch granularity to Session and pick single session linked to alpha#1 -> must NOT inherit PR score
  h.clickAction('openScope')
  h.clickAction('draftMode', 'session')
  h.clickAction('draftClear')
  h.inputEl('draftLookup', 'sess-alpha-init-0001')
  h.clickAction('draftMatch')
  h.clickAction('draftApply')
  h.clickAction('tab', 0)
  const sOverview = h.elements.get('content').innerHTML
  assert.match(sOverview, /不继承 PR 分|不继承整笔 PR 评分/)
  assert.match(sOverview, /\$2\.00/)
  h.clickAction('tab', 2)
  assert.ok(!h.elements.get('content').innerHTML.includes('class="tline"'), 'session scope must hide PR timeline lanes')
  assert.ok(!h.elements.get('content').innerHTML.includes('<h2>交付时间线</h2>'), 'session scope must hide PR timeline panel')
  assert.match(h.elements.get('content').innerHTML, /会话工时排行/)
})

test('renderHtmlReport gracefully renders legacy/slim payload without factSet', () => {
  const slim = {
    schemaVersion: '1.0.0',
    formulaVersion: '2.0.0',
    status: 'needs_evidence',
    displayLabel: '待补证',
    target: { project: 'legacy-demo', windowLabel: '7d' },
    alertPolicy: { legacyThresholdsSuspended: true, note: '旧版 75/60/-8 阈值已挂起。' },
    confidence: { level: 'Low', score: 20, blindSpots: ['request_level_granularity_missing'] }
  }
  const html = renderHtmlReport(slim)
  const h = createDomHarness(html)
  assert.match(h.elements.get('head').innerHTML, /精简快照/)
  assert.match(h.elements.get('content').innerHTML, /待补证/)
  assert.match(h.elements.get('content').innerHTML, /legacy-demo|旧版 75\/60\/-8/)
})

test('pre-review P1 #3/#4 & P2/P3 UI polish: active session counts, adaptive PR labels, concurrency suppression, floor rounding, and readable rubric labels', () => {
  const bundle = makeSanitizedBundle()
  // Add an out-of-window session to verify KPI and draft preview count ONLY window-active sessions
  bundle.sessions.items.push({ sessionId: 'sess-outside-window', runId: 'run_alpha', repo: 'acme/alpha', startedAt: T0 - 7200_000, endedAt: T0 - 3600_000 })
  const ev = evaluateFromBundle({
    bundle,
    target: { project: 'all', projects: ['acme/alpha', 'acme/beta'], windowStart: new Date(T0).toISOString(), windowEnd: new Date(T_END).toISOString() },
    windowBounds: { strictFilter: true, startMs: T0, endMs: T_END },
    snapshotAt: new Date(T_END).toISOString(),
    timezone: 'UTC',
    includeFactSet: true
  })
  const html = renderHtmlReport(ev)
  // Static CSS / JS checks for P1 #4, P2 #5/#7/#8/#10, P3 #11/#12/#13/#14
  assert.match(html, /\.trow\{display:grid;grid-template-columns:188px minmax\(0,1fr\) 82px/)
  assert.match(html, /\.rowtitle em\{display:inline-block;white-space:nowrap;flex-shrink:0/)
  assert.match(html, /\.bar\{grid-template-columns:88px minmax\(0,1fr\) auto auto;gap:6px\}/)
  assert.match(html, /\.timecard\{[^}]*align-content:start/)
  assert.match(html, /\.redo\{display:flex;align-items:flex-start;gap:6px/)
  assert.match(html, /\.seg button\{padding:5px 8px;font-size:12px\}/)
  assert.match(html, /additional_authorization:\s*'追加授权'/)
  assert.match(html, /extra_auth:\s*'追加授权'/)

  const h = createDomHarness(html)
  const expectedActive = ev.windowResources.tokens.sessionCount
  assert.ok(ev.factSet.sessions.length > expectedActive, 'bundle should include out-of-window session')
  assert.match(h.elements.get('content').innerHTML, new RegExp(`Flow / 会话</small><strong>\\d+ / ${expectedActive}</strong>`))
  assert.match(h.elements.get('content').innerHTML, /mini mini-2x2/)

  // Draft preview matches active session count (not full bundle)
  h.clickAction('openScope')
  assert.match(h.elements.get('draftPreview').innerHTML, new RegExp(`${expectedActive} 会话`))
  h.clickAction('closeModal')

  // Work tab placeholder & scroll hint
  h.clickAction('tab', 1)
  assert.match(h.elements.get('content').innerHTML, /placeholder="搜索名称 \/ ID \/ PR"/)
  assert.match(h.elements.get('content').innerHTML, /scroll-hint/)

  // Timeline renders adaptive dk-full / dk-short labels and short mobile headers
  h.clickAction('tab', 2)
  const tlHtml = h.elements.get('content').innerHTML
  assert.match(tlHtml, /class="dk-full">alpha#1</)
  assert.match(tlHtml, /class="dk-short">a#1</)
  assert.match(tlHtml, /class="hdr-short">并发</)
  assert.match(tlHtml, /class="hdr-short">合入</)

  // Rubric tab maps dimensions to Chinese labels, blind spots to readable text, and never duplicates pending_receipt
  h.clickAction('tab', 4)
  const rubricHtml = h.elements.get('content').innerHTML
  assert.match(rubricHtml, /<td>首次质量与返修<\/td>/)
  assert.ok(!rubricHtml.includes('<td>firstPassQuality</td>'))
  assert.ok(!rubricHtml.includes('pending_receipt (pending_receipt)'))
  if (ev.confidence.blindSpots.includes('jsk_events_jsonl_missing_legacy_fallback')) {
    assert.match(rubricHtml, /缺少 jsk 事件日志（已降级回退）/)
  }

  // Resources tab uses floor Chinese units consistently
  h.clickAction('tab', 2)
  h.clickAction('costMode', 'money')
  const moneyHtml = h.elements.get('content').innerHTML
  assert.ok(!/\d+h\d+m/.test(moneyHtml), 'sensitivity table should use Chinese 时/分 instead of h/m')

  // Verify #projectSelect canonicalization + \\d blind-spot formatters directly
  const mixedPayload = {
    ...ev,
    confidence: { level: 'Medium', score: 65, blindSpots: ['attribution_conflicts:7', 'source_errors:2'] },
    factSet: {
      ...ev.factSet,
      projects: ['alpha', 'acme/alpha', 'acme/beta'],
      flows: ev.factSet.flows.map(f => f.repo === 'acme/alpha' ? { ...f, repo: 'alpha' } : f)
    }
  }
  const mixedH = createDomHarness(renderHtmlReport(mixedPayload))
  const headHtml = mixedH.elements.get('head').innerHTML
  assert.equal((headHtml.match(/<option value="acme\/alpha">/g) || []).length, 1)
  assert.ok(!headHtml.includes('<option value="alpha">'), '#projectSelect must not split alpha vs acme/alpha')
  mixedH.clickAction('tab', 4)
  const mixedRubric = mixedH.elements.get('content').innerHTML
  assert.match(mixedRubric, /会话归属冲突 7 个/)
  assert.match(mixedRubric, /采集来源错误 2 项/)
})

test('R10/R11/R13 HTML drill-down: canonical initialSelection, repo_lock vs runtime_loaded scoping, blocker/regression separation, dim per-delivery drill-down, and partialMetrics when commonCount===0', t => {
  // R10: CLI --scope-kind pr --select 1 --html matches CLI on initial open, cancel, and reset
  const dir = mkdtempSync(join(tmpdir(), 'jsk-r10-html-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bundleFile = join(dir, 'b.json')
  writeFileSync(bundleFile, JSON.stringify({
    catalog: { projects: [{ id: 'p1', name: 'alpha', repo: 'org/alpha', path: dir }], workspaces: [] },
    runs: { runs: [] },
    sessions: { items: [{ sessionId: 's1', endedAt: '2026-12-31T21:00:00Z' }] },
    requests: [],
    deliveries: [{
      repo: 'org/alpha',
      prNumber: 1,
      title: 'Drilldown PR',
      mergedAt: '2026-12-31T21:00:00Z',
      mergeTreeSha: TREE_1,
      mergeCommitSha: SHA_A,
      sessionIds: ['s1'],
      review: {
        firstVerdict: 'REQUEST_CHANGES',
        secondVerdict: 'APPROVE',
        reviewTreeSha: TREE_1,
        lastReviewReceipt: 'verified',
        originalBlockers: [
          { id: 'R1', counterexampleId: 'ce-1', entry: 'src/a.mjs:10', condition: 'empty input crash', status: 'closed', verificationReceipt: 'verified-r2' },
          { id: 'R2', counterexampleId: 'ce-2', entry: 'src/b.mjs:22', condition: 'stale cache hit', status: 'open', verificationReceipt: 'pending' }
        ],
        newRegressions: [
          { id: 'N1', counterexampleId: 'nr-1', entry: 'src/c.mjs:5', condition: 'timeout regression', status: 'new_regression', verificationReceipt: 'open' }
        ],
        reviewRounds: [
          { round: 1, verdict: 'REQUEST_CHANGES', candidateSha: SHA_B, candidateTreeSha: TREE_2, receipt: 'rev-1', newRegressionIds: ['N1'] },
          { round: 2, verdict: 'APPROVE', candidateSha: SHA_A, candidateTreeSha: TREE_1, receipt: 'rev-2', closedBlockerIds: ['R1'] }
        ],
        postReviewDelta: { kind: 'mechanical_sync', filesChanged: 1, insertions: 2, deletions: 1, verifier: 'codex-r2', receipt: 'delta-ok', exception: 'rebase_only', summary: 'rebased onto main' }
      },
      mergeGate: { status: 'pass', passTreeSha: TREE_1 },
      effort: { initial: { addedTokens: 100, proxyMs: 1000 }, rework: { addedTokens: 50, proxyMs: 500 }, hasRework: true },
      owner: { reviewed: true, rounds: [] },
      chain: { status: 'continuous' },
      reworkChains: [
        { kind: 'independent_fixer', role: 'fixer', sessionId: 'sess-fix-1', dispatchId: 'd-1', status: 'closed', receipt: 'fix-ok', successor: 'sess-fix-2' }
      ]
    }],
    events: [
      { eventId: 'bind_lock', ts: '2026-12-31T20:00:00Z', kind: 'bind', sessionId: 's1', skillHash: 'abcd', skillVersionSource: 'repo_lock' }
    ],
    runRetros: {}
  }))

  const cli = spawnSync(process.execPath, [
    evalScript, '--project', 'alpha', '--bundle', bundleFile, '--snapshot-at', '2027-01-01T00:00:00Z',
    '--since-hours', '24', '--until-hours', '0', '--scope-kind', 'pr', '--select', '1',
    '--out', dir, '--no-gh', '--no-ledger', '--html', '--json'
  ], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  const cliJson = JSON.parse(cli.stdout)
  const html = readFileSync(cliJson.paths.html, 'utf8')
  const h = createDomHarness(html)

  // Initial open matches CLI 1/1 and score
  assert.match(h.elements.get('content').innerHTML, /共同样本 1\/1/)
  assert.match(h.elements.get('content').innerHTML, new RegExp(String(cliJson.score)))

  // Open scope modal and click cancel -> unchanged
  h.clickAction('openScope')
  h.clickAction('closeModal')
  assert.match(h.elements.get('content').innerHTML, /共同样本 1\/1/)

  // Reset scope -> still 1/1 and matches CLI
  h.clickAction('resetScope')
  assert.match(h.elements.get('content').innerHTML, /共同样本 1\/1/)

  // R11: AgentKit tab shows repo_lock separately and knownSessionCount=0 / unknownSessionCount=1
  h.clickAction('tab', 3)
  const akHtml = h.elements.get('content').innerHTML
  assert.match(akHtml, /<b>0 \/ 1<\/b>/)
  assert.match(akHtml, /abcd/)

  // R13: Dim drill-down shows M02 + clickable per-delivery row
  h.clickAction('tab', 0)
  h.clickAction('dimDetail', 'firstPassQuality')
  const dimHtml = h.elements.get('modal').innerHTML
  assert.match(dimHtml, /M02/)
  assert.match(dimHtml, /org\/alpha#1/)
  assert.match(dimHtml, /1\/2/)

  // R13: Delivery detail modal displays ALL 5 sections separately (originalBlockers !== newRegressions)
  h.clickAction('deliveryDetail', 'org/alpha#1')
  const dlgHtml = h.elements.get('modal').innerHTML
  assert.match(dlgHtml, /data-section="originalBlockers"[\s\S]*src\/a\.mjs:10[\s\S]*verified-r2[\s\S]*src\/b\.mjs:22[\s\S]*open/)
  assert.match(dlgHtml, /data-section="newRegressions"[\s\S]*src\/c\.mjs:5[\s\S]*timeout regression/)
  assert.match(dlgHtml, /data-section="reviewRounds"[\s\S]*R1 · REQUEST_CHANGES[\s\S]*R2 · APPROVE/)
  assert.match(dlgHtml, /data-section="postReviewDelta"[\s\S]*codex-r2[\s\S]*rebase_only[\s\S]*rebased onto main/)
  assert.match(dlgHtml, /data-section="reworkChains"[\s\S]*independent_fixer[\s\S]*sess-fix-1[\s\S]*sess-fix-2/)

  // R13: missing M05 -> commonCount===0 (needs_evidence) MUST still render verifiable partialMetrics!
  const partialEv = evaluateFromBundle({
    bundle: {
      catalog: { projects: [{ id: 'p1', name: 'alpha', repo: 'org/alpha', path: dir }], workspaces: [] },
      runs: { runs: [] },
      sessions: { items: [{ sessionId: 's1', endedAt: '2026-12-31T21:00:00Z' }] },
      requests: [],
      deliveries: [{
        repo: 'org/alpha',
        prNumber: 7,
        mergedAt: '2026-12-31T21:00:00Z',
        mergeTreeSha: TREE_1,
        review: { firstVerdict: 'APPROVE', reviewTreeSha: TREE_1, lastReviewReceipt: 'verified' },
        mergeGate: { status: 'timeout' },
        effort: { initial: { addedTokens: 100, proxyMs: 1000 }, hasRework: false },
        owner: { reviewed: true, rounds: [] },
        chain: { status: 'continuous' }
      }],
      events: [
        { eventId: 'bind_rt', ts: '2026-12-31T20:00:00Z', kind: 'bind', sessionId: 's1', sessionLoadedHash: 'ef01', skillVersionSource: 'runtime_loaded' }
      ],
      runRetros: {}
    },
    target: { project: 'alpha', windowStart: '2026-12-31T00:00:00Z', windowEnd: '2027-01-01T00:00:00Z' },
    windowBounds: { strictFilter: true, startMs: Date.parse('2026-12-31T00:00:00Z'), endMs: Date.parse('2027-01-01T00:00:00Z') },
    snapshotAt: '2027-01-01T00:00:00Z',
    includeFactSet: true
  })
  assert.equal(partialEv.commonCount, 0)
  assert.equal(partialEv.status, 'needs_evidence')
  const ph = createDomHarness(renderHtmlReport(partialEv))
  assert.match(ph.elements.get('content').innerHTML, /可核分项（partialMetrics/)
  assert.match(ph.elements.get('content').innerHTML, /M01/)
  ph.clickAction('tab', 4)
  const pRubric = ph.elements.get('content').innerHTML
  assert.match(pRubric, /共同样本为 0（待补证）/)
  assert.match(pRubric, /可核·未合总分/)
  ph.clickAction('tab', 3)
  assert.match(ph.elements.get('content').innerHTML, /<b>1 \/ 0<\/b>/)
  assert.match(ph.elements.get('content').innerHTML, /ef01/)
})

test('R9-r3 HTML parity: subdir cwd, detached delivery, path-only P0 majorEvents/events, sessionless requests, cancel & reset', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jsk-r9r3-html-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const waPath = join(dir, 'wt-alpha')
  const wbPath = join(dir, 'wt-beta')
  const waSrc = join(waPath, 'src')
  const wbSrc = join(wbPath, 'src')
  const snap = '2027-01-01T00:00:00Z'

  const runHtmlCase = ({ sessions, requests, deliveries = [], events = [], majorEvents = [], extraArgs }) => {
    const bundleFile = join(dir, `b-${Math.random().toString(36).slice(2)}.json`)
    writeFileSync(bundleFile, JSON.stringify({
      catalog: {
        projects: [
          { id: 'p1', name: 'alpha', repo: 'org/alpha', path: dir },
          { id: 'p2', name: 'beta', repo: 'org/beta', path: dir }
        ],
        workspaces: [
          { id: 'wa', projectId: 'p1', path: waPath },
          { id: 'wb', projectId: 'p2', path: wbPath }
        ]
      },
      runs: { runs: [] },
      sessions: { items: sessions, linkCoverage: { orcaSourceStatus: 'available' } },
      requests,
      deliveries,
      events,
      majorEvents,
      runRetros: {}
    }))
    const res = spawnSync(process.execPath, [
      evalScript, ...extraArgs, '--bundle', bundleFile, '--snapshot-at', snap,
      '--since-hours', '24', '--until-hours', '0', '--out', dir, '--no-gh', '--no-ledger', '--html', '--json'
    ], { encoding: 'utf8' })
    const json = JSON.parse(res.stdout)
    const html = readFileSync(json.paths.html, 'utf8')
    return { status: res.status, json, html, h: createDomHarness(html) }
  }

  const baseSessions = (cwdA = waPath) => [
    { sessionId: 'sa', repo: 'org/alpha', cwd: cwdA, endedAt: '2026-12-31T21:00:00Z' },
    { sessionId: 'sb', repo: 'org/beta', cwd: wbPath, endedAt: '2026-12-31T21:00:00Z' }
  ]
  const baseRequests = (cwdA = waPath) => [
    { requestId: 'ra', sessionId: 'sa', repo: 'org/alpha', cwd: cwdA, timestampMs: 1798750800000, inputTokens: 1, outputTokens: 0 },
    { requestId: 'rb', sessionId: 'sb', repo: 'org/beta', cwd: wbPath, timestampMs: 1798750800000, inputTokens: 1000, outputTokens: 0 }
  ]

  // No-delivery subdir cwd = wa/src -> HTML keeps 1 token & 1 session on initial open, cancel, and reset
  const sub = runHtmlCase({ sessions: baseSessions(waSrc), requests: baseRequests(waSrc), extraArgs: ['--worktree', waPath] })
  assert.equal(sub.status, 0)
  assert.match(sub.h.elements.get('content').innerHTML, /<small>Flow \/ 会话<\/small><strong>0 \/ 1<\/strong>/)
  assert.match(sub.h.elements.get('content').innerHTML, /<small>新增 token<\/small><strong>1<\/strong>/)
  sub.h.clickAction('openScope')
  sub.h.clickAction('draftClear')
  assert.equal(sub.h.elements.get('draftApplyBtn').disabled, true)
  sub.h.clickAction('closeModal')
  assert.match(sub.h.elements.get('content').innerHTML, /<small>新增 token<\/small><strong>1<\/strong>/)
  sub.h.clickAction('resetScope')
  assert.match(sub.h.elements.get('content').innerHTML, /<small>新增 token<\/small><strong>1<\/strong>/)

  // Path-only P0 majorEvent on wa (and wa/src) -> ALERT on initial open, cancel, and reset; wb -> HEALTHY
  for (const wt of [waPath, waSrc]) {
    const p0 = runHtmlCase({
      sessions: baseSessions(),
      requests: baseRequests(),
      majorEvents: [{ eventId: 'e', kind: 'wrong_env', severity: 'P0', ts: '2026-12-31T21:00:00Z', worktree: wt }],
      extraArgs: ['--worktree', waPath]
    })
    assert.equal(p0.status, 2)
    assert.match(p0.h.elements.get('content').innerHTML, /ALERT \(exit 2\)/)
    p0.h.clickAction('openScope')
    p0.h.clickAction('closeModal')
    assert.match(p0.h.elements.get('content').innerHTML, /ALERT \(exit 2\)/)
    p0.h.clickAction('resetScope')
    assert.match(p0.h.elements.get('content').innerHTML, /ALERT \(exit 2\)/)
  }

  const other = runHtmlCase({
    sessions: baseSessions(),
    requests: baseRequests(),
    majorEvents: [{ eventId: 'e', kind: 'wrong_env', severity: 'P0', ts: '2026-12-31T21:00:00Z', worktree: wbPath }],
    extraArgs: ['--worktree', waPath]
  })
  assert.equal(other.status, 0)
  assert.match(other.h.elements.get('content').innerHTML, /HEALTHY \(exit 0\)/)

  // Explicit --projects all + --scope-kind worktree --select wa -> HTML initial = ALERT & 1 token; resetScope -> 1001 tokens
  const allSel = runHtmlCase({
    sessions: baseSessions(waSrc),
    requests: baseRequests(waSrc),
    majorEvents: [{ eventId: 'e', kind: 'wrong_env', severity: 'P0', ts: '2026-12-31T21:00:00Z', worktree: waSrc }],
    events: [{ eventId: 'ev_w', ts: '2026-12-31T20:30:00Z', kind: 'bind', skillHash: 'abcd', skillVersionSource: 'repo_lock', worktree: waSrc }],
    extraArgs: ['--projects', 'all', '--scope-kind', 'worktree', '--select', waPath]
  })
  assert.equal(allSel.status, 2)
  assert.match(allSel.h.elements.get('content').innerHTML, /ALERT \(exit 2\)/)
  assert.match(allSel.h.elements.get('content').innerHTML, /<small>新增 token<\/small><strong>1<\/strong>/)
  // Work tab counts canonicalized subdir event onto wa
  allSel.h.clickAction('tab', 1)
  allSel.h.clickAction('workMode', 'worktree')
  assert.match(allSel.h.elements.get('content').innerHTML, /org\/alpha::wt-alpha[\s\S]*<td>1<\/td>/)
  // AgentKit tab retains repo_lock evidence from path-only event
  allSel.h.clickAction('tab', 3)
  assert.match(allSel.h.elements.get('content').innerHTML, /abcd/)
  // Reset restores full snapshot (1001 tokens exact in Cost/Money tab, 1.0k compact in Overview)
  allSel.h.clickAction('tab', 0)
  allSel.h.clickAction('resetScope')
  assert.match(allSel.h.elements.get('content').innerHTML, /<small>新增 token<\/small><strong>1\.0k<\/strong>/)
  assert.match(allSel.h.elements.get('content').innerHTML, /ALERT \(exit 2\)/)
  allSel.h.clickAction('tab', 2)
  allSel.h.clickAction('costMode', 'money')
  assert.match(allSel.h.elements.get('content').innerHTML, /<small>新增 token（不含缓存读）<\/small><b>1,001<\/b>/)
  allSel.h.clickAction('tab', 0)
  // Project dropdown switch to org/alpha retains path-only P0 on wa/src
  allSel.h.changeEl('projectSelect', 'org/alpha')
  assert.match(allSel.h.elements.get('content').innerHTML, /ALERT \(exit 2\)/)

  // Sessionless path-only request (cwd = wa/src) renders 1 token in HTML under --worktree wa
  const sessless = runHtmlCase({
    sessions: [],
    requests: [
      { requestId: 'r_wa', sessionId: null, repo: 'org/alpha', cwd: waSrc, timestampMs: 1798750800000, inputTokens: 1, outputTokens: 0 },
      { requestId: 'r_wb', sessionId: null, repo: 'org/beta', cwd: wbSrc, timestampMs: 1798750800000, inputTokens: 1000, outputTokens: 0 }
    ],
    extraArgs: ['--worktree', waPath]
  })
  assert.equal(sessless.status, 0)
  assert.match(sessless.h.elements.get('content').innerHTML, /<small>新增 token<\/small><strong>1<\/strong>/)
})
