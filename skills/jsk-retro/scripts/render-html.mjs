/**
 * Self-contained offline interactive HTML report generator for /jsk-retro v2.
 * Pure Node ESM, zero external dependencies, zero network/CDN links.
 * Inlines the authoritative pure v2 scoring/timeline engine extracted directly
 * from ./score-engine.mjs so interactive filtering, sensitivity recomputation,
 * CLI, JSON, and Markdown share ONE exact formula.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FORMULA_VERSION } from './score-engine.mjs'

const V2_START_MARKER = '// === JSK-RETRO V2 PURE ENGINE START ==='
const V2_END_MARKER = '// === JSK-RETRO V2 PURE ENGINE END ==='

let cachedV2EngineSource = null

/**
 * Escapes untrusted text for safe insertion into HTML text nodes and quoted attributes.
 */
export function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => {
    if (ch === '&') return '&amp;'
    if (ch === '<') return '&lt;'
    if (ch === '>') return '&gt;'
    if (ch === '"') return '&quot;'
    return '&#39;'
  })
}

/**
 * Serializes JSON safely for embedding inside <script type="application/json">.
 * Prevents </script> injection and JS line-separator syntax hazards.
 */
export function serializeSafeJson(data) {
  const raw = JSON.stringify(data === undefined ? null : data)
  return String(raw)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/**
 * Reads and strips `export` keywords from the marked pure v2 engine section of score-engine.mjs.
 * Wrapped in an IIFE taking FORMULA_VERSION so browser JS executes the exact single-source formula.
 */
export function extractV2EngineSource() {
  if (cachedV2EngineSource) return cachedV2EngineSource
  const scoreEnginePath = join(dirname(fileURLToPath(import.meta.url)), 'score-engine.mjs')
  const full = readFileSync(scoreEnginePath, 'utf8')
  const startIdx = full.indexOf(V2_START_MARKER)
  const endIdx = full.indexOf(V2_END_MARKER)
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    throw new Error('score-engine.mjs 缺少 V2 PURE ENGINE 边界标记，无法内联唯一评分公式')
  }
  const body = full
    .slice(startIdx + V2_START_MARKER.length, endIdx)
    .replace(/^export\s+/gm, '')
    .replace(/<\/script/gi, '<\\/script')
  cachedV2EngineSource = `const V2 = (function(FORMULA_VERSION){\n${body}\nreturn {\n  FORMULA_VERSION,\n  DEFAULT_PROXY_GAP_MS,\n  PROXY_SENSITIVITY_GAPS_MS,\n  PHASE_PRIORITY,\n  V2_DIMENSIONS,\n  V2_METRICS,\n  computeProxyHours,\n  computeProxySensitivity,\n  splitTimelinePhases,\n  computeWaitConcurrency,\n  v2DetectSubstantiveRevision,\n  scoreDeliveries,\n  renderV2MarkdownReport\n};\n})(${serializeSafeJson(FORMULA_VERSION)});`
  return cachedV2EngineSource
}

function normalizeDefaultTab(raw) {
  if (raw === undefined || raw === null || raw === '') return { tab: 0, costMode: 'time' }
  if (typeof raw === 'number' && raw >= 0 && raw <= 4) return { tab: raw, costMode: 'time' }
  const s = String(raw).trim().toLowerCase()
  if (s === 'overview' || s === '0') return { tab: 0, costMode: 'time' }
  if (s === 'work' || s === '1') return { tab: 1, costMode: 'time' }
  if (s === 'cost' || s === '2' || s === 'cost/time' || s === 'bottleneck' || s === 'time') return { tab: 2, costMode: 'time' }
  if (s === 'cost/money' || s === 'money' || s === 'resources') return { tab: 2, costMode: 'money' }
  if (s === 'cost/owner' || s === 'owner') return { tab: 2, costMode: 'owner' }
  if (s === 'agentkit' || s === 'agent-kit' || s === '3') return { tab: 3, costMode: 'time' }
  if (s === 'rubric' || s === 'evidence' || s === '4') return { tab: 4, costMode: 'time' }
  return { tab: 0, costMode: 'time' }
}

const REPORT_CSS = `
:root{--bg:#f5f6f3;--ink:#172e30;--muted:#5d7071;--line:#e0e6e2;--accent:#007864;--sub:#e1f2eb;--clay:#b6472b;--warm:#fff0e9;--amber:#946108;--amber-bg:#fdf4db}
*{box-sizing:border-box}
html,body{max-width:100%;overflow-x:hidden}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
button,select,input{font:inherit;color:inherit;accent-color:var(--accent)}
button,select{cursor:pointer}
button{background:none;border:none;padding:0;text-align:inherit}
button:hover{color:var(--accent)}
:focus-visible{outline:3px solid #32baa0;outline-offset:2px}
button:disabled{opacity:.45;cursor:not-allowed}
small,.small{font-size:12px;color:var(--muted)}
b,strong,h1,h2,h3{font-weight:650}
h1,h2,h3,p{margin:0}
h1{font-size:28px;letter-spacing:-.8px;line-height:1.25;overflow-wrap:anywhere}
h2{font-size:17px;letter-spacing:-.2px}
h3{font-size:15px}
p{line-height:1.7}
code,.id{font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
svg{vertical-align:middle;flex:none}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}
.wrap{width:min(1200px,94%);margin:0 auto}
header{background:#102d30;color:#eff8f5}
header .wrap{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:56px;padding:8px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;font-size:18px;letter-spacing:-.4px;white-space:nowrap}
.brand i{color:#6bd5b5;font-style:normal}
.brand .sub{font-weight:400;font-size:13px;color:#b9d0cd;border-left:1px solid #436062;padding-left:12px;margin-left:2px}
header small{color:#b9d0cd;text-align:right}
.head{padding:24px 0 16px;display:flex;align-items:flex-end;justify-content:space-between;gap:14px;flex-wrap:wrap}
.head-meta{display:grid;gap:5px;min-width:0;max-width:740px}
.head-meta p{color:var(--muted);font-size:13px;overflow-wrap:anywhere}
.boundary-note{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--muted)}
.filters,.row,.between,.line,.seg,.stack{display:flex;align-items:center;gap:10px}
.between{justify-content:space-between}
.filters,.line{flex-wrap:wrap;gap:8px}
.stack{flex-direction:column;align-items:stretch;gap:16px}
select,input[type=search],.btn{padding:8px 12px;border:1px solid #d3ddd7;border-radius:9px;background:#fff;min-height:38px;max-width:100%}
.btn,.link{font-weight:550;font-size:13px}
.btn:hover{border-color:#649e90}
.primary{color:#fff;background:var(--accent);border-color:var(--accent)}
.primary:hover:not(:disabled){background:#06584f;color:#fff}
.link{color:var(--accent);font-weight:600}
.link:hover{text-decoration:underline}
.tabs{display:flex;gap:24px;border-bottom:1px solid #d6dfd9;margin-bottom:18px;overflow-x:auto;scrollbar-width:none}
.tabs::-webkit-scrollbar{display:none}
.tabs button{padding:10px 2px 12px;border-bottom:3px solid transparent;font-weight:550;color:var(--muted);white-space:nowrap;flex-shrink:0}
.tabs button.on{color:var(--accent);border-color:var(--accent)}
.tabs button:hover{color:var(--ink)}
.content{min-height:360px}
.panel{background:#fff;border:1px solid var(--line);border-radius:14px;box-shadow:0 2px 4px #102d3006;overflow:hidden;min-width:0}
.pad{padding:20px 22px}
.boxhead{padding:18px 22px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.grid{display:grid;gap:16px;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr)}
.hero{display:grid;gap:16px;grid-template-columns:minmax(320px,.82fr) minmax(0,1.35fr)}
.stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:0;padding:16px 0}
.stat{padding:0 20px;border-right:1px solid var(--line);min-width:0}
.stat:last-child{border-right:0}
.stat strong{display:block;font-size:23px;letter-spacing:-.6px;line-height:1.25;margin-top:4px;overflow-wrap:anywhere}
.stat small{display:block;margin-top:2px;font-size:12px}
.score{background:radial-gradient(ellipse at top right,#205354 0,transparent 74%),#113639;color:#fff;padding:22px 24px;display:flex;flex-direction:column;justify-content:space-between;border:0}
.score small,.score .small{color:#b9d6d2}
.score .eyebrow{font-size:12px;color:#9fe7cc}
.ring{display:grid;place-items:center;width:128px;height:128px;flex:none;position:relative}
.ring svg{position:absolute;transform:rotate(-90deg)}
.ring b{font-size:32px;letter-spacing:-1.2px;line-height:1.15;display:block}
.ring b.range-val{font-size:21px;letter-spacing:-.5px}
.ring b.text-val{font-size:15px;letter-spacing:0;line-height:1.3;padding:0 12px}
.ring div{text-align:center;z-index:1}
.ring small{display:block;font-size:11px;margin-top:2px}
.score .mid-row{display:flex;align-items:center;gap:20px;margin:14px 0}
.score h3{font-size:17px;line-height:1.4;margin-bottom:4px}
.score p{color:#d3e6e1;font-size:13px}
.score .foot{border-top:1px solid #ffffff26;padding-top:12px;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;color:#b9d6d2}
.bars{display:grid;gap:12px;margin-top:12px}
.bar{display:grid;grid-template-columns:138px minmax(0,1fr) 74px 56px;gap:12px;align-items:center;font-size:13px;width:100%;padding:4px 6px;border-radius:8px}
.bar:hover{background:#f5f8f6}
.bar b{text-align:right;font-size:14px;white-space:nowrap}
.bar small{text-align:right;white-space:nowrap}
.track{height:8px;border-radius:8px;background:#eef1ee;overflow:hidden;min-width:0}
.track i{height:100%;border-radius:8px;display:block}
.good{color:var(--accent)}
.bad{color:var(--clay)}
.mid{color:var(--amber)}
.dim{color:var(--muted)}
.chip{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:1.5;padding:2px 8px;border-radius:6px;background:#edf1f1;color:#4a5f5f;white-space:nowrap;max-width:100%}
.chip.good{color:#006b54;background:var(--sub)}
.chip.bad{color:var(--clay);background:var(--warm)}
.chip.mid{color:var(--amber);background:var(--amber-bg)}
.chip.dim{color:var(--muted);background:#edf1f1}
.chip.filter-btn{border:1px solid #d7e0db;background:#fff;padding:4px 10px;border-radius:999px;cursor:pointer}
.chip.filter-btn.on{background:var(--sub);border-color:var(--accent);color:#00634e;font-weight:600}
.list{padding:0 22px 10px}
.item{width:100%;padding:13px 0;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;border-top:1px solid var(--line);overflow-wrap:anywhere}
.item:hover b{color:var(--accent)}
.item .grow{flex:1;min-width:0;display:grid;gap:3px}
.item p{font-size:13px;color:#4e6363;margin:0}
.amount{text-align:right;flex:none;white-space:nowrap}
.amount b{display:block}
.hint{background:#eef5f1;padding:11px 15px;border-radius:10px;color:#274f47;font-size:13px;line-height:1.65;overflow-wrap:anywhere}
.hint.warn{background:var(--warm);color:#8a331d;border:1px solid #f4cfc4}
.hint.amber{background:var(--amber-bg);color:#754c04;border:1px solid #eed9a2}
.tip{font-size:12px;line-height:1.6;color:var(--muted)}
.seg{background:#e9eeeb;border-radius:9px;padding:3px;gap:2px;max-width:100%;overflow-x:auto}
.seg button{padding:6px 12px;white-space:nowrap;font-size:13px;color:var(--muted);border-radius:7px;flex-shrink:0}
.seg button.on{color:var(--ink);font-weight:650;background:#fff;box-shadow:0 1px 4px #233b3421}
.scroll{overflow-x:auto;max-width:100%}
.scroll-hint{display:none}
table{border-collapse:collapse;width:100%;text-align:left;font-size:13px}
th,td{padding:11px 14px;border-top:1px solid var(--line);vertical-align:top;white-space:nowrap}
th{background:#f7f9f7;font-size:12px;color:var(--muted);font-weight:600;border-top:0}
td.wraptext{white-space:normal;min-width:180px;max-width:360px;overflow-wrap:anywhere}
td small{display:block;margin-top:2px;white-space:normal}
tbody tr:hover td{background:#f9fbfa}
.empty{padding:28px 18px;text-align:center;color:var(--muted)}
.ref-badge{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--line);border-radius:6px;padding:3px 8px;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:#f8faf9;color:#354e4f;overflow-wrap:anywhere;max-width:100%;white-space:normal}
.ref-badge.missing{border-color:#e8c5bb;background:var(--warm);color:#8f3720}
.mini{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(130px,100%),1fr));gap:8px}
.mini.mini-2x2{grid-template-columns:repeat(2,minmax(0,1fr))}
.mini span{background:#f5f7f5;padding:10px 12px;border-radius:8px;min-width:0;overflow-wrap:anywhere}
.mini b{display:block;font-size:16px;margin-top:2px}
.hist{display:flex;align-items:flex-end;gap:3px;height:68px;padding:4px 0}
.tick{flex:1;height:100%;display:flex;align-items:flex-end;background:#f1f5f2;border-radius:3px;min-width:4px}
.tick span{display:block;width:100%;background:#348f80;border-radius:3px}
.tick:hover{box-shadow:0 0 0 2px var(--accent)}
.timehead{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.highlights{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(250px,100%),1fr));gap:14px}
.timecard{padding:15px 18px;display:grid;gap:6px;text-align:left;align-content:start}
.timecard:hover{border-color:#7ba39a}
.timevalue{font-size:25px;line-height:1.25;font-weight:650;letter-spacing:-.5px}
.timevalue span{font-size:14px;margin-left:8px;color:var(--muted);font-weight:500;letter-spacing:0}
.timecard .track{height:6px}
.tdot{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;flex:none;vertical-align:middle}
.timebody{padding:0 22px 18px}
.legend{display:flex;gap:6px 14px;align-items:center;flex-wrap:wrap;font-size:12px;margin-bottom:10px}
.legend button{color:#355153;padding:3px 2px;border-bottom:2px solid transparent}
.legend button.active{border-color:var(--accent);color:var(--accent);font-weight:650}
.trow{display:grid;grid-template-columns:188px minmax(0,1fr) 82px;align-items:center;column-gap:12px;font-size:13px}
.trow>:last-child{text-align:right}
.taxis{margin-bottom:4px}
.taxis .axis-marks{position:relative;height:30px}
.taxis span{font-size:11px;color:var(--muted);position:absolute;bottom:0;line-height:1.25;white-space:nowrap}
.taxis span:nth-child(1){left:0;text-align:left}
.taxis span:nth-child(2){left:25%;transform:translateX(-50%)}
.taxis span:nth-child(3){left:50%;transform:translateX(-50%)}
.taxis span:nth-child(4){left:75%;transform:translateX(-50%)}
.taxis span:nth-child(5){right:0;text-align:right}
.rail{position:relative;background:linear-gradient(to right,#e5ebe9 1px,transparent 1px) left/25% 100%,#f7f9f8;box-shadow:inset -1px 0 #e5ebe9;align-self:stretch;min-height:42px;overflow:hidden}
.concurrency{color:#974810;font-size:12px;margin-bottom:3px}
.concurrency .rail{min-height:30px}
.concurrency button,.piece,.shade{position:absolute;bottom:0;overflow:hidden;text-align:center;white-space:nowrap;min-width:2px}
.concurrency button{line-height:16px;font-size:11px;color:#472003;font-weight:650;border-radius:2px 2px 0 0;box-shadow:inset -1px 0 #ffffff80}
.concurrency button .c-m,.hdr-short,.dk-short{display:none}
.concurrency button.peak{color:#fff}
.shade{top:0;background:#fbe8cd99;pointer-events:none}
.tline{border-top:1px solid #e8edea;min-height:46px}
.tline:hover .rail{background-color:#ecf1ee}
.piece{border-radius:3px;height:26px;bottom:calc(50% - 13px);font-weight:600;font-size:11px;box-shadow:inset -1px 0 #ffffff66;padding:0 2px}
.piece:hover,.concurrency button:hover,.piece:focus-visible{outline:2px solid #143d40;outline-offset:0;z-index:3}
.faint{opacity:.18}
.rowtitle{line-height:1.4;min-width:0}
.rowtitle small{display:block;white-space:nowrap;text-overflow:ellipsis;overflow:hidden;font-size:11px}
.rowtitle em{display:inline-block;white-space:nowrap;flex-shrink:0;font-size:10px;font-style:normal;border-radius:4px;color:#4e6362;padding:1px 4px;background:#edf1ef;margin-left:3px}
.rowtime{font-weight:600;white-space:nowrap}
.surges{display:flex;gap:6px 12px;align-items:center;flex-wrap:wrap;font-size:12px;padding:10px 14px;border-radius:9px;background:#fff4e4;color:#8a430e;margin:10px 0 6px}
.surge{display:inline-flex;align-items:center;gap:4px;font-weight:600}
.surge:hover{text-decoration:underline}
.redo{display:flex;align-items:flex-start;gap:6px;font-size:12px;margin-top:8px;color:#93412c;background:#fcf1ed;padding:10px 14px;border-radius:8px;overflow-wrap:anywhere}
.redo .tdot{margin-top:5px;margin-right:0}
.tally{display:grid;grid-template-columns:118px minmax(0,1fr) 86px 64px 86px 62px;align-items:center;gap:10px;font-size:13px;width:100%;text-align:right;padding:10px 0;border-top:1px solid var(--line)}
.tally>:first-child,.tally>:nth-child(2){text-align:left}
.tally.th{font-size:12px;color:var(--muted);border-top:0;padding-top:0;font-weight:600}
.tally:not(.th):hover{background:#fafbf9}
.effort{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(80px,1fr) 84px;align-items:center;gap:10px;font-size:13px;padding:8px 0;border-top:1px solid var(--line)}
.moment{padding:12px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.moment.chosen{background:#fff5e0;border-radius:8px}
.moment p{margin:4px 0;color:#425656;font-size:13px}
footer{font-size:12px;color:var(--muted);padding:20px 0 32px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
dialog{border:1px solid var(--line);border-radius:16px;padding:0;width:min(760px,95vw);max-height:90dvh;color:var(--ink);box-shadow:0 24px 90px #0c323740}
dialog::backdrop{background:#0c21268c}
dialog[open]{display:flex;flex-direction:column}
dialog .boxhead{padding:18px 22px;border-bottom:1px solid var(--line)}
dialog .body{overflow:auto;min-height:0;padding:16px 22px 20px}
dialog .bottom{border-top:1px solid var(--line);padding:14px 22px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.close{height:32px;width:32px;border-radius:50%;background:#eef2f0;text-align:center;font-size:18px;line-height:32px;flex:none}
.choices{max-height:36dvh;overflow:auto;border-top:1px solid var(--line);margin-top:8px}
.choice{display:flex;align-items:flex-start;gap:10px;padding:11px 4px;cursor:pointer;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.choice input{width:17px;height:17px;flex:none;margin-top:3px}
.choice:hover{background:#f7faf8}
.choice small{display:block}
.fields{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px}
.fields select{width:100%}
label small{display:block;margin-bottom:4px}
.bullets{display:grid;gap:10px}
.verdict-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr));gap:12px}
.kpi-card{padding:16px 18px}
.kpi-card strong{display:block;font-size:24px;margin-top:4px}
.badge-row{display:flex;flex-wrap:wrap;gap:6px}
.table-wrap{padding:0 0 6px}
@media(max-width:950px){
  .head{align-items:flex-start;flex-direction:column}
  .hero,.grid{grid-template-columns:1fr}
  .stat{padding:0 14px}
  .highlights{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
  .timecard{padding:12px}
  .trow{grid-template-columns:112px minmax(0,1fr) 68px;gap:8px}
  .tally{grid-template-columns:92px minmax(0,1fr) 72px 54px 72px 50px;gap:6px}
}
@media(max-width:700px){
  .stats{grid-template-columns:repeat(3,minmax(0,1fr));row-gap:14px}
  .stat:nth-child(3){border-right:0}
  .stat:nth-child(4),.stat:nth-child(5){padding-top:4px}
}
@media(max-width:620px){
  body{font-size:13px}
  .wrap{width:94%}
  header .wrap{min-height:48px}
  .brand .sub,header small{display:none}
  .head{padding:18px 0 12px}
  h1{font-size:22px}
  .filters{width:100%}
  .filters>*{max-width:100%}
  .tabs{gap:14px;margin-bottom:12px}
  .tabs button{font-size:12.5px;padding:8px 0 10px}
  .stats{grid-template-columns:repeat(2,minmax(0,1fr));row-gap:12px}
  .stat{padding:0 12px;border-right:0}
  .stat strong{font-size:18px}
  .pad,.score{padding:16px}
  .boxhead,.timebody,.list{padding-left:14px;padding-right:14px}
  .score .mid-row{gap:14px}
  .ring,.ring svg{width:102px;height:102px}
  .ring b{font-size:26px}
  .ring b.range-val{font-size:17px}
  .ring b.text-val{font-size:13px}
  .bar{grid-template-columns:108px minmax(0,1fr) 58px 40px;gap:6px;font-size:12px}
  .highlights{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
  .timecard{padding:10px 8px;gap:4px;border-radius:10px}
  .timevalue{font-size:16px}
  .timevalue span{display:block;font-size:11px;margin-left:0}
  .timecard p{display:none}
  .trow{grid-template-columns:72px minmax(0,1fr) 50px;gap:5px;font-size:11px}
  .rowtitle small{display:none}
  .rowtitle em{display:block;width:fit-content;margin-left:0;margin-top:2px}
  .hdr-full,.dk-full,.concurrency button .c-d{display:none}
  .hdr-short,.dk-short,.concurrency button .c-m{display:inline}
  .seg button{padding:5px 8px;font-size:12px}
  .scroll-hint{display:block;font-size:11px;color:var(--muted);padding:6px 14px 2px}
  .taxis span{font-size:10px}
  .taxis span:nth-child(2),.taxis span:nth-child(4){display:none}
  .piece{font-size:0;height:22px;bottom:calc(50% - 11px)}
  .tline{min-height:38px}
  .tline .rail{min-height:37px}
  .tally{grid-template-columns:76px minmax(0,1fr) 58px 46px 56px;gap:4px;font-size:11px}
  .tally>:nth-child(6){display:none}
  .fields{grid-template-columns:1fr}
  dialog .boxhead,dialog .body,dialog .bottom{padding-left:14px;padding-right:14px}
}
@media(max-width:420px){
  .tabs{gap:0;justify-content:space-between}
  .tabs button{font-size:11.5px}
  .bar{grid-template-columns:88px minmax(0,1fr) auto auto;gap:6px}
  .timevalue{font-size:14px}
  .trow{grid-template-columns:68px minmax(0,1fr) 48px}
}
`

const CLIENT_APP_JS = `
(function(){
'use strict';

const dataEl = document.getElementById('retro-data');
const DATA = JSON.parse(dataEl ? dataEl.textContent : '{}');
const PAYLOAD = DATA.payload || DATA;
const FACTS = DATA.factSet || PAYLOAD.factSet || null;
const HAS_FACTS = Boolean(FACTS && Array.isArray(FACTS.deliveries) && Array.isArray(FACTS.events));

const PHASE_META = {
  wait:   { label: '待回复',     color: '#df8a37', ink: '#1d1203' },
  plan:   { label: '排程停派',   color: '#7e68b4', ink: '#ffffff' },
  sync:   { label: '换树复验',   color: '#d45c50', ink: '#ffffff' },
  hand:   { label: '中断接续',   color: '#9a6c4e', ink: '#ffffff' },
  fix:    { label: '返修',       color: '#4d82ba', ink: '#ffffff' },
  review: { label: '审查',       color: '#7baad6', ink: '#10283c' },
  init:   { label: '首版',       color: '#5ca98c', ink: '#0a2b20' },
  test:   { label: '联验与交付', color: '#329088', ink: '#ffffff' },
  other:  { label: '待定位',     color: '#a8b4b0', ink: '#1e2c2a' }
};

const TAB_DEFS = [
  { id: 'overview', label: '总览' },
  { id: 'work',     label: '工作内容' },
  { id: 'cost',     label: '成本与介入' },
  { id: 'agentkit', label: 'agent-kit' },
  { id: 'rubric',   label: '评分依据' }
];

const AGENTKIT_FILTER_DEFS = [
  { id: 'all', label: '全部' },
  { id: 'review', label: '独审' },
  { id: 'merge_gate', label: '门禁' },
  { id: 'pause', label: '停派' },
  { id: 'handoff', label: '交接' },
  { id: 'guard', label: '护栏/误拦' },
  { id: 'wrong_env', label: '错环境/高风险' },
  { id: 'other', label: '其他' }
];

const OWNER_KIND_LABELS = {
  routine_merge: '例行合并许可（不计 M10，仅作等待）',
  initial_brief: '首发委托（排除）',
  machine_receipt: '机器回执（排除）',
  template_forward: '模板转发（排除）',
  status_query: '普通进度查询（排除）',
  extra_auth: '追加授权',
  additional_authorization: '追加授权',
  special_reverify: '专项复验许可',
  scope_redecide: '范围重决',
  course_correct: '主动纠偏',
  manual_reattach: '人工重接'
};

const INITIAL_TZ = (FACTS && FACTS.timezone) || PAYLOAD.timezone || 'UTC';
const INIT_TAB_INFO = DATA.initialTab || { tab: 0, costMode: 'time' };

function parseHashTab() {
  const h = (typeof location !== 'undefined' && location.hash || '').replace(/^#/, '').toLowerCase();
  if (!h) return null;
  if (h === 'overview') return { tab: 0, costMode: 'time' };
  if (h === 'work') return { tab: 1, costMode: 'time' };
  if (h === 'bottleneck' || h === 'cost/time' || h === 'time') return { tab: 2, costMode: 'time' };
  if (h === 'cost/money' || h === 'money') return { tab: 2, costMode: 'money' };
  if (h === 'cost/owner' || h === 'owner') return { tab: 2, costMode: 'owner' };
  if (h === 'cost') return { tab: 2, costMode: 'time' };
  if (h === 'agentkit' || h === 'agent-kit') return { tab: 3, costMode: 'time' };
  if (h === 'rubric' || h === 'evidence') return { tab: 4, costMode: 'time' };
  return null;
}

const hashInit = parseHashTab();
const initSel = (FACTS && (FACTS.initialSelection || FACTS.initialScope)) || PAYLOAD.initialSelection || PAYLOAD.target || {};
const defaultScopeKind = initSel.scopeKind || (PAYLOAD.target && PAYLOAD.target.scopeKind) || 'flow';
const defaultSelectedIds = Array.isArray(initSel.selectedIds) ? initSel.selectedIds.slice() : null;
const defaultProject = (initSel.project && initSel.project !== 'all' && HAS_FACTS && (FACTS.projects || []).length > 1) ? initSel.project : 'all';

const state = {
  tab: hashInit ? hashInit.tab : INIT_TAB_INFO.tab,
  costMode: hashInit ? hashInit.costMode : INIT_TAB_INFO.costMode,
  clockMode: (FACTS && FACTS.timelineMode) || (PAYLOAD.timelines && PAYLOAD.timelines.defaultMode) || 'window',
  layout: 'clock',
  highlightPhase: '',
  workMode: 'flow',
  workQuery: '',
  eventFilter: 'all',
  gapMs: (FACTS && FACTS.gapMs) || (PAYLOAD.target && PAYLOAD.target.gapMs) || V2.DEFAULT_PROXY_GAP_MS,
  scope: {
    project: defaultProject,
    mode: defaultScopeKind,
    ids: defaultSelectedIds
  },
  draft: null,
  draftLookup: '',
  draftOptions: [],
  activeHour: null
};

let lastTriggerEl = null;
let currentView = null;
let currentWorkItems = [];
let modalOpenerBound = false;

function $(id) { return document.getElementById(id); }

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function(ch) {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    if (ch === '"') return '&quot;';
    return '&#39;';
  });
}

function round1(v) { return Math.round(v * 10) / 10; }
function round2(v) { return Math.round(v * 100) / 100; }

function fmtNum(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US');
}

function fmtCompact(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 1 : 2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + 'k';
  return String(Math.round(v));
}

function fmtUsd(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '未知';
  return '$' + v.toFixed(2);
}

function fmtPct(num, den) {
  if (!den || den <= 0 || !Number.isFinite(num)) return '0%';
  return ((100 * num) / den).toFixed(1) + '%';
}

function fmtDur(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '0分';
  const totalMin = Math.round(ms / 60000);
  if (totalMin === 0) return Math.max(1, Math.round(ms / 1000)) + '秒';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return m + '分';
  return h + '时' + (m ? m + '分' : '');
}

function fmtDurFloor(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '0分';
  const totalMin = Math.floor(ms / 60000);
  if (totalMin === 0) return Math.max(1, Math.floor(ms / 1000)) + '秒';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return m + '分';
  return h + '时' + (m ? m + '分' : '');
}

function fmtDurExact(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '0s';
  const totalMin = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return h + 'h' + m + 'm';
  if (m > 0) return m + 'm' + (s ? s + 's' : '');
  return Math.max(1, Math.round(ms / 1000)) + 's';
}

function fmtDateTime(ts) {
  if (ts === null || ts === undefined || ts === '') return '—';
  const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
  if (!Number.isFinite(ms)) return String(ts);
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: INITIAL_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(ms));
  } catch (_) {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
  }
}

function fmtShortTime(ts) {
  const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
  if (!Number.isFinite(ms)) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: INITIAL_TZ,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(ms));
  } catch (_) {
    return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
  }
}

function fmtHourOnly(ts) {
  const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
  if (!Number.isFinite(ms)) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: INITIAL_TZ,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(ms));
  } catch (_) {
    return new Date(ms).toISOString().slice(11, 16);
  }
}

function scoreTone(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 'dim';
  if (val < 50) return 'bad';
  if (val < 80) return 'mid';
  return 'good';
}

function toneColor(tone) {
  if (tone === 'bad') return '#b6472b';
  if (tone === 'mid') return '#c28312';
  if (tone === 'good') return '#007864';
  return '#8fa19e';
}

function toneText(tone) {
  if (tone === 'bad') return '偏低';
  if (tone === 'mid') return '待改进';
  if (tone === 'good') return '良好';
  return '待核';
}

function dot(phase) {
  const meta = PHASE_META[phase] || PHASE_META.other;
  return '<span class="tdot" style="background:' + meta.color + '"></span>';
}

function trackBar(pctVal, color) {
  const w = Math.max(0, Math.min(100, Number.isFinite(pctVal) ? pctVal : 0));
  return '<div class="track" aria-hidden="true"><i style="width:' + w.toFixed(1) + '%;background:' + color + '"></i></div>';
}

function btn(labelHtml, action, value, cls, extra) {
  return '<button type="button" class="' + esc(cls || 'link') + '" data-action="' + esc(action) + '" data-value="' + esc(value == null ? '' : value) + '"' + (extra || '') + '>' + labelHtml + '</button>';
}

function chip(label, tone) {
  return '<span class="chip ' + esc(tone || 'dim') + '">' + esc(label) + '</span>';
}

function segControl(optionsObj, current, action) {
  const keys = Object.keys(optionsObj);
  return '<div class="seg" role="group">' + keys.map(function(k) {
    const on = k === current;
    return '<button type="button" class="' + (on ? 'on' : '') + '" aria-pressed="' + (on ? 'true' : 'false') + '" data-action="' + esc(action) + '" data-value="' + esc(k) + '">' + esc(optionsObj[k]) + '</button>';
  }).join('') + '</div>';
}

function emptyBox(msg) {
  return '<div class="empty">' + esc(msg) + '</div>';
}

function scrollTable(tableHtml) {
  return '<div class="scroll-hint">← 左右滑动查看完整列 →</div><div class="scroll">' + tableHtml + '</div>';
}

const DIM_LABELS = (V2.V2_DIMENSIONS || []).reduce(function(acc, d) {
  acc[d.id] = d.label;
  return acc;
}, {});

function fmtBlindSpot(raw) {
  const s = String(raw || '');
  if (s === 'request_level_granularity_missing') return '缺少请求级明细（仅会话汇总）';
  if (s === 'jsk_events_jsonl_missing_legacy_fallback') return '缺少 jsk 事件日志（已降级回退）';
  if (s === 'orca_source_partial') return 'Orca 数据源不完整';
  if (s === 'orca_source_unavailable') return 'Orca 数据源不可用';
  if (s === 'github_enrichment_unavailable') return 'GitHub 增强不可用';
  if (s === 'manual_score_override_ignored') return '已忽略手工改分';
  if (s === 'event_graph_inbox_unavailable') return 'EventGraph inbox 不可用';
  if (s === 'event_graph_legacy_v6_files') return '含旧版 v6 EventGraph 文件';
  if (s === 'event_graph_truncated') return 'EventGraph 已截断';
  if (s === 'target_worktree_deleted_using_main_repo_fallback') return '目标工作树已删（已回退主仓）';
  let m;
  if ((m = s.match(/^attribution_conflicts:(\\d+)$/))) return '会话归属冲突 ' + m[1] + ' 个';
  if ((m = s.match(/^requests_sampled_capped:(.+)$/))) return '请求采样触帽 ' + m[1];
  if ((m = s.match(/^runs_sampled_capped:(.+)$/))) return 'Run 采样触帽 ' + m[1];
  if ((m = s.match(/^sessions_sampled_capped:(.+)$/))) return '会话采样触帽 ' + m[1];
  if ((m = s.match(/^gh_pr_list_capped:(.+)$/))) return 'GitHub PR 列表触帽 ' + m[1];
  if ((m = s.match(/^pricing_coverage_pct:(.+)$/))) return '定价覆盖率 ' + m[1];
  if ((m = s.match(/^source_errors:(\\d+)$/))) return '采集来源错误 ' + m[1] + ' 项';
  if ((m = s.match(/^duplicate_delivery_keys:(.+)$/))) return '重复交付键 ' + m[1];
  if ((m = s.match(/^invalid_timestamp_excluded:(.+)$/))) return '已剔除无效时间戳 ' + m[1];
  if ((m = s.match(/^run_deep_fetch_failed:(.+)$/))) return 'Run 深拉失败 ' + m[1];
  if ((m = s.match(/^low_exact_link_ratio:(.+)$/))) return '精确关联占比偏低 ' + m[1];
  if ((m = s.match(/^partial_exact_link_ratio:(.+)$/))) return '精确关联部分缺失 ' + m[1];
  if ((m = s.match(/^worktree_removed_code_output_unavailable:(.+)$/))) return '工作树已删无代码统计 ' + m[1];
  return s;
}

function buildRepoPrefixes(repos) {
  const unique = Array.from(new Set((repos || []).filter(Boolean))).sort();
  const baseMap = {};
  unique.forEach(function(r) {
    baseMap[r] = r.includes('/') ? r.split('/').pop() : r;
  });
  const lens = {};
  unique.forEach(function(r) { lens[r] = 1; });
  let changed = true;
  while (changed) {
    changed = false;
    const buckets = {};
    unique.forEach(function(r) {
      const b = baseMap[r];
      const p = b.slice(0, Math.min(b.length, lens[r])).toLowerCase();
      if (!buckets[p]) buckets[p] = [];
      buckets[p].push(r);
    });
    Object.keys(buckets).forEach(function(k) {
      if (buckets[k].length <= 1) return;
      buckets[k].forEach(function(r) {
        if (lens[r] < baseMap[r].length) {
          lens[r]++;
          changed = true;
        }
      });
    });
  }
  const out = {};
  unique.forEach(function(r) {
    out[r] = baseMap[r].slice(0, Math.min(baseMap[r].length, lens[r]));
  });
  return out;
}

function shortDeliveryKey(key, repoCount, compact, prefixMap) {
  const s = String(key || '');
  const m = s.match(/^(.+)#(\\d+)$/);
  if (!m) return s;
  const repo = m[1];
  const pr = '#' + m[2];
  if (repoCount <= 1) return pr;
  const base = repo.includes('/') ? repo.split('/').pop() : repo;
  if (!compact) return base + pr;
  const prefix = (prefixMap && prefixMap[repo]) || base.slice(0, 1);
  return prefix + pr;
}

function activeSessionCount(v) {
  const tok = (v && v.windowResources && v.windowResources.tokens) || {};
  if (v && v.windowResources && v.windowResources.granularity === 'request' && typeof tok.sessionCount === 'number') {
    return tok.sessionCount;
  }
  const list = (v && Array.isArray(v.sessions)) ? v.sessions : [];
  return list.filter(function(s) { return s.windowActive !== false; }).length;
}

function panel(title, bodyHtml, rightHtml) {
  return '<section class="panel"><div class="boxhead"><h2>' + esc(title) + '</h2>' + (rightHtml ? '<div class="filters">' + rightHtml + '</div>' : '') + '</div>' + bodyHtml + '</section>';
}

function renderEvidenceRef(ref) {
  if (!ref) return '';
  if (typeof ref === 'string') {
    const isMissing = /missing|broken|unavailable|deleted/i.test(ref) && !/^session:|^ev_/.test(ref);
    return '<span class="ref-badge' + (isMissing ? ' missing' : '') + '">' + esc(ref) + (isMissing ? ' · 证据缺失' : '') + '</span>';
  }
  if (typeof ref === 'object') {
    const src = ref.sourceType || ref.source || ref.type || 'evidence';
    const id = ref.id || ref.sessionId || ref.path || ref.ref || 'unknown';
    const line = ref.line !== undefined && ref.line !== null ? ':L' + ref.line : (ref.time || ref.ts ? ' · ' + fmtShortTime(ref.time || ref.ts) : '');
    const label = ref.label ? ' · ' + ref.label : '';
    const isMissing = Boolean(ref.missing || ref.broken || ref.status === 'missing' || ref.status === 'unavailable' || ref.error);
    const note = isMissing ? '（无法定位：' + (ref.reason || ref.error || '原记录缺失或已删除') + '）' : '';
    return '<span class="ref-badge' + (isMissing ? ' missing' : '') + '">' + esc(src) + ' · ' + esc(id) + esc(line) + esc(label) + esc(note) + '</span>';
  }
  return '<span class="ref-badge">' + esc(String(ref)) + '</span>';
}

function renderEvidenceRefs(refs) {
  const arr = Array.isArray(refs) ? refs : [];
  if (!arr.length) return '<span class="small">无附带证据引用（待补）</span>';
  return '<div class="badge-row">' + arr.map(renderEvidenceRef).join('') + '</div>';
}

function requestAddedTokens(r) {
  const hasB = (typeof r.inputTokens === 'number' && Number.isFinite(r.inputTokens)) ||
    (typeof r.outputTokens === 'number' && Number.isFinite(r.outputTokens)) ||
    (typeof r.cacheWriteTokens === 'number' && Number.isFinite(r.cacheWriteTokens));
  if (hasB) return (r.inputTokens || 0) + (r.outputTokens || 0) + (r.cacheWriteTokens || 0);
  return typeof r.addedTokens === 'number' && Number.isFinite(r.addedTokens) ? r.addedTokens : 0;
}

function summarizeRequests(reqs, sessRoleMap) {
  const seen = new Set();
  const unique = [];
  let dup = 0;
  for (let i = 0; i < (reqs || []).length; i++) {
    const r = reqs[i];
    if (!r) continue;
    const key = r.requestId != null && String(r.requestId).trim() !== ''
      ? 'id:' + String(r.requestId).trim()
      : 'fb:' + (r.sessionId || '') + '|' + r.timestampMs + '|' + (r.model || '') + '|' + (r.inputTokens || 0) + '|' + (r.outputTokens || 0) + '|' + (r.cacheWriteTokens || 0);
    if (seen.has(key)) { dup++; continue; }
    seen.add(key);
    unique.push(r);
  }
  let inputTokens = 0, outputTokens = 0, cacheWriteTokens = 0, cacheReadTokens = 0, reasoningTokens = 0, addedTokens = 0;
  let costSum = 0, priced = 0, unpriced = 0;
  const missingModels = new Set();
  const byRole = new Map();
  const sids = new Set();
  for (let i = 0; i < unique.length; i++) {
    const r = unique[i];
    if (r.sessionId) sids.add(r.sessionId);
    const added = requestAddedTokens(r);
    inputTokens += r.inputTokens || 0;
    outputTokens += r.outputTokens || 0;
    cacheWriteTokens += r.cacheWriteTokens || 0;
    cacheReadTokens += r.cacheReadTokens || 0;
    reasoningTokens += r.reasoningTokens || 0;
    addedTokens += added;
    if (typeof r.estimatedCostUsd === 'number' && Number.isFinite(r.estimatedCostUsd)) {
      costSum += r.estimatedCostUsd;
      priced++;
    } else {
      unpriced++;
      if (r.model) missingModels.add(String(r.model));
    }
    const role = String(r.role || (r.sessionId && sessRoleMap && sessRoleMap.get(r.sessionId)) || 'untagged').toLowerCase();
    let rb = byRole.get(role);
    if (!rb) { rb = { role: role, requestCount: 0, sids: new Set(), addedTokens: 0, cacheReadTokens: 0, costSum: 0, priced: 0, unpriced: 0 }; byRole.set(role, rb); }
    rb.requestCount++;
    if (r.sessionId) rb.sids.add(r.sessionId);
    rb.addedTokens += added;
    rb.cacheReadTokens += r.cacheReadTokens || 0;
    if (typeof r.estimatedCostUsd === 'number' && Number.isFinite(r.estimatedCostUsd)) { rb.costSum += r.estimatedCostUsd; rb.priced++; }
    else rb.unpriced++;
  }
  const total = unique.length;
  const roleRows = Array.from(byRole.values()).map(function(rb) {
    return {
      role: rb.role,
      requestCount: rb.requestCount,
      sessionCount: rb.sids.size,
      addedTokens: rb.addedTokens,
      cacheReadTokens: rb.cacheReadTokens,
      estimatedCostUsd: rb.priced > 0 ? rb.costSum : null,
      unknownCostRequests: rb.unpriced,
      tokenSharePct: addedTokens > 0 ? round1((rb.addedTokens / addedTokens) * 100) : null
    };
  }).sort(function(a, b) { return b.addedTokens - a.addedTokens || b.requestCount - a.requestCount; });
  return {
    requestCount: total,
    sessionCount: sids.size,
    duplicateCount: dup,
    inputTokens: inputTokens,
    outputTokens: outputTokens,
    cacheWriteTokens: cacheWriteTokens,
    cacheReadTokens: cacheReadTokens,
    reasoningTokens: reasoningTokens,
    addedTokens: addedTokens,
    totalWithCacheReadTokens: addedTokens + cacheReadTokens,
    estimatedCostUsd: priced > 0 ? costSum : null,
    costStatus: total === 0 ? 'empty' : unpriced === 0 ? 'complete' : priced > 0 ? 'partial' : 'unknown',
    costCoveragePct: total > 0 ? round1((priced / total) * 100) : null,
    unknownCostRequests: unpriced,
    unknownPriceModels: Array.from(missingModels).sort(),
    pricingCoverage: { priced: priced, unpriced: unpriced, total: total, pct: total > 0 ? round1((priced / total) * 100) : null },
    byRole: roleRows
  };
}

function extractSkillEvidencePairClient(rec) {
  if (!rec || typeof rec !== 'object') {
    return { sessionLoadedHash: null, sessionLoadedSource: null, repoLockHash: null };
  }
  const src = typeof rec.skillVersionSource === 'string' ? rec.skillVersionSource.trim().toLowerCase() : '';
  const rawLoaded = typeof rec.sessionLoadedHash === 'string' && rec.sessionLoadedHash.trim() ? rec.sessionLoadedHash.trim() : null;
  const rawSkill = typeof rec.skillHash === 'string' && rec.skillHash.trim() ? rec.skillHash.trim() : null;
  let repoLockHash = typeof rec.repoLockHash === 'string' && rec.repoLockHash.trim() ? rec.repoLockHash.trim() : null;
  let sessionLoadedHash = null;
  let sessionLoadedSource = typeof rec.sessionLoadedSource === 'string' && rec.sessionLoadedSource.trim()
    ? rec.sessionLoadedSource.trim().toLowerCase()
    : null;
  if (src === 'repo_lock') {
    if (!repoLockHash && rawSkill) repoLockHash = rawSkill;
    if (rawLoaded) {
      sessionLoadedHash = rawLoaded;
      sessionLoadedSource = sessionLoadedSource || 'runtime_loaded';
    }
  } else if (src === 'runtime_loaded' || src === 'annotation_loaded') {
    const h = rawLoaded || rawSkill;
    if (h) {
      sessionLoadedHash = h;
      sessionLoadedSource = src;
    }
  } else if (rawLoaded) {
    sessionLoadedHash = rawLoaded;
    sessionLoadedSource = sessionLoadedSource || src || 'runtime_loaded';
  }
  return { sessionLoadedHash: sessionLoadedHash, sessionLoadedSource: sessionLoadedSource, repoLockHash: repoLockHash };
}

function computeScopedVersionEvidence(baseVe, scopedSessionIds, scopedEvents) {
  const ve = baseVe || {};
  const activeSids = scopedSessionIds instanceof Set ? scopedSessionIds : new Set();
  const hashMap = new Map();
  const repoLockMap = new Map();
  const addLoaded = function(hash, sid, source) {
    if (!hash || !sid || !activeSids.has(sid)) return;
    let entry = hashMap.get(hash);
    if (!entry) {
      entry = { hash: hash, sessionIds: new Set(), sources: new Set() };
      hashMap.set(hash, entry);
    }
    entry.sessionIds.add(sid);
    if (source) entry.sources.add(source);
  };
  const addRepoLock = function(hash, source) {
    if (!hash || typeof hash !== 'string') return;
    if (!repoLockMap.has(hash)) repoLockMap.set(hash, { primaryHash: hash, source: source || 'repo_lock' });
  };

  if (ve.sessionLoadedHashes && typeof ve.sessionLoadedHashes === 'object') {
    Object.keys(ve.sessionLoadedHashes).forEach(function(h) {
      const rec = ve.sessionLoadedHashes[h];
      if (!rec || typeof rec !== 'object') return;
      const srcs = Array.isArray(rec.sources) ? rec.sources : [];
      if (srcs.length > 0 && srcs.every(function(s) { return s === 'repo_lock'; })) {
        addRepoLock(rec.hash || h, 'repo_lock');
        return;
      }
      (rec.sessionIds || []).forEach(function(sid) {
        addLoaded(rec.hash || h, sid, srcs[0] || 'runtime_loaded');
      });
    });
  }
  (scopedEvents || []).forEach(function(ev) {
    if (!ev || typeof ev !== 'object') return;
    const se = extractSkillEvidencePairClient(ev);
    if (se.sessionLoadedHash) addLoaded(se.sessionLoadedHash, ev.sessionId, se.sessionLoadedSource || 'runtime_loaded');
    if (se.repoLockHash) addRepoLock(se.repoLockHash, 'repo_lock');
  });

  const known = new Set();
  const sessionLoadedHashes = {};
  hashMap.forEach(function(entry, h) {
    entry.sessionIds.forEach(function(sid) { known.add(sid); });
    sessionLoadedHashes[h] = {
      hash: h,
      sessionIds: Array.from(entry.sessionIds).sort(),
      count: entry.sessionIds.size,
      sources: Array.from(entry.sources).sort()
    };
  });
  let unknownCount = 0;
  activeSids.forEach(function(sid) { if (!known.has(sid)) unknownCount++; });
  const repoLocks = Array.from(repoLockMap.values());
  const repoTimeLock = ve.repoTimeLock || (repoLocks.length ? repoLocks[0] : null);
  return {
    reportTimeLock: ve.reportTimeLock || null,
    reportTimeLocks: ve.reportTimeLocks || (ve.reportTimeLock ? [ve.reportTimeLock] : []),
    repoTimeLock: repoTimeLock,
    repoLockHashes: ve.repoLockHashes || repoLocks,
    sessionLoadedHashes: sessionLoadedHashes,
    knownSessionCount: known.size,
    unknownSessionCount: unknownCount,
    driftEventsCount: (scopedEvents || []).filter(function(e) { return e.kind === 'skill_drift'; }).length
  };
}

function hydrateEffortBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const out = Object.assign({}, bucket);
  const reqs = [];
  if (Array.isArray(bucket.requestIndices) && FACTS && Array.isArray(FACTS.requests)) {
    for (let i = 0; i < bucket.requestIndices.length; i++) {
      const r = FACTS.requests[bucket.requestIndices[i]];
      if (r) reqs.push(r);
    }
  }
  if (Array.isArray(bucket.requests)) {
    for (let i = 0; i < bucket.requests.length; i++) {
      if (bucket.requests[i]) reqs.push(bucket.requests[i]);
    }
  }
  if (reqs.length) out.requests = reqs;
  delete out.requestIndices;
  return out;
}

function hydrateDelivery(d) {
  if (!d || typeof d !== 'object') return d;
  if (!d.effort) return d;
  return Object.assign({}, d, {
    effort: Object.assign({}, d.effort, {
      initial: d.effort.initial ? hydrateEffortBucket(d.effort.initial) : undefined,
      rework: d.effort.rework ? hydrateEffortBucket(d.effort.rework) : undefined
    })
  });
}

function resolveStageTotals(timelines) {
  const byPhase = new Map();
  const rawIvsByPhase = new Map();
  let totalDurationMs = 0;
  for (let i = 0; i < timelines.length; i++) {
    const tl = timelines[i];
    totalDurationMs += tl.rowDurationMs || 0;
    const segs = tl.segments || [];
    for (let j = 0; j < segs.length; j++) {
      const seg = segs[j];
      let row = byPhase.get(seg.phase);
      if (!row) { row = { phase: seg.phase, totalMs: 0, unionMs: 0, sharePct: 0, keys: new Set(), items: [] }; byPhase.set(seg.phase, row); }
      row.totalMs += seg.durationMs || 0;
      row.keys.add(tl.deliveryKey);
      row.items.push({ deliveryKey: tl.deliveryKey, startMs: seg.startMs, endMs: seg.endMs, durationMs: seg.durationMs, overlaps: seg.overlaps || [], unlocated: seg.unlocated });
      let ivs = rawIvsByPhase.get(seg.phase);
      if (!ivs) { ivs = []; rawIvsByPhase.set(seg.phase, ivs); }
      ivs.push([seg.startMs, seg.endMs]);
    }
  }
  const rows = [];
  byPhase.forEach(function(row) {
    const ivs = (rawIvsByPhase.get(row.phase) || []).slice().sort(function(a, b) { return a[0] - b[0] || a[1] - b[1]; });
    let unionMs = 0, curS = null, curE = null;
    for (let i = 0; i < ivs.length; i++) {
      const s = ivs[i][0], e = ivs[i][1];
      if (e <= s) continue;
      if (curS === null || s > curE) {
        if (curS !== null) unionMs += curE - curS;
        curS = s; curE = e;
      } else if (e > curE) curE = e;
    }
    if (curS !== null) unionMs += curE - curS;
    const longestMs = row.items.reduce(function(m, x) { return Math.max(m, x.durationMs || 0); }, 0);
    rows.push({
      phase: row.phase,
      priority: V2.PHASE_PRIORITY.indexOf(row.phase),
      totalMs: row.totalMs,
      unionMs: unionMs,
      longestMs: longestMs,
      sharePct: totalDurationMs > 0 ? round1((row.totalMs / totalDurationMs) * 100) : 0,
      deliveryCount: row.keys.size,
      deliveryKeys: Array.from(row.keys).sort(),
      items: row.items
    });
  });
  rows.sort(function(a, b) { return b.totalMs - a.totalMs || a.priority - b.priority; });
  return { totalDurationMs: totalDurationMs, phases: rows };
}

function buildRepoCanonMap() {
  if (!HAS_FACTS) return new Map();
  const candidates = new Map();
  const reg = function(r) {
    if (typeof r !== 'string') return;
    const t = r.trim();
    if (!t || !t.includes('/')) return;
    const tail = t.split('/').pop().toLowerCase();
    [t.toLowerCase(), tail].forEach(function(k) {
      let s = candidates.get(k);
      if (!s) { s = new Set(); candidates.set(k, s); }
      s.add(t);
    });
  };
  (FACTS.projects || []).forEach(reg);
  (FACTS.deliveries || []).forEach(function(d) { reg(d.repo); });
  (FACTS.sessions || []).forEach(function(s) { reg(s.repo); });
  (FACTS.flows || []).forEach(function(f) { reg(f.repo); });
  const map = new Map();
  candidates.forEach(function(s, k) {
    if (s.size === 1) map.set(k, Array.from(s)[0]);
  });
  return map;
}

const REPO_CANON_MAP = buildRepoCanonMap();

function canonRepoClient(r) {
  if (typeof r !== 'string') return r || '';
  const t = r.trim();
  if (!t) return '';
  return REPO_CANON_MAP.get(t.toLowerCase()) || t;
}

function normPathClient(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const s = p.trim().replace(/\\\\/g, '/');
  const isAbs = s.startsWith('/');
  const parts = s.split('/');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!isAbs) out.push('..');
      continue;
    }
    out.push(seg);
  }
  return ((isAbs ? '/' : '') + out.join('/')) || (isAbs ? '/' : '.');
}

function parseWorktreeKeyClient(id, roots) {
  if (typeof id !== 'string') return null;
  const cut = id.indexOf('::');
  if (cut < 0) return null;
  return {
    repo: canonRepoClient(id.slice(0, cut)),
    path: roots ? canonWorktreePathClient(id.slice(cut + 2), roots) : normPathClient(id.slice(cut + 2))
  };
}

function getKnownWorktreeRootsClient(selectedSet) {
  const roots = new Set();
  ((FACTS && FACTS.worktrees) || []).forEach(function(w) {
    const np = normPathClient(w && w.worktreePath);
    if (np) roots.add(np);
  });
  if (selectedSet) {
    selectedSet.forEach(function(selId) {
      const pk = parseWorktreeKeyClient(selId, null);
      if (pk && pk.path) roots.add(pk.path);
    });
  }
  return Array.from(roots).sort(function(a, b) { return b.length - a.length; });
}

function canonWorktreePathClient(p, roots) {
  const np = normPathClient(p);
  if (!np) return null;
  const list = roots || getKnownWorktreeRootsClient(null);
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (r === '/' ? np.startsWith('/') : (np === r || np.startsWith(r + '/'))) return r;
  }
  return np;
}

function itemMatchesWorktreeClient(item, scopedWorktrees, selectedSet, mode, wtRoots) {
  if (mode !== 'worktree' || !item) return false;
  const roots = wtRoots || getKnownWorktreeRootsClient(selectedSet);
  const normWt = item.worktree ? canonWorktreePathClient(item.worktree, roots) : null;
  let itemRepo = item.repo ? canonRepoClient(item.repo) : null;
  let itemKey = null;
  if (item.worktreeKey) {
    const pk = parseWorktreeKeyClient(item.worktreeKey, roots);
    if (pk && pk.repo && pk.repo !== 'unknown' && !itemRepo) itemRepo = pk.repo;
    itemKey = pk && pk.path ? (pk.repo + '::' + pk.path) : item.worktreeKey;
  } else if (normWt && itemRepo) {
    itemKey = itemRepo + '::' + normWt;
  }
  if (itemKey && selectedSet && selectedSet.has(itemKey)) return true;
  if (itemKey && scopedWorktrees.some(function(w) {
    return w.id === itemKey || (canonRepoClient(w.repo) + '::' + normPathClient(w.worktreePath)) === itemKey;
  })) return true;
  if (!normWt) return false;
  const matchesTarget = function(tRepo, tPath) {
    if (!tPath || normPathClient(tPath) !== normWt) return false;
    const ct = tRepo ? canonRepoClient(tRepo) : '';
    if (!itemRepo || !ct || ct === 'unknown') return true;
    return ct === itemRepo;
  };
  if (scopedWorktrees.some(function(w) { return matchesTarget(w.repo, w.worktreePath); })) return true;
  if (selectedSet) {
    let hit = false;
    selectedSet.forEach(function(selId) {
      if (hit) return;
      const pk = parseWorktreeKeyClient(selId, roots);
      if (pk && matchesTarget(pk.repo, pk.path)) hit = true;
    });
    if (hit) return true;
  }
  return false;
}

function getAvailableProjects() {
  if (!HAS_FACTS) {
    const p = (PAYLOAD.scopeCatalog && PAYLOAD.scopeCatalog.projects) || (PAYLOAD.target && PAYLOAD.target.projects) || [];
    return p.length ? p : ['all'];
  }
  const set = new Set();
  (FACTS.projects || []).forEach(function(p) { if (p) set.add(canonRepoClient(p)); });
  (FACTS.deliveries || []).forEach(function(d) { if (d.repo) set.add(canonRepoClient(d.repo)); });
  (FACTS.sessions || []).forEach(function(s) { if (s.repo) set.add(canonRepoClient(s.repo)); });
  (FACTS.flows || []).forEach(function(f) { if (f.repo) set.add(canonRepoClient(f.repo)); });
  return Array.from(set).filter(Boolean).sort();
}

function getProjectBase(project) {
  const target = project === 'all' || !project ? null : canonRepoClient(project);
  const match = function(repo) { return !target || canonRepoClient(repo) === target; };
  const flows = (FACTS.flows || []).filter(function(f) { return match(f.repo); });
  const worktrees = (FACTS.worktrees || []).filter(function(w) { return match(w.repo); });
  const sessions = (FACTS.sessions || []).filter(function(s) { return match(s.repo); });
  const deliveries = (FACTS.deliveries || []).filter(function(d) { return match(d.repo); });
  const prs = (FACTS.prs || []).filter(function(p) { return match(p.repo); });
  const sids = new Set(sessions.map(function(s) { return s.id; }));
  deliveries.forEach(function(d) { (d.sessionIds || []).forEach(function(sid) { if (!target) sids.add(sid); }); });
  return { flows: flows, worktrees: worktrees, sessions: sessions, deliveries: deliveries, prs: prs, sessionIds: sids };
}

function buildOptions(base, mode) {
  if (mode === 'worktree') {
    return base.worktrees.map(function(w) {
      return {
        id: w.id,
        shortLabel: w.shortLabel || w.name || w.id,
        name: w.name || w.id,
        repo: w.repo || '',
        sub: (w.repo || '—') + ' · ' + (w.worktreePath || w.id),
        sessionCount: w.sessionCount || 0,
        requestCount: w.requestCount || 0,
        estimatedCostUsd: typeof w.estimatedCostUsd === 'number' ? w.estimatedCostUsd : null,
        linkedPrs: w.linkedPrs || [],
        linkedIssues: w.linkedIssues || [],
        search: [w.id, w.shortLabel, w.name, w.repo, w.worktreePath].concat(w.linkedPrs || [], (w.linkedIssues || []).map(function(n) { return '#' + n; })).join(' ').toLowerCase()
      };
    });
  }
  if (mode === 'session') {
    return base.sessions.map(function(s) {
      return {
        id: s.id,
        shortLabel: s.shortLabel || s.id.slice(0, 8),
        name: s.name || s.id,
        repo: s.repo || '',
        sub: (s.repo || '—') + ' · ' + s.id + ' · ' + (s.attributionStatus || 'unbound'),
        sessionCount: 1,
        requestCount: s.requestCount || 0,
        estimatedCostUsd: typeof s.estimatedCostUsd === 'number' ? s.estimatedCostUsd : null,
        linkedPrs: s.linkedPrs || [],
        linkedIssues: s.linkedIssues || [],
        search: [s.id, s.shortLabel, s.name, s.repo, s.attributionStatus].concat(s.linkedPrs || [], (s.linkedIssues || []).map(function(n) { return '#' + n; })).join(' ').toLowerCase()
      };
    });
  }
  if (mode === 'pr') {
    return base.deliveries.map(function(d) {
      return {
        id: d.key,
        shortLabel: d.key,
        name: d.title || d.key,
        repo: d.repo || '',
        sub: d.key + ' · ' + (d.mergedAt ? fmtShortTime(d.mergedAt) : '无合入时间'),
        sessionCount: (d.sessionIds || []).length,
        requestCount: 0,
        estimatedCostUsd: null,
        linkedPrs: [d.key],
        linkedIssues: d.issues || [],
        search: [d.key, d.repo, '#' + d.prNumber, d.title].concat((d.issues || []).map(function(n) { return '#' + n; })).join(' ').toLowerCase()
      };
    });
  }
  return base.flows.map(function(f) {
    return {
      id: f.id,
      shortLabel: f.shortLabel || f.id.slice(0, 8),
      name: f.name || f.id,
      repo: f.repo || '',
      sub: (f.repo || '—') + ' · ' + f.id,
      sessionCount: f.sessionCount || 0,
      requestCount: f.requestCount || 0,
      estimatedCostUsd: typeof f.estimatedCostUsd === 'number' ? f.estimatedCostUsd : null,
      linkedPrs: f.linkedPrs || [],
      linkedIssues: f.linkedIssues || [],
      search: [f.id, f.shortLabel, f.name, f.repo].concat(f.linkedPrs || [], (f.linkedIssues || []).map(function(n) { return '#' + n; })).join(' ').toLowerCase()
    };
  });
}

function computeViewFromFacts(scopeObj, gapMsOverride) {
  const effectiveGap = gapMsOverride || state.gapMs || V2.DEFAULT_PROXY_GAP_MS;
  const base = getProjectBase(scopeObj.project);
  const winStartMs = FACTS.windowStartMs;
  const winEndMs = FACTS.windowEndMs;
  const attrMap = new Map((FACTS.attributionBySession || []).map(function(a) { return [a.sessionId, a]; }));
  const sessRoleMap = new Map((FACTS.sessions || []).map(function(s) { return [s.id, s.role || 'untagged']; }));
  const selectedSet = Array.isArray(scopeObj.ids) ? new Set(scopeObj.ids) : null;
  const mode = scopeObj.mode || 'flow';

  const wtRoots = getKnownWorktreeRootsClient(mode === 'worktree' ? selectedSet : null);
  let scopedSessionIds = new Set(base.sessionIds);
  let scopedDeliveries = base.deliveries.slice();
  let scopedFlows = base.flows.slice();
  let scopedWorktrees = base.worktrees.slice();

  if (selectedSet !== null) {
    if (selectedSet.size === 0) {
      scopedSessionIds = new Set();
      scopedDeliveries = [];
      scopedFlows = [];
      scopedWorktrees = [];
    } else if (mode === 'flow') {
      scopedSessionIds = new Set();
      base.sessionIds.forEach(function(sid) {
        const attr = attrMap.get(sid);
        if (attr && attr.attributionStatus === 'bound' && (attr.assignedRunIds || []).some(function(rid) { return selectedSet.has(rid); })) {
          scopedSessionIds.add(sid);
        }
      });
      scopedDeliveries = base.deliveries.filter(function(d) { return (d.runIds || []).some(function(rid) { return selectedSet.has(rid); }); });
      scopedFlows = base.flows.filter(function(f) { return selectedSet.has(f.id); });
      scopedWorktrees = base.worktrees.filter(function(w) { return (w.sessionIds || []).some(function(sid) { return scopedSessionIds.has(sid); }); });
    } else if (mode === 'session') {
      scopedSessionIds = new Set();
      selectedSet.forEach(function(sid) { if (base.sessionIds.has(sid)) scopedSessionIds.add(sid); });
      scopedDeliveries = base.deliveries.filter(function(d) { return (d.sessionIds || []).some(function(sid) { return scopedSessionIds.has(sid); }); });
      scopedFlows = base.flows.filter(function(f) { return (f.sessionIds || []).some(function(sid) { return scopedSessionIds.has(sid); }); });
      scopedWorktrees = base.worktrees.filter(function(w) { return (w.sessionIds || []).some(function(sid) { return scopedSessionIds.has(sid); }); });
    } else if (mode === 'worktree') {
      scopedWorktrees = base.worktrees.filter(function(w) { return selectedSet.has(w.id); });
      scopedSessionIds = new Set();
      scopedWorktrees.forEach(function(w) { (w.sessionIds || []).forEach(function(sid) { scopedSessionIds.add(sid); }); });
      scopedDeliveries = base.deliveries.filter(function(d) {
        const dWts = Array.isArray(d.worktrees) && d.worktrees.length ? d.worktrees : (d.worktree ? [d.worktree] : []);
        return dWts.some(function(wt) {
          return itemMatchesWorktreeClient({ repo: d.repo, worktree: wt }, scopedWorktrees, selectedSet, 'worktree', wtRoots);
        });
      });
      scopedFlows = base.flows.filter(function(f) { return (f.sessionIds || []).some(function(sid) { return scopedSessionIds.has(sid); }); });
    } else if (mode === 'pr') {
      scopedDeliveries = base.deliveries.filter(function(d) { return selectedSet.has(d.key); });
      scopedSessionIds = new Set();
      const runSet = new Set();
      scopedDeliveries.forEach(function(d) {
        (d.sessionIds || []).forEach(function(sid) { scopedSessionIds.add(sid); });
        (d.runIds || []).forEach(function(rid) { runSet.add(rid); });
      });
      scopedFlows = base.flows.filter(function(f) { return runSet.has(f.id) || (f.sessionIds || []).some(function(sid) { return scopedSessionIds.has(sid); }); });
      scopedWorktrees = base.worktrees.filter(function(w) { return (w.sessionIds || []).some(function(sid) { return scopedSessionIds.has(sid); }); });
    }
  }

  const matchProjectWhole = function(item) {
    if (scopeObj.project === 'all' || selectedSet !== null || !item) return false;
    const targetProj = canonRepoClient(scopeObj.project);
    if (item.repo) return canonRepoClient(item.repo) === targetProj;
    if (item.worktreeKey) {
      const pk = parseWorktreeKeyClient(item.worktreeKey, wtRoots);
      if (pk && pk.repo && pk.repo !== 'unknown') return pk.repo === targetProj;
    }
    return itemMatchesWorktreeClient(item, scopedWorktrees, null, 'worktree', wtRoots);
  };
  const scopedSessions = base.sessions.filter(function(s) { return scopedSessionIds.has(s.id); });
  const scopedAllRequests = FACTS.hasRequestLevel
    ? (FACTS.requests || []).filter(function(r) {
        if (selectedSet !== null) {
          return Boolean(
            (r.sessionId && scopedSessionIds.has(r.sessionId)) ||
            (mode === 'flow' && r.runId && scopedFlows.some(function(f) { return f.id === r.runId; })) ||
            (mode === 'worktree' && (
              (r.runId && scopedFlows.some(function(f) { return f.id === r.runId; })) ||
              itemMatchesWorktreeClient(r, scopedWorktrees, selectedSet, mode, wtRoots)
            ))
          );
        }
        if (scopeObj.project !== 'all') {
          if (r.repo) return canonRepoClient(r.repo) === canonRepoClient(scopeObj.project);
          return Boolean((r.sessionId && scopedSessionIds.has(r.sessionId)) || matchProjectWhole(r));
        }
        return true;
      })
    : [];
  const scopedWindowRequests = scopedAllRequests.filter(function(r) {
    if (winStartMs !== null && winStartMs !== undefined && r.timestampMs < winStartMs) return false;
    if (winEndMs !== null && winEndMs !== undefined && r.timestampMs >= winEndMs) return false;
    return true;
  });

  const scopedEvents = (FACTS.events || []).filter(function(e) {
    if (selectedSet === null && scopeObj.project === 'all') return true;
    return (e.sessionId && scopedSessionIds.has(e.sessionId)) ||
      (e.runId && scopedFlows.some(function(f) { return f.id === e.runId; })) ||
      (e.deliveryKey && scopedDeliveries.some(function(d) { return d.key === e.deliveryKey; })) ||
      itemMatchesWorktreeClient(e, scopedWorktrees, selectedSet, mode, wtRoots) ||
      matchProjectWhole(e);
  });

  const scopedMajorEvents = (FACTS.majorEvents || []).filter(function(m) {
    if (selectedSet === null && scopeObj.project === 'all') return true;
    return (m.sessionId && scopedSessionIds.has(m.sessionId)) ||
      (m.runId && scopedFlows.some(function(f) { return f.id === m.runId; })) ||
      (m.deliveryKey && scopedDeliveries.some(function(d) { return d.key === m.deliveryKey; })) ||
      itemMatchesWorktreeClient(m, scopedWorktrees, selectedSet, mode, wtRoots) ||
      matchProjectWhole(m);
  });

  const p0Events = scopedMajorEvents.filter(function(m) { return m.severity === 'P0' && m.triggersAlert !== false; }).map(function(m) {
    return { kind: m.kind, severity: 'P0', deliveryKey: m.deliveryKey, detail: m.detail };
  });
  const guardDeniedEvents = scopedEvents.filter(function(e) { return e.kind === 'guard_denied'; }).map(function(e) {
    return { kind: 'guard_denied', deliveryKey: e.deliveryKey, detail: e.detail };
  });

  const isSessionScope = mode === 'session' && selectedSet !== null;
  const hydrated = isSessionScope ? [] : scopedDeliveries.map(hydrateDelivery);
  const scoreRes = V2.scoreDeliveries({
    deliveries: hydrated,
    requests: FACTS.hasRequestLevel ? scopedAllRequests : undefined,
    events: p0Events.concat(guardDeniedEvents),
    guardDeniedCount: guardDeniedEvents.length
  }, {
    gapMs: effectiveGap,
    windowStartMs: winStartMs,
    windowEndMs: winEndMs,
    alertPolicy: FACTS.alertPolicy || undefined
  });

  const enrichedDeliveries = scoreRes.deliveries.map(function(sd) {
    const src = scopedDeliveries.find(function(d) { return d.key === sd.key; }) || {};
    return Object.assign({}, sd, {
      issues: src.issues || [],
      runIds: src.runIds || [],
      sessionIds: src.sessionIds || [],
      worktrees: src.worktrees || [],
      sources: src.sources || [],
      evidenceRefs: src.evidenceRefs || [],
      mergeGateHistory: src.mergeGateHistory || [],
      eventIds: scopedEvents.filter(function(e) { return e.deliveryKey === sd.key; }).map(function(e) { return e.eventId; })
    });
  });

  const delivsWithTl = isSessionScope ? [] : scopedDeliveries.filter(function(d) {
    return (Array.isArray(d.phases) && d.phases.length > 0) || (d.startMs !== null && d.endMs !== null);
  });
  const tlWindow = delivsWithTl.map(function(d) { return V2.splitTimelinePhases(d, { windowStartMs: winStartMs, windowEndMs: winEndMs, mode: 'window' }); });
  const tlFull = delivsWithTl.map(function(d) { return V2.splitTimelinePhases(d, { windowStartMs: winStartMs, windowEndMs: winEndMs, mode: 'full' }); });
  const waitWindow = V2.computeWaitConcurrency(tlWindow);
  const waitFull = V2.computeWaitConcurrency(tlFull);
  const unresolvedWaits = tlWindow.concat(tlFull).reduce(function(acc, tl) {
    (tl.unresolvedWaits || []).forEach(function(w) {
      if (!acc.some(function(x) { return x.deliveryKey === w.deliveryKey && x.startMs === w.startMs && x.label === w.label; })) acc.push(w);
    });
    return acc;
  }, []);

  const windowTokens = FACTS.hasRequestLevel
    ? summarizeRequests(scopedWindowRequests, sessRoleMap)
    : (PAYLOAD.windowResources && PAYLOAD.windowResources.tokens) || {
        requestCount: 0, sessionCount: scopedSessionIds.size, addedTokens: 0, cacheReadTokens: 0,
        estimatedCostUsd: null, costStatus: 'unknown', costCoveragePct: null, unknownCostRequests: null, unknownPriceModels: [], byRole: [],
        pricingCoverage: { priced: 0, unpriced: 0, total: 0, pct: null }
      };
  const windowProxyHours = FACTS.hasRequestLevel
    ? V2.computeProxyHours(scopedAllRequests, { startMs: winStartMs, endMs: winEndMs, gapMs: effectiveGap })
    : null;
  const windowProxySensitivity = FACTS.hasRequestLevel
    ? V2.computeProxySensitivity(scopedAllRequests, { startMs: winStartMs, endMs: winEndMs })
    : null;

  let initTok = 0, rwTok = 0, initMs = 0, rwMs = 0, preWinTok = 0, unattr = 0;
  let preWinCost = 0, preWinCostPresent = false;
  scoreRes.deliveries.forEach(function(sd) {
    if (sd.m06.status === 'scored') { initTok += sd.m06.initialTokens; rwTok += sd.m06.reworkTokens; } else unattr++;
    if (sd.m07.status === 'scored') { initMs += sd.m07.initialMs; rwMs += sd.m07.reworkMs; }
  });
  hydrated.forEach(function(d) {
    const reqs = [].concat(
      (d.effort && d.effort.initial && Array.isArray(d.effort.initial.requests)) ? d.effort.initial.requests : [],
      (d.effort && d.effort.rework && Array.isArray(d.effort.rework.requests)) ? d.effort.rework.requests : []
    );
    reqs.forEach(function(r) {
      if (winStartMs !== null && winStartMs !== undefined && r.timestampMs < winStartMs) {
        preWinTok += requestAddedTokens(r);
        if (typeof r.estimatedCostUsd === 'number' && Number.isFinite(r.estimatedCostUsd)) { preWinCost += r.estimatedCostUsd; preWinCostPresent = true; }
      }
    });
  });

  return {
    isSessionScope: isSessionScope,
    hasFacts: true,
    scope: scopeObj,
    gapMs: effectiveGap,
    status: isSessionScope ? 'session_scope_only' : scoreRes.status,
    displayLabel: isSessionScope ? '会话范围（不继承 PR 评分）' : scoreRes.displayLabel,
    score: isSessionScope ? null : scoreRes.score,
    scoreLow: isSessionScope ? null : scoreRes.scoreLow,
    scoreHigh: isSessionScope ? null : scoreRes.scoreHigh,
    isRange: isSessionScope ? false : scoreRes.isRange,
    allFirstPass: isSessionScope ? false : scoreRes.allFirstPass,
    pendingReceiptCount: isSessionScope ? 0 : scoreRes.pendingReceiptCount,
    totalMerged: isSessionScope ? 0 : scoreRes.totalMerged,
    commonCount: isSessionScope ? 0 : scoreRes.commonCount,
    excludedCount: isSessionScope ? 0 : scoreRes.excludedCount,
    dimensions: scoreRes.dimensions,
    metrics: scoreRes.metrics,
    partialMetrics: isSessionScope ? null : scoreRes.partialMetrics,
    sensitivityByGapMs: isSessionScope ? null : scoreRes.sensitivityByGapMs,
    deliveries: enrichedDeliveries,
    rawDeliveries: scopedDeliveries,
    linkedDeliveries: isSessionScope ? scopedDeliveries : [],
    excluded: isSessionScope ? [] : scoreRes.excluded,
    exceptions: scoreRes.exceptions,
    guardSummary: scoreRes.guardSummary,
    riskEvents: scoreRes.riskEvents,
    alertPolicy: scoreRes.alertPolicy,
    alert: scoreRes.alert,
    flows: scopedFlows,
    worktrees: scopedWorktrees,
    sessions: scopedSessions,
    sessionIds: scopedSessionIds,
    windowRequests: scopedWindowRequests,
    allRequests: scopedAllRequests,
    windowResources: {
      granularity: FACTS.hasRequestLevel ? 'request' : 'session_summary',
      tokens: windowTokens,
      proxyHours: windowProxyHours,
      proxySensitivity: windowProxySensitivity,
      byRole: windowTokens.byRole || []
    },
    directEffortSummary: {
      deliveryCount: scoreRes.deliveries.length,
      initialTokens: initTok,
      reworkTokens: rwTok,
      totalDirectTokens: initTok + rwTok,
      initialMs: initMs,
      reworkMs: rwMs,
      totalDirectMs: initMs + rwMs,
      preWindowTokens: preWinTok,
      preWindowCostUsd: preWinCostPresent ? preWinCost : null,
      unattributedCount: unattr
    },
    timelines: {
      defaultMode: state.clockMode,
      window: tlWindow,
      full: tlFull,
      waitConcurrency: { window: waitWindow, full: waitFull },
      stageTotals: { window: resolveStageTotals(tlWindow), full: resolveStageTotals(tlFull) },
      unresolvedWaits: unresolvedWaits,
      coverage: { covered: delivsWithTl.length, total: isSessionScope ? 0 : scopedDeliveries.length }
    },
    agentKitEvents: scopedEvents,
    majorEvents: scopedMajorEvents,
    versionEvidence: computeScopedVersionEvidence(FACTS.versionEvidence || PAYLOAD.versionEvidence || {}, scopedSessionIds, scopedEvents),
    confidence: PAYLOAD.confidence || { level: 'Low', score: 0, blindSpots: [] },
    coverage: PAYLOAD.coverage || {},
    attributionSummary: {
      totalSessions: scopedSessions.length,
      boundSessions: scopedSessions.filter(function(s) { return s.attributionStatus === 'bound'; }).length,
      unboundSessions: scopedSessions.filter(function(s) { return s.attributionStatus === 'unbound'; }).length,
      conflictSessions: scopedSessions.filter(function(s) { return s.attributionStatus === 'conflict'; }).length
    }
  };
}

function buildFallbackView() {
  const sc = PAYLOAD.scopeCatalog || {};
  const isSessionScope = PAYLOAD.status === 'session_scope_only';
  return {
    isSessionScope: isSessionScope,
    hasFacts: false,
    scope: state.scope,
    gapMs: (PAYLOAD.target && PAYLOAD.target.gapMs) || V2.DEFAULT_PROXY_GAP_MS,
    status: PAYLOAD.status || 'needs_evidence',
    displayLabel: PAYLOAD.displayLabel || '待补证',
    score: PAYLOAD.score != null ? PAYLOAD.score : null,
    scoreLow: PAYLOAD.scoreLow != null ? PAYLOAD.scoreLow : null,
    scoreHigh: PAYLOAD.scoreHigh != null ? PAYLOAD.scoreHigh : null,
    isRange: Boolean(PAYLOAD.isRange),
    allFirstPass: Boolean(PAYLOAD.allFirstPass),
    pendingReceiptCount: PAYLOAD.pendingReceiptCount || 0,
    totalMerged: PAYLOAD.totalMerged || 0,
    commonCount: PAYLOAD.commonCount || 0,
    excludedCount: PAYLOAD.excludedCount || 0,
    dimensions: PAYLOAD.dimensions || {},
    metrics: PAYLOAD.metrics || {},
    partialMetrics: PAYLOAD.partialMetrics || null,
    sensitivityByGapMs: PAYLOAD.sensitivityByGapMs || null,
    deliveries: Array.isArray(PAYLOAD.deliveries) ? PAYLOAD.deliveries : [],
    rawDeliveries: Array.isArray(PAYLOAD.deliveries) ? PAYLOAD.deliveries : [],
    linkedDeliveries: Array.isArray(PAYLOAD.linkedDeliveries) ? PAYLOAD.linkedDeliveries : [],
    excluded: Array.isArray(PAYLOAD.excluded) ? PAYLOAD.excluded : [],
    exceptions: PAYLOAD.exceptions || {},
    guardSummary: PAYLOAD.guardSummary || { guardDeniedCount: 0, status: 'none' },
    riskEvents: Array.isArray(PAYLOAD.riskEvents) ? PAYLOAD.riskEvents : [],
    alertPolicy: PAYLOAD.alertPolicy || { legacyThresholdsSuspended: true, note: '旧版 75/60/-8 阈值已挂起。' },
    alert: PAYLOAD.alert || { triggered: false, exitCode: 0, reasons: [] },
    flows: Array.isArray(sc.flows) ? sc.flows : [],
    worktrees: Array.isArray(sc.worktrees) ? sc.worktrees : [],
    sessions: Array.isArray(sc.sessions) ? sc.sessions : [],
    sessionIds: new Set((sc.sessions || []).map(function(s) { return s.id; })),
    windowRequests: [],
    allRequests: [],
    windowResources: PAYLOAD.windowResources || { granularity: 'session_summary', tokens: { requestCount: 0, addedTokens: 0, cacheReadTokens: 0, estimatedCostUsd: null, pricingCoverage: { priced: 0, unpriced: 0, total: 0, pct: null }, unknownPriceModels: [], byRole: [] }, proxyHours: null, proxySensitivity: null, byRole: [] },
    directEffortSummary: PAYLOAD.directEffortSummary || { deliveryCount: 0, initialTokens: 0, reworkTokens: 0, totalDirectTokens: 0, initialMs: 0, reworkMs: 0, totalDirectMs: 0, preWindowTokens: 0, preWindowCostUsd: null, unattributedCount: 0 },
    timelines: PAYLOAD.timelines || { defaultMode: 'window', window: [], full: [], waitConcurrency: { window: { unionMs: 0, peakCount: 0, peaks: [], trajectory: [] }, full: { unionMs: 0, peakCount: 0, peaks: [], trajectory: [] } }, stageTotals: { window: { totalDurationMs: 0, phases: [] }, full: { totalDurationMs: 0, phases: [] } }, unresolvedWaits: [], coverage: { covered: 0, total: 0 } },
    agentKitEvents: Array.isArray(PAYLOAD.agentKitEvents) ? PAYLOAD.agentKitEvents : [],
    majorEvents: Array.isArray(PAYLOAD.majorEvents) ? PAYLOAD.majorEvents : [],
    versionEvidence: PAYLOAD.versionEvidence || {},
    confidence: PAYLOAD.confidence || { level: 'Low', score: 0, blindSpots: [] },
    coverage: PAYLOAD.coverage || {},
    attributionSummary: PAYLOAD.attributionSummary || { totalSessions: 0, boundSessions: 0, unboundSessions: 0, conflictSessions: 0 }
  };
}

function activeTimeline(v) {
  const mode = state.clockMode === 'full' ? 'full' : 'window';
  const rows = (v.timelines && v.timelines[mode]) || [];
  const wc = (v.timelines && v.timelines.waitConcurrency && v.timelines.waitConcurrency[mode]) || { unionMs: 0, peakCount: 0, peaks: [], trajectory: [] };
  const stageTotals = (v.timelines && v.timelines.stageTotals && v.timelines.stageTotals[mode]) || resolveStageTotals(rows);
  return { mode: mode, rows: rows, wait: wc, stageTotals: stageTotals };
}

function scopeSummaryText(v) {
  const projLabel = state.scope.project === 'all'
    ? '全部项目（当前采集快照边界）'
    : state.scope.project;
  if (state.scope.ids === null) {
    return projLabel + ' · 全部工作（' + v.flows.length + ' Flow / ' + activeSessionCount(v) + ' 会话 / ' + v.deliveries.length + ' 合入 PR）';
  }
  const modeLabel = state.scope.mode === 'worktree' ? 'Worktree' : state.scope.mode === 'session' ? 'Session' : state.scope.mode === 'pr' ? 'PR' : 'Flow';
  return projLabel + ' · 已筛选 ' + state.scope.ids.length + ' 个 ' + modeLabel;
}

function renderHeader(v) {
  const projects = getAvailableProjects();
  const winStart = (FACTS && FACTS.windowStart) || (PAYLOAD.target && PAYLOAD.target.windowStart) || null;
  const winEnd = (FACTS && FACTS.windowEnd) || (PAYLOAD.target && PAYLOAD.target.windowEnd) || null;
  const snapAt = (FACTS && FACTS.snapshotAt) || PAYLOAD.snapshotAt || PAYLOAD.generatedAt || null;
  const winText = winStart && winEnd ? (fmtDateTime(winStart) + ' — ' + fmtDateTime(winEnd)) : ((PAYLOAD.target && PAYLOAD.target.windowLabel) || '全量范围');
  const projSelect = HAS_FACTS && projects.length > 1
    ? '<select id="projectSelect" aria-label="切换项目"><option value="all"' + (state.scope.project === 'all' ? ' selected' : '') + '>全部项目</option>' + projects.map(function(p) {
        return '<option value="' + esc(p) + '"' + (state.scope.project === p ? ' selected' : '') + '>' + esc(p) + '</option>';
      }).join('') + '</select>'
    : '';
  const resetBtn = state.scope.ids !== null || state.scope.project !== 'all'
    ? btn('恢复全部', 'resetScope', '', 'btn')
    : '';
  const scopeBtn = HAS_FACTS ? btn('范围选择', 'openScope', '', 'btn primary') : '';
  const snapLabel = $('hdrSnap');
  if (snapLabel) snapLabel.textContent = '快照 ' + fmtDateTime(snapAt) + ' · ' + INITIAL_TZ;
  $('head').innerHTML =
    '<div class="head-meta">' +
      '<h1>' + esc(state.scope.project === 'all' ? '工程复盘 · ' + (projects.length > 1 ? projects.length + ' 个项目' : (projects[0] || '当前快照')) : state.scope.project) + '</h1>' +
      '<div class="boundary-note"><span>绝对窗口：<b>' + esc(winText) + '</b></span><span>时区：' + esc(INITIAL_TZ) + '</span><span>快照：' + esc(fmtDateTime(snapAt)) + '</span></div>' +
      '<p>当前范围：' + esc(scopeSummaryText(v)) + (HAS_FACTS ? '' : '（精简快照，仅展示预计算结果）') + '</p>' +
    '</div>' +
    '<div class="filters">' + projSelect + resetBtn + scopeBtn + '</div>';
}

function renderTabs() {
  $('tabs').innerHTML = TAB_DEFS.map(function(t, i) {
    const on = state.tab === i;
    return '<button type="button" role="tab" id="tab-' + esc(t.id) + '" aria-selected="' + (on ? 'true' : 'false') + '" aria-controls="content" tabindex="' + (on ? '0' : '-1') + '" class="' + (on ? 'on' : '') + '" data-action="tab" data-value="' + i + '">' + esc(t.label) + '</button>';
  }).join('');
}

function renderScoreRing(v) {
  const r = 54, c = 2 * Math.PI * r;
  let mainText = v.displayLabel || '待补证';
  let subText = '';
  let pctForArc = 0;
  let arcColor = '#8fa19e';
  let cls = 'text-val';
  if (v.isSessionScope) {
    mainText = '会话范围';
    subText = '不继承 PR 分';
    arcColor = '#7bb4a8';
  } else if (v.status === 'no_merges') {
    mainText = '无合入';
    subText = '0 笔交付';
  } else if (v.status === 'needs_evidence') {
    mainText = '待补证';
    subText = '共同样本 0/' + v.totalMerged;
  } else if (v.isRange) {
    mainText = v.scoreLow + '–' + v.scoreHigh;
    subText = 'M09 待补区间';
    pctForArc = Math.max(0, Math.min(100, v.scoreLow));
    arcColor = toneColor(scoreTone(v.scoreLow));
    cls = 'range-val';
  } else if (typeof v.score === 'number') {
    mainText = v.score.toFixed(1);
    subText = toneText(scoreTone(v.score));
    pctForArc = Math.max(0, Math.min(100, v.score));
    arcColor = toneColor(scoreTone(v.score));
    cls = '';
  }
  const offset = c * (1 - pctForArc / 100);
  return '<div class="ring"><svg width="128" height="128" viewBox="0 0 128 128" aria-hidden="true">' +
    '<circle cx="64" cy="64" r="' + r + '" fill="none" stroke="#ffffff26" stroke-width="9"></circle>' +
    '<circle cx="64" cy="64" r="' + r + '" fill="none" stroke="' + arcColor + '" stroke-width="9" stroke-linecap="round" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '"></circle>' +
    '</svg><div><b class="' + cls + '">' + esc(mainText) + '</b>' + (subText ? '<small>' + esc(subText) + '</small>' : '') + '</div></div>';
}

function renderOverview(v) {
  const tok = (v.windowResources && v.windowResources.tokens) || {};
  const ph = (v.windowResources && v.windowResources.proxyHours) || null;
  const pricing = tok.pricingCoverage || { priced: 0, total: 0, pct: null };
  const costNote = pricing.total > 0 ? ('覆盖 ' + pricing.priced + '/' + pricing.total + (tok.unknownCostRequests ? ' · 缺价 ' + tok.unknownCostRequests : '')) : '无请求定价';

  const activeSess = activeSessionCount(v);
  const kpiHtml = '<section class="panel"><div class="stats">' +
    '<div class="stat"><small>Flow / 会话</small><strong>' + fmtNum(v.flows.length) + ' / ' + fmtNum(activeSess) + '</strong><small>绑定 ' + (v.attributionSummary.boundSessions || 0) + ' · 待归属 ' + (v.attributionSummary.unboundSessions || 0) + '</small></div>' +
    '<div class="stat"><small>合入 PR</small><strong>' + (v.isSessionScope ? ('关联 ' + v.linkedDeliveries.length) : fmtNum(v.totalMerged)) + '</strong><small>' + (v.isSessionScope ? '仅背景关联' : ('共同样本 ' + v.commonCount + '/' + v.totalMerged)) + '</small></div>' +
    '<div class="stat"><small>新增 token</small><strong>' + fmtCompact(tok.addedTokens) + '</strong><small>不含 cacheRead（' + fmtCompact(tok.cacheReadTokens) + '）</small></div>' +
    '<div class="stat"><small>代理工时（估算）</small><strong>' + (ph ? fmtDurFloor(ph.totalMs) : '—') + '</strong><small>' + (ph ? ('上限 ' + (ph.gapMs / 1000) + 's · 并集 ' + fmtDurFloor(ph.unionMs)) : '缺请求明细') + '</small></div>' +
    '<div class="stat"><small>估价 USD</small><strong>' + esc(fmtUsd(tok.estimatedCostUsd)) + '</strong><small>' + esc(costNote) + '</small></div>' +
  '</div></section>';

  const headline = v.isSessionScope
    ? '仅统计所选会话投入与背景关联，不继承整笔 PR 评分。'
    : (v.status === 'partial_sample' ? ('样本综合评分 ' + v.commonCount + '/' + v.totalMerged + '（缺证笔次已移出共同样本）') : v.displayLabel);
  const scoreCard = '<section class="panel score">' +
    '<div class="between"><span class="eyebrow">过程质量主分 · v' + esc(V2.FORMULA_VERSION) + '</span>' + chip(v.alert && v.alert.triggered ? 'ALERT (exit 2)' : 'HEALTHY (exit 0)', v.alert && v.alert.triggered ? 'bad' : 'good') + '</div>' +
    '<div class="mid-row">' + renderScoreRing(v) + '<div class="grow"><h3>' + esc(headline) + '</h3><p>' + esc((v.alertPolicy && v.alertPolicy.note) || '旧版 75/60/-8 阈值已挂起待验证。') + '</p></div></div>' +
    '<div class="foot"><span>证据置信度：' + esc((v.confidence && v.confidence.level) || '—') + ' (' + esc(v.confidence && v.confidence.score != null ? v.confidence.score : '—') + '/100，独立指标)</span><span>' + esc(v.allFirstPass ? '全首审获准：M01 承 25 分' : '共同样本统一分子/分母重算') + '</span></div>' +
  '</section>';

  const dimBars = V2.V2_DIMENSIONS.map(function(dim) {
    const d = v.dimensions && v.dimensions[dim.id];
    const isRange = Boolean(d && d.isRange);
    const val = d && d.status !== 'pending' ? (isRange ? d.scoreLow : d.score) : null;
    const tone = scoreTone(val);
    const valLabel = d && d.status === 'scored' ? d.score.toFixed(1) : (isRange ? (d.scoreLow + '–' + d.scoreHigh) : '待核');
    return '<button type="button" class="bar" data-action="dimDetail" data-value="' + esc(dim.id) + '">' +
      '<span>' + esc(dim.label) + ' <small>(' + dim.weight + ')</small></span>' +
      trackBar(val || 0, toneColor(tone)) +
      '<b class="' + tone + '">' + esc(valLabel) + '</b>' +
      '<small class="' + tone + '">' + esc(toneText(tone)) + '</small>' +
    '</button>';
  }).join('');
  const dimsCard = panel('五维评分（点击展开 M01–M10）', '<div class="pad" style="padding-top:4px"><div class="bars">' + dimBars + '</div></div>', btn('完整依据 →', 'tab', '4'));

  const tl = activeTimeline(v);
  const waitRow = tl.stageTotals.phases.find(function(p) { return p.phase === 'wait'; });
  const waitHint = !v.isSessionScope && waitRow
    ? '<div class="hint between filters"><span>' + dot('wait') + '窗内待回复占累计交付历时 <b>' + esc(fmtPct(waitRow.totalMs, tl.stageTotals.totalDurationMs)) + '</b>（' + esc(fmtDur(waitRow.totalMs)) + ' · 去重覆盖 ' + esc(fmtDur(waitRow.unionMs)) + ' · 峰值 ' + tl.wait.peakCount + ' 笔）</span>' + btn('查看耗时瓶颈 →', 'gotoBottleneck', '') + '</div>'
    : '';

  const majorHtml = v.majorEvents.length
    ? '<div class="list">' + v.majorEvents.map(function(m) {
        const tone = m.severity === 'P0' ? 'bad' : 'mid';
        return btn('<span class="grow"><b>' + chip(m.severity || 'P1', tone) + ' ' + esc(m.kind) + (m.deliveryKey ? ' · ' + esc(m.deliveryKey) : '') + '</b><p>' + esc(m.detail || '—') + '</p></span><span class="amount"><small>' + esc(m.ts ? fmtShortTime(m.ts) : '时间未知') + '</small></span>', 'eventDetail', m.eventId, 'item');
      }).join('') + '</div>'
    : emptyBox('当前范围无重大/高风险事件。');

  const roleRows = (v.windowResources && v.windowResources.byRole) || [];
  const maxRoleTok = roleRows.reduce(function(mx, r) { return Math.max(mx, r.addedTokens || 0); }, 1);
  const distHtml = roleRows.length
    ? '<div class="pad" style="padding-top:4px">' + roleRows.map(function(r) {
        return '<div class="effort"><span><b>' + esc(r.role) + '</b> <small>' + r.sessionCount + ' 会话 · ' + r.requestCount + ' 请求</small></span>' + trackBar(100 * (r.addedTokens || 0) / maxRoleTok, '#348f80') + '<b>' + fmtCompact(r.addedTokens) + '</b></div>';
      }).join('') + '</div>'
    : emptyBox('当前范围无按角色请求明细。');

  const waitSummaryHtml = !v.isSessionScope && tl.rows.length
    ? '<div class="pad" style="padding-top:4px"><div class="mini mini-2x2">' +
        '<span><small>累计 PR 历时</small><b>' + esc(fmtDur(tl.stageTotals.totalDurationMs)) + '</b></span>' +
        '<span><small>时间线覆盖</small><b>' + v.timelines.coverage.covered + '/' + v.timelines.coverage.total + '</b></span>' +
        '<span><small>待回复去重覆盖</small><b>' + esc(waitRow ? fmtDur(waitRow.unionMs) : '0分') + '</b></span>' +
        '<span><small>并发峰值</small><b>' + tl.wait.peakCount + ' 笔</b></span>' +
      '</div></div>'
    : emptyBox(v.isSessionScope ? '单选会话不展示 PR 交付时间线。' : '当前范围暂无时间线数据。');

  let crossProjectHtml = '';
  const projects = getAvailableProjects();
  if (HAS_FACTS && state.scope.project === 'all' && projects.length > 1) {
    const rows = projects.map(function(p) {
      const pv = computeViewFromFacts({ project: p, mode: 'flow', ids: null }, state.gapMs);
      const pt = pv.windowResources.tokens;
      const ps = pv.status === 'no_merges' ? '无合入' : pv.status === 'needs_evidence' ? '待补证' : pv.isRange ? (pv.scoreLow + '–' + pv.scoreHigh) : (pv.score != null ? pv.score.toFixed(1) : '待核');
      const tone = pv.status === 'no_merges' || pv.status === 'needs_evidence' ? 'dim' : scoreTone(pv.scoreLow != null ? pv.scoreLow : pv.score);
      return '<tr><td>' + btn('<b>' + esc(p) + '</b>', 'pickProject', p) + '</td><td>' + activeSessionCount(pv) + '</td><td>' + pt.requestCount + '</td><td>' + fmtCompact(pt.addedTokens) + '</td><td>' + esc(fmtUsd(pt.estimatedCostUsd)) + '</td><td>' + pv.commonCount + '/' + pv.totalMerged + '</td><td>' + chip(ps, tone) + '</td></tr>';
    }).join('');
    crossProjectHtml = panel('跨项目对照', scrollTable('<table><thead><tr><th>项目</th><th>会话</th><th>请求</th><th>新增 token</th><th>估价 USD</th><th>计分/合入</th><th>样本分</th></tr></thead><tbody>' + rows + '</tbody></table>'));
  }

  const hasPartial = v.status === 'needs_evidence' && v.partialMetrics;
  const partialSummaryHtml = hasPartial
    ? (function() {
        const items = V2.V2_METRICS.map(function(def) {
          const pm = v.partialMetrics[def.id];
          if (!pm || pm.status === 'pending') return '';
          const val = pm.status === 'not_applicable' ? 'N/A' : pm.isRange ? (pm.scoreLow + '–' + pm.scoreHigh) : (pm.score != null ? pm.score.toFixed(1) : '—');
          const frac = pm.status === 'not_applicable' ? '不适用' : pm.isRange ? (pm.numerator + '–' + pm.numeratorHigh + '/' + pm.denominator) : (pm.numerator + '/' + pm.denominator);
          return '<span class="chip ' + (pm.status === 'not_applicable' ? 'dim' : scoreTone(pm.scoreLow != null ? pm.scoreLow : pm.score)) + '">' + esc(def.id + ' ' + def.label + '：' + val + ' (' + frac + ')') + '</span>';
        }).filter(Boolean);
        return items.length
          ? '<div class="hint"><b>可核分项（partialMetrics，因缺证未合成总分）：</b><div class="badge-row" style="margin-top:6px">' + items.join('') + '</div></div>'
          : '';
      })()
    : '';

  const showWaitCard = !v.isSessionScope && tl.rows.length > 0;
  return kpiHtml +
    '<div class="hero">' + scoreCard + dimsCard + '</div>' +
    partialSummaryHtml +
    waitHint +
    '<div class="grid">' +
      panel('关键与高风险事件（全量 ' + v.majorEvents.length + ' 项）', majorHtml) +
      '<div class="stack">' +
        (showWaitCard ? panel('等待与历时摘要', waitSummaryHtml, btn('耗时瓶颈 →', 'gotoBottleneck', '')) : '') +
        panel('工作分布（按角色新增 token）', distHtml) +
      '</div>' +
    '</div>' +
    crossProjectHtml;
}

function buildHourlyChart(v) {
  const reqs = v.windowRequests || [];
  if (!reqs.length) return '';
  const buckets = new Map();
  reqs.forEach(function(r) {
    if (!Number.isFinite(r.timestampMs)) return;
    const hrMs = Math.floor(r.timestampMs / 3600000) * 3600000;
    let b = buckets.get(hrMs);
    if (!b) { b = { hrMs: hrMs, sids: new Set(), reqs: 0, addedTokens: 0 }; buckets.set(hrMs, b); }
    if (r.sessionId) b.sids.add(r.sessionId);
    b.reqs++;
    b.addedTokens += requestAddedTokens(r);
  });
  const list = Array.from(buckets.values()).sort(function(a, b) { return a.hrMs - b.hrMs; });
  if (!list.length) return '';
  const maxSids = list.reduce(function(m, x) { return Math.max(m, x.sids.size); }, 1);
  const bars = list.map(function(b) {
    const h = Math.max(10, Math.round((100 * b.sids.size) / maxSids));
    const title = fmtShortTime(b.hrMs) + ' · ' + b.sids.size + ' 会话 / ' + b.reqs + ' 请求';
    return '<button type="button" class="tick" data-action="hourDetail" data-value="' + b.hrMs + '" aria-label="' + esc(title) + '" title="' + esc(title) + '"><span style="height:' + h + '%"></span></button>';
  }).join('');
  return panel('每小时活跃会话（点击柱条查看并行工作）',
    '<div class="pad" style="padding-top:4px"><div class="hist">' + bars + '</div><div class="between small"><span>' + esc(fmtShortTime(list[0].hrMs)) + '</span><span>峰值 ' + maxSids + ' 个活跃会话</span><span>' + esc(fmtShortTime(list[list.length - 1].hrMs)) + '</span></div></div>'
  );
}

function renderWork(v) {
  const modeMap = {};
  if (v.flows.length) modeMap.flow = 'Flow (' + v.flows.length + ')';
  if (v.worktrees.length) modeMap.worktree = 'Worktree (' + v.worktrees.length + ')';
  if (v.sessions.length) modeMap.session = 'Session (' + v.sessions.length + ')';
  if (!v.isSessionScope && v.deliveries.length) modeMap.pr = 'PR (' + v.deliveries.length + ')';

  const modeKeys = Object.keys(modeMap);
  if (!modeKeys.length) {
    return buildHourlyChart(v) + panel('工作内容', emptyBox('当前范围无对应的 Flow / Worktree / Session / PR 记录。'));
  }
  if (!modeMap[state.workMode]) state.workMode = modeKeys[0];

  const q = (state.workQuery || '').trim().toLowerCase();
  let items = [];
  if (state.workMode === 'flow') {
    items = v.flows.map(function(f) {
      return { kind: 'flow', id: f.id, shortLabel: f.shortLabel || f.id, name: f.name || f.id, repo: f.repo || '—', issues: f.linkedIssues || [], prs: f.linkedPrs || [], sessionCount: f.sessionCount || 0, requestCount: f.requestCount || 0, addedTokens: f.addedTokens || 0, proxyMs: f.proxyMs, estimatedCostUsd: f.estimatedCostUsd, status: f.hasMajorRisk ? '高风险' : '已采集', eventCount: v.agentKitEvents.filter(function(e) { return e.runId === f.id; }).length };
    });
  } else if (state.workMode === 'worktree') {
    const wtRootsView = getKnownWorktreeRootsClient(null);
    items = v.worktrees.map(function(w) {
      return { kind: 'worktree', id: w.id, repo: w.repo || '—', shortLabel: w.shortLabel || w.name || w.id, name: w.name || w.id, worktreePath: w.worktreePath, issues: w.linkedIssues || [], prs: w.linkedPrs || [], sessionCount: w.sessionCount || 0, requestCount: w.requestCount || 0, addedTokens: w.addedTokens || 0, proxyMs: w.proxyMs, estimatedCostUsd: w.estimatedCostUsd, status: w.hasMajorRisk ? '高风险' : '已采集', eventCount: v.agentKitEvents.filter(function(e) { return itemMatchesWorktreeClient(e, [w], null, 'worktree', wtRootsView); }).length };
    });
  } else if (state.workMode === 'session') {
    items = v.sessions.map(function(s) {
      return { kind: 'session', id: s.id, shortLabel: s.shortLabel || s.id, name: s.name || s.id, repo: s.repo || '—', issues: s.linkedIssues || [], prs: s.linkedPrs || [], sessionCount: 1, requestCount: s.requestCount || 0, addedTokens: s.addedTokens || 0, proxyMs: s.proxyMs, estimatedCostUsd: s.estimatedCostUsd, status: s.attributionStatus || 'unbound', eventCount: v.agentKitEvents.filter(function(e) { return e.sessionId === s.id; }).length };
    });
  } else {
    items = v.deliveries.map(function(d) {
      return { kind: 'pr', id: d.key, shortLabel: d.key, name: d.title || d.key, repo: d.repo || '—', issues: d.issues || [], prs: [d.key], sessionCount: (d.sessionIds || []).length, requestCount: 0, addedTokens: d.m06 && d.m06.totalTokens != null ? d.m06.totalTokens : null, proxyMs: d.m07 && d.m07.totalMs != null ? d.m07.totalMs : null, estimatedCostUsd: null, status: d.inCommonSample ? '已计分' : ('排除：' + (d.exclusionReasons || []).join(',')), eventCount: (d.eventIds || []).length };
    });
  }
  const filtered = q ? items.filter(function(it) {
    return [it.id, it.shortLabel, it.name, it.repo, it.status].concat(it.prs || [], (it.issues || []).map(function(n) { return '#' + n; })).join(' ').toLowerCase().includes(q);
  }) : items;
  currentWorkItems = filtered;

  const toolbar = '<div class="filters">' + segControl(modeMap, state.workMode, 'workMode') + '<input id="workQuery" type="search" value="' + esc(state.workQuery) + '" placeholder="搜索名称 / ID / PR" aria-label="搜索工作项"></div>';
  const rowsHtml = filtered.length
    ? scrollTable('<table><thead><tr><th>工作对象</th><th>关联 Issue / PR</th><th>状态</th><th>会话 / 请求</th><th>新增 token</th><th>估价 USD</th><th>agent-kit</th></tr></thead><tbody>' +
      filtered.map(function(it, idx) {
        const refText = []
          .concat((it.issues || []).map(function(n) { return 'Issue #' + n; }))
          .concat((it.prs || []))
          .join(' · ') || '—';
        return '<tr><td class="wraptext">' + btn('<b>' + esc(it.shortLabel) + '</b>', 'workDetail', String(idx)) + '<small>' + esc(it.name) + '</small><small class="id">' + esc(it.repo) + ' · ' + esc(it.id) + '</small></td>' +
          '<td class="wraptext">' + esc(refText) + '</td>' +
          '<td>' + chip(it.status, it.status === '高风险' || it.status === 'conflict' ? 'bad' : it.status === '已计分' ? 'good' : 'dim') + '</td>' +
          '<td>' + it.sessionCount + ' / ' + it.requestCount + '</td>' +
          '<td>' + (it.addedTokens != null ? fmtCompact(it.addedTokens) : '—') + '</td>' +
          '<td>' + esc(it.estimatedCostUsd != null ? fmtUsd(it.estimatedCostUsd) : '—') + '</td>' +
          '<td>' + (it.eventCount > 0 ? chip(it.eventCount + ' 条记录', 'mid') : '—') + '</td></tr>';
      }).join('') + '</tbody></table>')
    : emptyBox('没有匹配的工作项，请调整搜索关键词。');

  const linkedBg = v.isSessionScope && v.linkedDeliveries.length
    ? panel('直接关联交付背景（不继承 PR 评分）', '<div class="list">' + v.linkedDeliveries.map(function(d) {
        return '<div class="item"><div class="grow"><b>' + esc(d.key) + '</b><p>' + esc(d.title || '—') + '</p></div><span class="amount">' + chip('仅背景关联', 'dim') + '</span></div>';
      }).join('') + '</div>')
    : '';

  return buildHourlyChart(v) + panel('工作内容', '<div class="table-wrap">' + rowsHtml + '</div>', toolbar) + linkedBg;
}

function renderBottleneck(v) {
  const tl = activeTimeline(v);
  if (v.isSessionScope || !tl.rows.length) {
    const ph = v.windowResources && v.windowResources.proxyHours;
    const rows = v.sessions.map(function(s) {
      const ms = (ph && ph.perSession && ph.perSession[s.id]) || s.proxyMs || 0;
      return { s: s, ms: ms };
    }).sort(function(a, b) { return b.ms - a.ms; });
    const maxMs = rows.reduce(function(m, x) { return Math.max(m, x.ms); }, 1);
    const body = rows.length
      ? '<div class="timebody">' + rows.map(function(x) {
          return '<div class="effort"><span class="wraptext"><b>' + esc(x.s.shortLabel || x.s.id) + '</b> <small class="id">' + esc(x.s.id) + '</small></span>' + trackBar(100 * x.ms / maxMs, '#348f80') + '<b>' + esc(fmtDurExact(x.ms)) + '</b></div>';
        }).join('') + '</div>'
      : emptyBox('当前范围无会话工时数据。');
    return '<div class="hint">' + (v.isSessionScope ? '当前为会话范围：仅展示所选会话代理工时排行（估算）。交付时间线需关联 Flow 或 Worktree。' : '当前范围暂无带时间线阶段的合入 PR。') + '</div>' + panel('会话工时排行（估算）', body, '<small>间隔上限 ' + (v.gapMs / 1000) + 's</small>');
  }

  const activeRepos = Array.from(new Set(v.rawDeliveries.map(function(d) { return d.repo; }).filter(Boolean)));
  const repoCount = activeRepos.length;
  const prefixMap = buildRepoPrefixes(activeRepos);
  const dk = function(key, compact) { return shortDeliveryKey(key, repoCount, compact, prefixMap); };

  const totalMs = tl.stageTotals.totalDurationMs;
  const top3 = tl.stageTotals.phases.filter(function(p) { return p.phase !== 'other'; }).slice(0, 3);
  const cardsHtml = top3.length
    ? '<div class="highlights">' + top3.map(function(p) {
        const meta = PHASE_META[p.phase] || PHASE_META.other;
        const extra = p.phase === 'wait'
          ? ('去重覆盖 ' + fmtDur(p.unionMs) + ' · 最长单段 ' + fmtDur(p.longestMs) + ' · 峰值 ' + tl.wait.peakCount + ' 笔')
          : ('去重覆盖 ' + fmtDur(p.unionMs) + ' · ' + p.deliveryCount + ' 笔交付');
        const durByKey = {};
        (p.items || []).forEach(function(it) {
          durByKey[it.deliveryKey] = (durByKey[it.deliveryKey] || 0) + (it.durationMs || 0);
        });
        const repKeys = (p.deliveryKeys || []).slice().sort(function(a, b) {
          return (durByKey[b] || 0) - (durByKey[a] || 0) || String(a).localeCompare(String(b));
        }).slice(0, 3).map(function(k) { return dk(k, false); });
        return '<button type="button" class="panel timecard" data-action="stageDetail" data-value="' + esc(p.phase) + '">' +
          '<div>' + dot(p.phase) + '<b>' + esc(meta.label) + '</b></div>' +
          '<div class="timevalue">' + esc(fmtDur(p.totalMs)) + '<span>' + esc(fmtPct(p.totalMs, totalMs)) + '</span></div>' +
          trackBar(totalMs > 0 ? (100 * p.totalMs) / totalMs : 0, meta.color) +
          '<p>' + esc(extra) + '</p>' +
          '<p>代表：' + esc(repKeys.join('、')) + '</p>' +
        '</button>';
      }).join('') + '</div>'
    : '';

  const byClock = state.layout !== 'rank';
  const rows = tl.rows.slice();
  if (byClock) rows.sort(function(a, b) { return (a.endMs || 0) - (b.endMs || 0); });
  else rows.sort(function(a, b) { return (b.rowDurationMs || 0) - (a.rowDurationMs || 0); });

  const left = byClock ? Math.min.apply(null, rows.map(function(r) { return r.startMs; })) : 0;
  const right = byClock ? Math.max.apply(null, rows.map(function(r) { return r.endMs; })) : (rows[0].rowDurationMs || 1);
  const scale = Math.max(1, right - left);

  const ticks = [0, 1, 2, 3, 4].map(function(i) {
    const val = left + (i * scale) / 4;
    return '<span>' + esc(byClock ? fmtShortTime(val) : (i === 0 ? '0' : fmtDur(val))) + '</span>';
  }).join('');
  const axis = '<div class="trow taxis"><small>' + (byClock ? '<span class="hdr-full">按合入时刻</span><span class="hdr-short">合入</span>' : '<span class="hdr-full">按历时降序</span><span class="hdr-short">历时</span>') + '</small><div class="axis-marks">' + ticks + '</div><small>' + (state.clockMode === 'full' ? '全程历时' : '窗内历时') + '</small></div>';

  const peaks = tl.wait.peaks || [];
  const peakBands = byClock && tl.wait.peakCount > 1
    ? peaks.map(function(pk) {
        const lPct = (100 * (Math.max(left, pk.startMs) - left)) / scale;
        const wPct = (100 * Math.max(0, Math.min(right, pk.endMs) - Math.max(left, pk.startMs))) / scale;
        return wPct > 0 ? '<i class="shade" style="left:' + lPct.toFixed(3) + '%;width:' + wPct.toFixed(3) + '%"></i>' : '';
      }).join('')
    : '';

  const concStrip = byClock && tl.wait.trajectory && tl.wait.trajectory.length
    ? '<div class="trow concurrency"><small><b><span class="hdr-full">并发待回复</span><span class="hdr-short">并发</span></b></small><div class="rail">' +
      tl.wait.trajectory.map(function(seg, idx) {
        const lPct = (100 * (Math.max(left, seg.startMs) - left)) / scale;
        const wPct = (100 * Math.max(0, Math.min(right, seg.endMs) - Math.max(left, seg.startMs))) / scale;
        if (wPct <= 0) return '';
        const isPeak = seg.count === tl.wait.peakCount && tl.wait.peakCount > 1;
        const hPct = Math.max(30, (100 * seg.count) / Math.max(1, tl.wait.peakCount));
        const bg = isPeak ? '#a94f11' : '#f3be78';
        const cntHtml = (wPct >= 3.5 ? '<span class="c-d">' + seg.count + '</span>' : '') + (wPct >= 6 ? '<span class="c-m">' + seg.count + '</span>' : '');
        return '<button type="button" class="' + (isPeak ? 'peak' : '') + '" style="left:' + lPct.toFixed(3) + '%;width:' + wPct.toFixed(3) + '%;height:' + hPct.toFixed(1) + '%;background:' + bg + '" data-action="concDetail" data-value="' + idx + '" title="' + esc(seg.count + ' 笔待回复：' + seg.deliveryKeys.join(', ')) + '">' + cntHtml + '</button>';
      }).join('') + '</div><small>峰值 ' + tl.wait.peakCount + '</small></div>'
    : '';

  const lanes = rows.map(function(row) {
    const dMeta = v.rawDeliveries.find(function(x) { return x.key === row.deliveryKey; }) || {};
    const titleHtml = btn('<b class="dk-full">' + esc(dk(row.deliveryKey, false)) + '</b><b class="dk-short">' + esc(dk(row.deliveryKey, true)) + '</b>' + (row.crossWindow ? '<em>跨窗</em>' : '') + '<small>' + esc(dMeta.title || '') + '</small>', 'timelineDetail', row.deliveryKey, 'rowtitle', ' title="' + esc(row.deliveryKey + (dMeta.title ? ' · ' + dMeta.title : '')) + '"');
    const segs = (row.segments || []).map(function(seg, sIdx) {
      const meta = PHASE_META[seg.phase] || PHASE_META.other;
      const offset = byClock ? seg.startMs - left : seg.startMs - row.startMs;
      const lPct = (100 * offset) / scale;
      const wPct = (100 * seg.durationMs) / scale;
      const faint = state.highlightPhase && state.highlightPhase !== seg.phase ? ' faint' : '';
      const segLabel = wPct >= 14 ? (meta.label + ' ' + fmtDur(seg.durationMs)) : wPct >= 7 ? meta.label : '';
      return '<button type="button" class="piece' + faint + '" style="left:' + lPct.toFixed(3) + '%;width:' + Math.max(0.25, wPct).toFixed(3) + '%;background:' + meta.color + ';color:' + meta.ink + '" data-action="segDetail" data-value="' + esc(row.deliveryKey + '|' + sIdx) + '" title="' + esc(row.deliveryKey + ' · ' + meta.label + ' ' + fmtDur(seg.durationMs)) + '">' + esc(segLabel) + '</button>';
    }).join('');
    return '<div class="trow tline">' + titleHtml + '<div class="rail">' + peakBands + segs + '</div>' + btn(esc(fmtDur(row.rowDurationMs)), 'timelineDetail', row.deliveryKey, 'rowtime') + '</div>';
  }).join('');

  const surgeBar = byClock && peaks.length && tl.wait.peakCount > 1
    ? '<div class="surges"><b>' + tl.wait.peakCount + ' 笔同时待回复峰值</b>' + peaks.map(function(pk, i) {
        return btn(esc(fmtShortTime(pk.startMs) + '–' + fmtHourOnly(pk.endMs) + ' (' + pk.deliveryKeys.map(function(k) { return dk(k, false); }).join(' ') + ')'), 'peakDetail', String(i), 'surge');
      }).join('') + '</div>'
    : '';

  const legendHtml = '<div class="legend">' +
    V2.PHASE_PRIORITY.filter(function(k) { return tl.stageTotals.phases.some(function(p) { return p.phase === k; }); }).map(function(k) {
      const meta = PHASE_META[k] || PHASE_META.other;
      return btn(dot(k) + esc(meta.label), 'togglePhase', k, state.highlightPhase === k ? 'active' : '');
    }).join('') +
    (state.highlightPhase ? btn('复位高亮', 'togglePhase', '', 'link') : '') +
  '</div>';

  const syncRow = tl.stageTotals.phases.find(function(p) { return p.phase === 'sync'; });
  const syncHtml = syncRow
    ? '<div class="redo">' + dot('sync') + btn('换树复验共 ' + fmtDur(syncRow.totalMs) + ' · ' + syncRow.deliveryKeys.map(function(k) {
        const ms = syncRow.items.filter(function(it) { return it.deliveryKey === k; }).reduce(function(s, x) { return s + x.durationMs; }, 0);
        return dk(k, false) + ' ' + fmtDur(ms);
      }).join(' · ') + ' →', 'stageDetail', 'sync') + '</div>'
    : '';

  const maxStage = tl.stageTotals.phases.length ? Math.max(1, tl.stageTotals.phases[0].totalMs) : 1;
  const rankRows = tl.stageTotals.phases.map(function(p) {
    const meta = PHASE_META[p.phase] || PHASE_META.other;
    return '<button type="button" class="tally" data-action="stageDetail" data-value="' + esc(p.phase) + '">' +
      '<span>' + dot(p.phase) + '<b>' + esc(meta.label) + '</b></span>' +
      trackBar((100 * p.totalMs) / maxStage, meta.color) +
      '<strong>' + esc(fmtDur(p.totalMs)) + '</strong>' +
      '<span>' + esc(fmtPct(p.totalMs, totalMs)) + '</span>' +
      '<span>' + esc(fmtDur(p.unionMs)) + '</span>' +
      '<small>' + p.deliveryCount + ' 笔</small>' +
    '</button>';
  }).join('');

  const chartTools = segControl({ clock: '真实时间', rank: '耗时排行' }, state.layout, 'layout') +
    segControl({ window: '当前窗口', full: '追溯全程' }, state.clockMode, 'clockMode');

  return '<div class="timehead"><h2>累计 PR 历时 ' + esc(fmtDur(totalMs)) + '</h2><div class="filters"><small>时间线覆盖 ' + v.timelines.coverage.covered + '/' + v.timelines.coverage.total + ' 笔 · 并行分别累计</small>' + btn('口径说明', 'timingModal', '') + '</div></div>' +
    cardsHtml +
    panel('交付时间线', '<div class="timebody">' + legendHtml + axis + concStrip + lanes + surgeBar + syncHtml + '<p class="tip" style="margin-top:8px">同一 PR 每秒仅归入最高优先级阶段（wait &gt; plan &gt; sync &gt; hand &gt; fix &gt; review &gt; init &gt; test &gt; other）。切布局不改数值，点击色段看详情，点击行名看全阶段。</p></div>', chartTools) +
    panel('完整 9 阶段排行', '<div class="timebody"><div class="tally th"><span>阶段</span><span>累计时长占比</span><span>累计</span><span>占比</span><span>去重覆盖</span><span>交付</span></div>' + rankRows + '</div>');
}

function renderResources(v) {
  const tok = (v.windowResources && v.windowResources.tokens) || {};
  const ph = (v.windowResources && v.windowResources.proxyHours) || null;
  const sens = (v.windowResources && v.windowResources.proxySensitivity) || null;
  const direct = v.directEffortSummary || {};
  const pricing = tok.pricingCoverage || { priced: 0, unpriced: 0, total: 0, pct: null };

  const boundaryNote = '<div class="hint"><b>三层计量边界：</b>窗内资源按请求发生时刻入窗（含未合入/协调/审查/待归属）；交付直接投入仅含共同样本首版与返修（允许跨窗追溯，不增加本窗费用）；交付历时用于瓶颈定位。新增 token 不含 cacheRead，reasoning 已在 outputTokens 内。</div>';

  const tokCards = '<div class="mini">' +
    '<span><small>新增 token（不含缓存读）</small><b>' + (tok.addedTokens != null ? fmtNum(tok.addedTokens) : '未知') + '</b></span>' +
    '<span><small>cacheRead 单列</small><b>' + fmtNum(tok.cacheReadTokens || 0) + '</b></span>' +
    '<span><small>含缓存处理总量</small><b>' + (tok.totalWithCacheReadTokens != null ? fmtNum(tok.totalWithCacheReadTokens) : '—') + '</b></span>' +
    '<span><small>估价 USD（定价覆盖 ' + (pricing.pct != null ? pricing.pct + '%' : '—') + '）</small><b>' + esc(fmtUsd(tok.estimatedCostUsd)) + '</b></span>' +
    '<span><small>缺价请求</small><b>' + (tok.unknownCostRequests != null ? fmtNum(tok.unknownCostRequests) : '未知') + '</b></span>' +
  '</div>' + ((tok.unknownPriceModels && tok.unknownPriceModels.length) ? '<p class="tip" style="margin-top:8px">缺价模型（未编造价格，单列未知）：<code>' + esc(tok.unknownPriceModels.join(', ')) + '</code></p>' : '');

  const phHtml = ph
    ? '<div class="mini" style="margin-top:12px">' +
        '<span><small>代理工时（估算 · ' + (ph.gapMs / 1000) + 's）</small><b>' + esc(fmtDurFloor(ph.totalMs)) + '</b></span>' +
        '<span><small>活跃区间并集</small><b>' + esc(fmtDurFloor(ph.unionMs)) + '</b></span>' +
        '<span><small>平均活跃并发</small><b>' + (ph.avgConcurrency || 0).toFixed(2) + 'x</b></span>' +
        '<span><small>剔除长间隔段数</small><b>' + fmtNum(ph.droppedCount || 0) + '</b></span>' +
        '<span><small>单请求不可估时会话</small><b>' + fmtNum(ph.unobservableSessions || 0) + '</b></span>' +
      '</div>'
    : '<p class="tip" style="margin-top:8px">缺少请求级时间戳，无法计算代理工时与敏感性。</p>';

  const gapButtons = HAS_FACTS && v.windowResources.granularity === 'request'
    ? segControl({ '60000': '60s', '120000': '120s', '300000': '300s' }, String(state.gapMs), 'gapMs')
    : '<small>默认上限 ' + (v.gapMs / 1000) + 's</small>';

  let sensHtml = '';
  if (sens && Array.isArray(sens.items)) {
    const scoreByGap = v.sensitivityByGapMs || {};
    sensHtml = scrollTable('<table><thead><tr><th>间隔上限</th><th>代理工时（估算）</th><th>活跃并集</th><th>平均并发</th><th>剔除段数</th><th>M07 得分</th><th>总分 / 区间</th></tr></thead><tbody>' +
      sens.items.map(function(it) {
        const sg = scoreByGap[it.gapMs] || null;
        const m07 = sg && sg.m07 && sg.m07.status === 'scored' ? sg.m07.score.toFixed(1) : '—';
        const tot = sg ? (sg.isRange ? (sg.scoreLow + '–' + sg.scoreHigh) : (sg.score != null ? sg.score.toFixed(1) : '—')) : '—';
        return '<tr><td><b>' + (it.gapMs / 1000) + 's</b>' + (it.gapMs === v.gapMs ? ' ' + chip('当前', 'good') : '') + '</td><td>' + esc(fmtDurFloor(it.totalMs)) + '</td><td>' + esc(fmtDurFloor(it.unionMs)) + '</td><td>' + (it.avgConcurrency || 0).toFixed(2) + 'x</td><td>' + it.droppedCount + '</td><td>' + esc(m07) + '</td><td>' + esc(tot) + '</td></tr>';
      }).join('') + '</tbody></table>');
  } else {
    sensHtml = emptyBox('缺少请求级数据，暂无 60/120/300s 敏感性复算表。');
  }

  const roleRows = (v.windowResources && v.windowResources.byRole) || [];
  const roleTable = roleRows.length
    ? scrollTable('<table><thead><tr><th>角色/工作类型</th><th>会话数</th><th>请求数</th><th>新增 token</th><th>cacheRead</th><th>估价 USD</th><th>占比</th></tr></thead><tbody>' +
      roleRows.map(function(r) {
        return '<tr><td><b>' + esc(r.role) + '</b></td><td>' + r.sessionCount + '</td><td>' + r.requestCount + '</td><td>' + fmtNum(r.addedTokens) + '</td><td>' + fmtNum(r.cacheReadTokens) + '</td><td>' + esc(fmtUsd(r.estimatedCostUsd)) + '</td><td>' + (r.tokenSharePct != null ? r.tokenSharePct + '%' : '—') + '</td></tr>';
      }).join('') + '</tbody></table>')
    : emptyBox('无按角色分布数据。');

  const directHtml = '<div class="pad" style="padding-top:4px"><div class="mini">' +
    '<span><small>首版直接投入 token</small><b>' + fmtNum(direct.initialTokens || 0) + '</b><small>' + esc(fmtPct(direct.initialTokens || 0, direct.totalDirectTokens || 0)) + '</small></span>' +
    '<span><small>返修直接投入 token</small><b>' + fmtNum(direct.reworkTokens || 0) + '</b><small>' + esc(fmtPct(direct.reworkTokens || 0, direct.totalDirectTokens || 0)) + '</small></span>' +
    '<span><small>首版直接工时（估算）</small><b>' + esc(fmtDurFloor(direct.initialMs || 0)) + '</b><small>' + esc(fmtPct(direct.initialMs || 0, direct.totalDirectMs || 0)) + '</small></span>' +
    '<span><small>返修直接工时（估算）</small><b>' + esc(fmtDurFloor(direct.reworkMs || 0)) + '</b><small>' + esc(fmtPct(direct.reworkMs || 0, direct.totalDirectMs || 0)) + '</small></span>' +
    '<span><small>窗前追溯 token（不入本窗费用）</small><b>' + fmtNum(direct.preWindowTokens || 0) + '</b><small>' + esc(direct.preWindowCostUsd != null ? fmtUsd(direct.preWindowCostUsd) : '—') + '</small></span>' +
  '</div></div>';

  return boundaryNote +
    panel('窗内资源与代理工时（估算）', '<div class="pad" style="padding-top:4px">' + tokCards + phHtml + '</div>', gapButtons) +
    panel('60 / 120 / 300s 敏感性复算（仅 M07 随上限变化）', sensHtml) +
    panel('交付直接投入（首版 vs 返修）', directHtml) +
    panel('按角色 / 工作类型分布', roleTable);
}

function renderOwner(v) {
  const m10 = v.metrics && v.metrics.M10;
  const countedByMsg = new Map();
  const excludedRows = [];
  v.deliveries.forEach(function(d) {
    ((d.m10 && d.m10.countedRounds) || []).forEach(function(r) {
      let item = countedByMsg.get(r.messageKey);
      if (!item) { item = { messageKey: r.messageKey, messageId: r.messageId, kind: r.kind, inWindow: r.inWindow, summary: r.summary, deliveries: [] }; countedByMsg.set(r.messageKey, item); }
      if (!item.deliveries.includes(d.key)) item.deliveries.push(d.key);
    });
    ((d.m10 && d.m10.excludedRounds) || []).forEach(function(r) {
      excludedRows.push({ deliveryKey: d.key, kind: r.kind, messageId: r.messageId, summary: r.summary, inWindow: r.inWindow });
    });
  });
  const countedList = Array.from(countedByMsg.values());
  const sharedList = countedList.filter(function(r) { return r.deliveries.length > 1; });
  const unresolved = (v.timelines && v.timelines.unresolvedWaits) || [];

  const summary = '<div class="pad" style="padding-top:4px"><div class="mini">' +
    '<span><small>交付全程去重追加轮次</small><b>' + (m10 && m10.dedupedRoundCount != null ? m10.dedupedRoundCount : countedList.length) + '</b></span>' +
    '<span><small>窗内去重追加轮次</small><b>' + (m10 && m10.dedupedInWindowRoundCount != null ? m10.dedupedInWindowRoundCount : countedList.filter(function(r) { return r.inWindow; }).length) + '</b></span>' +
    '<span><small>例行许可（不计 M10）</small><b>' + excludedRows.filter(function(r) { return r.kind === 'routine_merge'; }).length + '</b></span>' +
    '<span><small>跨 PR 共享裁决（已去重）</small><b>' + sharedList.length + '</b></span>' +
    '<span><small>未结请示</small><b>' + unresolved.length + '</b></span>' +
  '</div></div>';

  const countedTable = countedList.length
    ? scrollTable('<table><thead><tr><th>消息标识（去重键）</th><th>类型</th><th>窗内/窗前</th><th>涉及 PR</th><th>摘要</th></tr></thead><tbody>' +
      countedList.map(function(r) {
        return '<tr><td><code class="id">' + esc(r.messageId || r.messageKey) + '</code>' + (r.deliveries.length > 1 ? ' ' + chip('按消息 ID 去重', 'good') : '') + '</td><td>' + esc(OWNER_KIND_LABELS[r.kind] || r.kind || '追加裁决') + '</td><td>' + (r.inWindow ? '窗内' : '窗前追溯') + '</td><td class="wraptext">' + esc(r.deliveries.join(', ')) + '</td><td class="wraptext">' + esc(r.summary || '—') + '</td></tr>';
      }).join('') + '</tbody></table>')
    : emptyBox('当前范围无追加裁决记录。');

  const excludedTable = excludedRows.length
    ? scrollTable('<table><thead><tr><th>交付</th><th>类型</th><th>消息标识</th><th>摘要</th></tr></thead><tbody>' +
      excludedRows.map(function(r) {
        return '<tr><td>' + esc(r.deliveryKey) + '</td><td>' + esc(OWNER_KIND_LABELS[r.kind] || r.kind || '排除') + '</td><td><code class="id">' + esc(r.messageId || '—') + '</code></td><td class="wraptext">' + esc(r.summary || '—') + '</td></tr>';
      }).join('') + '</tbody></table>')
    : emptyBox('无例行许可或已排除交互记录。');

  const openTable = unresolved.length
    ? '<div class="list">' + unresolved.map(function(w) {
        return '<div class="item"><div class="grow"><b>' + esc(w.deliveryKey) + ' · ' + esc(w.label || '未结请示') + '</b><p>' + esc(w.reason || '尚未配对到回复') + '</p>' + renderEvidenceRefs(w.ref ? [w.ref] : []) + '</div><span class="amount">' + chip('未结', 'mid') + '<small>' + esc(w.startMs ? fmtShortTime(w.startMs) : '—') + '</small></span></div>';
      }).join('') + '</div>'
    : emptyBox('当前无未结请示。');

  return panel('Owner 介入汇总（M10）', summary) +
    panel('追加裁决明细（按消息 ID 去重）', countedTable) +
    panel('例行许可与已排除消息（不计入 M10）', excludedTable) +
    panel('未结请示（单列）', openTable);
}

function renderCost(v) {
  const showFull = !v.isSessionScope && v.deliveries.length > 0;
  const navOpts = showFull
    ? { time: '耗时瓶颈', money: '资源投入', owner: 'Owner 介入' }
    : { time: '会话工时', money: '资源投入' };
  if (!navOpts[state.costMode]) state.costMode = 'time';
  const top = '<div class="between filters">' + segControl(navOpts, state.costMode, 'costMode') + '</div>';
  if (state.costMode === 'money') return top + renderResources(v);
  if (state.costMode === 'owner') return top + renderOwner(v);
  return top + renderBottleneck(v);
}

function eventMatchesFilter(ev, filterId) {
  if (filterId === 'all') return true;
  const k = String(ev.kind || '').toLowerCase();
  if (filterId === 'review') return /review/.test(k);
  if (filterId === 'merge_gate') return k === 'merge_gate';
  if (filterId === 'pause') return /pause|stop|dispatch_stop|plan/.test(k);
  if (filterId === 'handoff') return /handoff|interrupt|reattach|compaction/.test(k);
  if (filterId === 'guard') return k === 'guard_denied' || ev.verdict === 'false_positive';
  if (filterId === 'wrong_env') return k === 'wrong_env' || ev.isMajorRisk || ev.severity === 'P0';
  return !(/review|merge_gate|pause|handoff|guard_denied|wrong_env/.test(k));
}

function renderAgentKit(v) {
  const evs = v.agentKitEvents || [];
  const benefits = evs.filter(function(e) { return e.verdict === 'benefit'; }).length;
  const burdens = evs.filter(function(e) { return e.verdict === 'false_positive'; }).length;
  const pending = evs.filter(function(e) { return e.verdict === 'pending' || e.verdict === 'missed' || !e.verdict; }).length;
  const ve = v.versionEvidence || {};
  const repHash = ve.reportTimeLock && ve.reportTimeLock.primaryHash ? ve.reportTimeLock.primaryHash.slice(0, 12) : '未知';
  const repoHash = ve.repoTimeLock && ve.repoTimeLock.primaryHash ? ve.repoTimeLock.primaryHash.slice(0, 12) : (typeof ve.repoTimeLock === 'string' ? ve.repoTimeLock.slice(0, 12) : '未知');
  const loadedKeys = ve.sessionLoadedHashes ? Object.keys(ve.sessionLoadedHashes) : [];

  const summary = '<div class="verdict-grid">' +
    '<div class="panel kpi-card"><small>机制收益</small><strong class="good">' + benefits + '</strong><small>经核实有效的拦截/纠偏</small></div>' +
    '<div class="panel kpi-card"><small>误拦 / 负担</small><strong class="bad">' + burdens + '</strong><small>误拦、重编排或额外摩擦</small></div>' +
    '<div class="panel kpi-card"><small>待核缺口</small><strong class="mid">' + pending + '</strong><small>单凭次数不生成正向背书</small></div>' +
    '<div class="panel kpi-card"><small>guard_denied 总数</small><strong>' + (v.guardSummary.guardDeniedCount || 0) + '</strong><small>' + esc(v.guardSummary.status === 'needs_review' ? '待逐条核实' : '无拦截记录') + '</small></div>' +
  '</div>';

  const versionPanel = panel('三层版本证据（避免错归）',
    '<div class="pad" style="padding-top:4px"><div class="mini">' +
      '<span><small>生成报告时锁</small><b class="id">' + esc(repHash) + '</b></span>' +
      '<span><small>当时仓库锁</small><b class="id">' + esc(repoHash) + '</b></span>' +
      '<span><small>会话实际加载已证 / 未知</small><b>' + (ve.knownSessionCount || 0) + ' / ' + (ve.unknownSessionCount || 0) + '</b></span>' +
    '</div>' + (loadedKeys.length ? '<div class="badge-row" style="margin-top:10px">' + loadedKeys.map(function(h) {
      return chip(h.slice(0, 12) + ' ×' + ve.sessionLoadedHashes[h].count, 'dim');
    }).join('') + '</div>' : '<p class="tip" style="margin-top:8px">会话实际加载版本：未知（仅 repository lock 或缺少 runtime_loaded / sessionLoadedHash 证据）。</p>') + '</div>'
  );

  const filterBar = '<div class="filters">' + AGENTKIT_FILTER_DEFS.map(function(f) {
    const on = state.eventFilter === f.id;
    return '<button type="button" class="chip filter-btn' + (on ? ' on' : '') + '" aria-pressed="' + (on ? 'true' : 'false') + '" data-action="eventFilter" data-value="' + esc(f.id) + '">' + esc(f.label) + '</button>';
  }).join('') + '</div>';

  const list = evs.filter(function(e) { return eventMatchesFilter(e, state.eventFilter); });
  const listHtml = list.length
    ? '<div class="list">' + list.map(function(e) {
        const vTone = e.verdict === 'benefit' ? 'good' : e.verdict === 'false_positive' || e.verdict === 'missed' ? 'bad' : 'dim';
        const vLabel = e.verdict === 'benefit' ? '收益' : e.verdict === 'false_positive' ? '误拦' : e.verdict === 'missed' ? '漏拦' : e.verdict === 'neutral' ? '普通动作' : '待核';
        return btn('<span class="grow"><b>' + chip(e.kind, e.isMajorRisk ? 'bad' : 'dim') + ' ' + chip(vLabel, vTone) + ' <code class="id">' + esc(e.eventId) + '</code></b><p>' + esc(e.detail || e.outcome || '—') + '</p><small>' + esc([e.deliveryKey, e.runId, e.bucket || '归属待核'].filter(Boolean).join(' · ')) + '</small></span><span class="amount"><small>' + esc(e.ts ? fmtShortTime(e.ts) : '—') + '</small></span>', 'eventDetail', e.eventId, 'item');
      }).join('') + '</div>'
    : emptyBox('当前筛选下无 agent-kit 事件记录。');

  return summary + versionPanel + panel('事件明细（与其它 Tab 共用同一 eventId）', listHtml, filterBar);
}

function renderRubric(v) {
  const hasPartial = v.status === 'needs_evidence' && v.partialMetrics;
  const metricRows = V2.V2_METRICS.map(function(def) {
    const rawM = (v.metrics && v.metrics[def.id]) || {};
    const pm = hasPartial ? v.partialMetrics[def.id] : null;
    const usePartial = hasPartial && pm && pm.status !== 'pending';
    const m = usePartial ? pm : rawM;
    const frac = m.status === 'not_applicable' ? '不适用' : m.isRange ? (m.numerator + '–' + m.numeratorHigh + '/' + m.denominator) : ((m.numerator != null ? m.numerator : 0) + '/' + (m.denominator != null ? m.denominator : 0));
    const scoreTxt = m.status === 'not_applicable' ? 'N/A' : m.status === 'pending' ? '待核' : m.isRange ? (m.scoreLow + '–' + m.scoreHigh) : (m.score != null ? m.score.toFixed(1) : '待核');
    const contribTxt = usePartial || m.status === 'not_applicable' || m.status === 'pending' ? '—' : m.isRange ? (m.contributionLow + '–' + m.contributionHigh) : (m.contribution != null ? m.contribution.toFixed(1) : '—');
    const tone = m.status === 'not_applicable' || m.status === 'pending' ? 'dim' : scoreTone(m.scoreLow != null ? m.scoreLow : m.score);
    const statusLabel = usePartial ? (m.status + '（可核·未合总分）') : (m.status || 'pending');
    return '<tr><td><b>' + def.id + '</b> ' + esc(def.label) + '</td><td>' + esc(DIM_LABELS[def.dimension] || def.dimension) + '</td><td>' + def.weight + '</td><td>' + (m.effectiveWeight != null ? m.effectiveWeight : def.weight) + '</td><td>' + esc(frac) + '</td><td>' + chip(scoreTxt, tone) + '</td><td>' + esc(contribTxt) + '</td><td>' + esc(statusLabel) + '</td></tr>';
  }).join('');

  const qdRows = v.deliveries.map(function(d) {
    const rTree = d.reviewTreeSha ? d.reviewTreeSha.slice(0, 12) : '?';
    const pTree = d.passTreeSha ? d.passTreeSha.slice(0, 12) : '?';
    const mTree = d.mergeTreeSha ? d.mergeTreeSha.slice(0, 12) : '?';
    const sameReview = d.m04 && d.m04.status === 'pass';
    const m05Status = (d.m05 && d.m05.status) || 'pending';
    const m05GateStatus = (d.m05 && d.m05.gateStatus) || d.gateStatus || null;
    const m05Label = m05Status === 'pass'
      ? '同树'
      : m05Status === 'fail'
        ? '异树'
        : (m05GateStatus && !['pass', 'pending', 'missing'].includes(m05GateStatus) ? ('待核（' + m05GateStatus + '）') : '待核');
    const m05Tone = m05Status === 'pass' ? 'good' : m05Status === 'fail' ? 'bad' : 'dim';
    return '<tr><td>' + btn('<b>' + esc(d.key) + '</b>', 'deliveryDetail', d.key) + '</td>' +
      '<td>' + esc((d.m01 && d.m01.status) || '—') + '</td>' +
      '<td>' + (d.m02 && d.m02.status === 'scored' ? (d.m02.closed + '/' + d.m02.total) : esc((d.m02 && d.m02.status) || '—')) + '</td>' +
      '<td>' + esc((d.m03 && d.m03.status) || '—') + '</td>' +
      '<td><code class="id">' + esc(rTree) + '</code> ' + chip(sameReview ? '同树' : (d.m04 && d.m04.status === 'fail' ? '异树' : '待核'), sameReview ? 'good' : (d.m04 && d.m04.status === 'fail' ? 'bad' : 'dim')) + '</td>' +
      '<td><code class="id">' + esc(pTree) + '</code> ' + chip(m05Label, m05Tone) + '</td>' +
      '<td><code class="id">' + esc(mTree) + '</code></td></tr>';
  }).join('');

  const costRows = v.deliveries.map(function(d) {
    const exc = d.inCommonSample ? '纳入共同样本' : ('排除：' + (d.exclusionReasons || []).join(', '));
    const m09Status = (d.m09 && d.m09.status) || '—';
    const m09Note = d.m09 && d.m09.exception && d.m09.exception !== m09Status ? (' (' + d.m09.exception + ')') : '';
    return '<tr><td>' + btn('<b>' + esc(d.key) + '</b>', 'deliveryDetail', d.key) + '</td>' +
      '<td>' + (d.m06 && d.m06.status === 'scored' ? (fmtCompact(d.m06.initialTokens) + '/' + fmtCompact(d.m06.totalTokens)) : '待核') + '</td>' +
      '<td>' + (d.m07 && d.m07.status === 'scored' ? (fmtDurFloor(d.m07.initialMs) + '/' + fmtDurFloor(d.m07.totalMs)) : '待核') + '</td>' +
      '<td>' + esc((d.m08 && d.m08.status) || '—') + '</td>' +
      '<td>' + esc(m09Status + m09Note) + '</td>' +
      '<td>' + (d.m10 && d.m10.status === 'scored' ? ((d.m10.countedRounds || []).length + ' 轮') : '待核') + '</td>' +
      '<td class="wraptext">' + esc(exc) + '</td></tr>';
  }).join('');

  const blinds = (v.confidence && v.confidence.blindSpots) || [];
  const metaHtml = '<div class="pad bullets" style="padding-top:4px">' +
    '<div class="hint"><b>规则版本：</b><code>v' + esc(V2.FORMULA_VERSION) + '</code> · <b>告警策略：</b>' + esc((v.alertPolicy && v.alertPolicy.note) || '旧版 75/60/-8 阈值已挂起待验证，禁止静默套用至 v2 分数。') + '</div>' +
    '<div class="mini">' +
      '<span><small>请求粒度</small><b>' + esc((v.coverage && v.coverage.requestGranularity) || (v.windowResources && v.windowResources.granularity) || '—') + '</b></span>' +
      '<span><small>Orca 数据源</small><b>' + esc((v.coverage && v.coverage.orcaSourceStatus) || '—') + '</b></span>' +
      '<span><small>GitHub 增强</small><b>' + esc(v.coverage && v.coverage.ghAvailable ? (v.coverage.ghTruncated ? '可用（触帽）' : '可用') : '未用/不可用') + '</b></span>' +
      '<span><small>证据置信度</small><b>' + esc((v.confidence && v.confidence.level) || '—') + ' (' + esc(v.confidence && v.confidence.score != null ? v.confidence.score : '—') + ')</b></span>' +
    '</div>' +
    (blinds.length ? '<div><small>数据盲区（Blind Spots）：</small><div class="badge-row" style="margin-top:6px">' + blinds.map(function(b) { return '<span class="chip mid" title="' + esc(b) + '">' + esc(fmtBlindSpot(b)) + '</span>'; }).join('') + '</div></div>' : '<p class="tip">无登记数据盲区。</p>') +
  '</div>';

  const partialBanner = hasPartial
    ? '<div class="hint"><b>共同样本为 0（待补证）：</b>以下展示 <code>partialMetrics</code> 中所有可核分项（不合成总分，贡献列留空）。</div>'
    : '';
  return panel('规则版本、告警策略与盲区', metaHtml) +
    panel('五维十项明细（M01–M10）', partialBanner + scrollTable('<table><thead><tr><th>指标</th><th>维度</th><th>原权重</th><th>实际权重</th><th>分子 / 分母</th><th>得分</th><th>贡献</th><th>状态</th></tr></thead><tbody>' + metricRows + '</tbody></table>')) +
    panel('质量与交付矩阵（三树核对）', qdRows ? scrollTable('<table><thead><tr><th>交付</th><th>M01</th><th>M02</th><th>M03</th><th>独审候选树</th><th>门禁 PASS 树</th><th>合入树</th></tr></thead><tbody>' + qdRows + '</tbody></table>') : emptyBox('无合入交付记录。')) +
    panel('成本、编排与介入矩阵（全量逐笔核对）', costRows ? scrollTable('<table><thead><tr><th>交付</th><th>M06 首版/直接</th><th>M07 首版/直接</th><th>M08</th><th>M09</th><th>M10</th><th>样本状态/原因</th></tr></thead><tbody>' + costRows + '</tbody></table>') : emptyBox('无合入交付记录。'));
}

function openModal(title, bodyHtml, footHtml) {
  const dlg = $('modal');
  if (!dlg.open) {
    lastTriggerEl = document.activeElement;
  }
  dlg.innerHTML =
    '<div class="boxhead"><h2 id="modalTitle">' + esc(title) + '</h2><button type="button" class="close" data-action="closeModal" aria-label="关闭">×</button></div>' +
    '<div class="body">' + bodyHtml + '</div>' +
    (footHtml ? '<div class="bottom">' + footHtml + '</div>' : '');
  if (!modalOpenerBound) {
    modalOpenerBound = true;
    dlg.addEventListener('close', function() {
      const target = lastTriggerEl;
      lastTriggerEl = null;
      if (target && typeof target.focus === 'function' && (!document.contains || document.contains(target))) {
        try { target.focus(); } catch (_) {}
      }
    });
  }
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
}

function closeModal() {
  const dlg = $('modal');
  if (!dlg) return;
  if (typeof dlg.close === 'function' && dlg.open) dlg.close();
  else {
    dlg.removeAttribute('open');
    const target = lastTriggerEl;
    lastTriggerEl = null;
    if (target && typeof target.focus === 'function') {
      try { target.focus(); } catch (_) {}
    }
  }
}

function formatDeliveryMetricResult(d, mid) {
  const key = mid.toLowerCase();
  const m = d && d[key];
  if (!m) return '—';
  if (mid === 'M02') return m.status === 'scored' ? (m.closed + '/' + m.total) : (m.status || 'pending');
  if (mid === 'M06') return m.status === 'scored' ? (fmtCompact(m.initialTokens) + '/' + fmtCompact(m.totalTokens)) : (m.status || 'pending');
  if (mid === 'M07') return m.status === 'scored' ? (fmtDurFloor(m.initialMs) + '/' + fmtDurFloor(m.totalMs)) : (m.status || 'pending');
  if (mid === 'M09') return (m.status || 'pending') + (m.exception && m.exception !== m.status ? (' (' + m.exception + ')') : '');
  if (mid === 'M10') return m.status === 'scored' ? (((m.countedRounds || []).length) + ' 轮') : (m.status || 'pending');
  return m.status || 'pending';
}

function showDimDetail(dimId) {
  const v = currentView;
  const dim = V2.V2_DIMENSIONS.find(function(d) { return d.id === dimId; });
  if (!dim) return;
  const hasPartial = v.status === 'needs_evidence' && v.partialMetrics;
  const rows = dim.metricIds.map(function(mid) {
    const def = V2.V2_METRICS.find(function(x) { return x.id === mid; });
    const rawM = (v.metrics && v.metrics[mid]) || {};
    const pm = hasPartial ? v.partialMetrics[mid] : null;
    const usePartial = hasPartial && pm && pm.status !== 'pending';
    const m = usePartial ? pm : rawM;
    const frac = m.status === 'not_applicable' ? '不适用' : m.isRange ? (m.numerator + '–' + m.numeratorHigh + '/' + m.denominator) : ((m.numerator != null ? m.numerator : 0) + '/' + (m.denominator != null ? m.denominator : 0));
    const score = m.status === 'not_applicable' ? 'N/A' : m.status === 'pending' ? '待核' : m.isRange ? (m.scoreLow + '–' + m.scoreHigh) : (m.score != null ? m.score.toFixed(1) : '待核');
    const contrib = usePartial ? '—（未合总分）' : (m.isRange ? (m.contributionLow + '–' + m.contributionHigh) : (m.contribution != null ? m.contribution.toFixed(1) : '—'));
    const perDelivHtml = (v.deliveries || []).length
      ? '<div class="stack" style="margin-top:6px">' + v.deliveries.map(function(d) {
          return btn('<span class="grow"><b class="id">' + esc(d.key) + '</b></span><span>' + esc(formatDeliveryMetricResult(d, mid)) + '</span>', 'deliveryDetail', d.key, 'item');
        }).join('') + '</div>'
      : '<p class="small" style="margin-top:4px">无交付记录。</p>';
    return '<div class="moment"><div class="between"><b>' + def.id + ' ' + esc(def.label) + (usePartial ? ' ' + chip('可核·未合总分', 'dim') : '') + '</b><small>权 ' + (m.effectiveWeight != null ? m.effectiveWeight : def.weight) + '</small></div>' +
      '<p>分子/分母：<b>' + esc(frac) + '</b> · 得分：<b>' + esc(score) + '</b> · 贡献：<b>' + esc(contrib) + '</b> · 状态：<b>' + esc(m.status || 'pending') + '</b></p>' +
      perDelivHtml + '</div>';
  }).join('');
  openModal(dim.label + '（权重 ' + dim.weight + '）', rows, btn('查看完整评分依据 →', 'jumpRubric', '', 'btn primary'));
}

function showEventDetail(eventId) {
  const v = currentView;
  const ev = v.agentKitEvents.find(function(e) { return e.eventId === eventId; }) || v.majorEvents.find(function(m) { return m.eventId === eventId; });
  if (!ev) { openModal('事件详情', emptyBox('未找到事件记录：' + eventId)); return; }
  const html = '<div class="stack">' +
    '<div class="mini">' +
      '<span><small>事件 ID</small><b class="id">' + esc(ev.eventId) + '</b></span>' +
      '<span><small>类型</small><b>' + esc(ev.kind) + '</b></span>' +
      '<span><small>判定</small><b>' + esc(ev.verdict || '待核') + '</b></span>' +
      '<span><small>6 类归属</small><b>' + esc(ev.bucket || '待核') + '</b></span>' +
    '</div>' +
    '<div><small>触发条件 / 动作 / 后果</small><p>' + esc(ev.detail || ev.outcome || '—') + '</p></div>' +
    (ev.cause ? '<div><small>直接诱因 / 根因</small><p>' + esc(ev.cause) + '</p></div>' : '') +
    '<div><small>关联对象</small><p class="id">' + esc([ev.deliveryKey, ev.runId, ev.sessionId, ev.worktree].filter(Boolean).join(' · ') || '—') + '</p></div>' +
    (ev.skillHash || ev.sessionLoadedHash ? '<div><small>版本记录</small><p><code class="id">' + esc(ev.sessionLoadedHash || ev.skillHash) + '</code> ' + (ev.skillVersionSource ? chip(ev.skillVersionSource, ev.skillVersionSource === 'runtime_loaded' ? 'good' : 'dim') : '') + '</p></div>' : '') +
    '<div><small>证据引用</small><div style="margin-top:6px">' + renderEvidenceRefs(ev.refs) + '</div></div>' +
  '</div>';
  openModal('事件详情 · ' + ev.kind, html);
}

function renderBlockerRows(items, emptyText, defaultTone) {
  if (!Array.isArray(items) || !items.length) return '<p class="small">' + esc(emptyText) + '</p>';
  return items.map(function(b) {
    const st = String((b && b.status) || 'pending').toLowerCase();
    const tone = st === 'closed' ? 'good' : (st === 'open' || st === 'reopened' || st === 'new_regression' ? 'bad' : (defaultTone || 'mid'));
    const idTxt = [b && b.id, b && b.counterexampleId].filter(Boolean).join(' · ') || '—';
    return '<div class="moment">' +
      '<div class="between"><b class="id">' + esc(idTxt) + '</b>' + chip(st, tone) + '</div>' +
      '<p><b>入口：</b>' + esc((b && b.entry) || '—') + '</p>' +
      '<p><b>失败条件：</b>' + esc((b && b.condition) || '—') + '</p>' +
      '<p><b>核销回执：</b>' + esc((b && b.verificationReceipt) || '—') + (b && b.resolution ? (' · <b>处置：</b>' + esc(b.resolution)) : '') + '</p>' +
    '</div>';
  }).join('');
}

function showDeliveryDetail(deliveryKey) {
  const v = currentView;
  const d = v.deliveries.find(function(x) { return x.key === deliveryKey; });
  const raw = v.rawDeliveries.find(function(x) { return x.key === deliveryKey; }) || {};
  if (!d) return;

  const origBlockers = Array.isArray(d.originalBlockers) ? d.originalBlockers : [];
  const newRegs = Array.isArray(d.newRegressions) ? d.newRegressions : [];
  const rounds = Array.isArray(d.reviewRounds) ? d.reviewRounds : [];
  const delta = d.postReviewDelta || null;
  const reworkChains = Array.isArray(d.reworkChains) ? d.reworkChains : [];
  const excReasons = Array.isArray(d.exclusionReasons) ? d.exclusionReasons : [];

  const roundsHtml = rounds.length
    ? rounds.map(function(rr) {
        return '<div class="moment"><div class="between"><b>R' + esc(rr.round != null ? rr.round : '?') + ' · ' + esc(rr.verdict || '—') + '</b><code class="id">' + esc(rr.candidateTreeSha ? rr.candidateTreeSha.slice(0, 12) : '—') + '</code></div>' +
          '<p><b>候选提交：</b><code class="id">' + esc(rr.candidateSha ? rr.candidateSha.slice(0, 12) : '—') + '</code> · <b>回执：</b>' + esc(rr.receipt || '—') + '</p>' +
          ((rr.closedBlockerIds && rr.closedBlockerIds.length) ? '<p><b>核销原反例：</b>' + esc(rr.closedBlockerIds.join(', ')) + '</p>' : '') +
          ((rr.newRegressionIds && rr.newRegressionIds.length) ? '<p><b>发现新增回归：</b>' + esc(rr.newRegressionIds.join(', ')) + '</p>' : '') +
        '</div>';
      }).join('')
    : '<p class="small">无独立审查轮次明细。</p>';

  const deltaHtml = delta
    ? '<div class="moment"><div class="between"><b>末审后增量 · ' + esc(delta.kind || 'unknown') + '</b><small>' + esc((delta.filesChanged != null ? delta.filesChanged : '?') + ' 文件 +' + (delta.insertions != null ? delta.insertions : '?') + '/-' + (delta.deletions != null ? delta.deletions : '?')) + '</small></div>' +
      '<p><b>核销者：</b>' + esc(delta.verifier || '—') + ' · <b>回执：</b>' + esc(delta.receipt || '—') + ' · <b>例外：</b>' + esc(delta.exception || '—') + '</p>' +
      (delta.summary ? '<p>' + esc(delta.summary) + '</p>' : '') +
    '</div>'
    : '<p class="small">无末审后增量记录。</p>';

  const reworkHtml = reworkChains.length
    ? reworkChains.map(function(rc) {
        return '<div class="moment"><div class="between"><b>' + esc(rc.kind || 'unknown') + (rc.role ? (' · ' + esc(rc.role)) : '') + '</b>' + chip(rc.status || '—', rc.status === 'closed' || rc.status === 'completed' || rc.status === 'pass' ? 'good' : 'dim') + '</div>' +
          '<p><b>会话：</b><code class="id">' + esc(rc.sessionId || '—') + '</code>' + (rc.dispatchId ? (' · <b>派工：</b><code class="id">' + esc(rc.dispatchId) + '</code>') : '') + (rc.successor ? (' · <b>后继：</b><code class="id">' + esc(rc.successor) + '</code>') : '') + '</p>' +
          (rc.receipt ? '<p><b>回执：</b>' + esc(rc.receipt) + '</p>' : '') +
        '</div>';
      }).join('')
    : '<p class="small">无返修与接续链记录。</p>';

  const html = '<div class="stack">' +
    '<div class="hint">' + esc(raw.title || d.key) + ' · 合入 ' + esc(d.mergedAt ? fmtDateTime(d.mergedAt) : '未知') + '</div>' +
    '<div class="mini">' +
      '<span><small>合入提交</small><b class="id">' + esc(d.mergeCommitSha ? d.mergeCommitSha.slice(0, 12) : '?') + '</b></span>' +
      '<span><small>合入树</small><b class="id">' + esc(d.mergeTreeSha ? d.mergeTreeSha.slice(0, 12) : '?') + '</b></span>' +
      '<span><small>独审候选树</small><b class="id">' + esc(d.reviewTreeSha ? d.reviewTreeSha.slice(0, 12) : '?') + '</b></span>' +
      '<span><small>门禁 PASS 树</small><b class="id">' + esc(d.passTreeSha ? d.passTreeSha.slice(0, 12) : '?') + '</b></span>' +
    '</div>' +
    '<div><small>样本判定与排除原因</small><p>' + (d.inCommonSample ? chip('纳入共同样本', 'good') : (chip('已排除', 'mid') + ' ' + esc(excReasons.join(', ')))) + '</p></div>' +
    '<section data-section="originalBlockers"><h3>原反例明细（M02 · ' + origBlockers.length + ' 条）</h3>' + renderBlockerRows(origBlockers, '无原反例记录。', 'mid') + '</section>' +
    '<section data-section="newRegressions"><h3>新增回归（独立分区 · ' + newRegs.length + ' 条）</h3>' + renderBlockerRows(newRegs, '无新增回归记录。', 'bad') + '</section>' +
    '<section data-section="reviewRounds"><h3>审查轮次与候选树（' + rounds.length + ' 轮）</h3>' + roundsHtml + '</section>' +
    '<section data-section="postReviewDelta"><h3>末审后增量与例外</h3>' + deltaHtml + '</section>' +
    '<section data-section="reworkChains"><h3>返修与接续链（' + reworkChains.length + ' 条）</h3>' + reworkHtml + '</section>' +
    '<div><small>关联 Run / 会话</small><p class="id">' + esc([].concat(d.runIds || [], d.sessionIds || []).join(', ') || '—') + '</p></div>' +
    '<div><small>证据引用</small><div style="margin-top:6px">' + renderEvidenceRefs(d.evidenceRefs) + '</div></div>' +
  '</div>';
  const foot = (d.eventIds && d.eventIds.length ? btn('查看关联事件 (' + d.eventIds.length + ')', 'jumpAgentKit', '') : '') +
    (HAS_FACTS ? btn('只看此 PR', 'focusScope', 'pr|' + d.key, 'btn primary') : '');
  openModal('交付核对 · ' + d.key, html, foot);
}

function showTimelineDetail(deliveryKey, highlightSegIdx) {
  const tl = activeTimeline(currentView);
  const row = tl.rows.find(function(r) { return r.deliveryKey === deliveryKey; });
  if (!row) return;
  const raw = currentView.rawDeliveries.find(function(x) { return x.key === deliveryKey; }) || {};
  const parts = (row.segments || []).map(function(seg, idx) {
    const meta = PHASE_META[seg.phase] || PHASE_META.other;
    const refs = (seg.overlaps || []).map(function(o) { return o.ref; }).filter(Boolean);
    const reason = (seg.overlaps || []).map(function(o) { return o.label || o.reason; }).filter(Boolean).join('；') || (seg.unlocated ? '无阶段证据，标待定位' : '—');
    return '<div class="moment' + (highlightSegIdx === idx ? ' chosen' : '') + '">' +
      '<div class="between"><b>' + dot(seg.phase) + esc(meta.label) + ' · ' + esc(fmtDur(seg.durationMs)) + '</b><small>' + esc(fmtShortTime(seg.startMs) + ' — ' + fmtShortTime(seg.endMs)) + '</small></div>' +
      '<p>' + esc(reason) + '</p>' + renderEvidenceRefs(refs) +
    '</div>';
  }).join('');
  openModal(deliveryKey + ' · 全阶段明细', '<div class="hint">' + esc(fmtShortTime(row.startMs) + ' — ' + fmtShortTime(row.endMs)) + ' · 历时 ' + esc(fmtDur(row.rowDurationMs)) + (row.crossWindow ? ' · 跨窗' : '') + ' · ' + esc(raw.title || '') + '</div>' + parts, btn('交付与三树证据 →', 'deliveryDetail', deliveryKey));
  const chosen = $('modal').querySelector('.chosen');
  if (chosen && typeof chosen.scrollIntoView === 'function') chosen.scrollIntoView({ block: 'center' });
}

function showStageDetail(phase) {
  const tl = activeTimeline(currentView);
  const st = tl.stageTotals.phases.find(function(p) { return p.phase === phase; });
  if (!st) return;
  const meta = PHASE_META[phase] || PHASE_META.other;
  const html = '<div class="hint">累计 ' + esc(fmtDur(st.totalMs)) + ' · 占全部 PR 历时 ' + esc(fmtPct(st.totalMs, tl.stageTotals.totalDurationMs)) + ' · 去重覆盖 ' + esc(fmtDur(st.unionMs)) + ' · ' + st.deliveryCount + ' 笔交付</div>' +
    st.items.map(function(it) {
      const lbl = (it.overlaps || []).map(function(o) { return o.label || o.reason; }).filter(Boolean).join('；') || meta.label;
      return btn('<span class="grow"><b>' + dot(phase) + esc(it.deliveryKey) + ' · ' + esc(lbl) + '</b><small>' + esc(fmtShortTime(it.startMs) + ' — ' + fmtShortTime(it.endMs)) + '</small></span><b>' + esc(fmtDur(it.durationMs)) + '</b>', 'timelineDetail', it.deliveryKey, 'item');
    }).join('');
  openModal(meta.label + ' · ' + st.items.length + ' 段', html);
}

function showPeakDetail(segObj) {
  if (!segObj) return;
  const html = '<div class="hint">' + esc(fmtShortTime(segObj.startMs) + ' — ' + fmtShortTime(segObj.endMs)) + ' · 重叠 ' + esc(fmtDur(segObj.durationMs)) + ' · ' + segObj.count + ' 笔同时待回复。</div>' +
    (segObj.items || []).map(function(it) {
      return '<div class="moment"><div class="between"><b>' + dot('wait') + esc(it.deliveryKey) + '</b><small>' + esc(fmtShortTime(it.startMs) + ' — ' + fmtShortTime(it.endMs)) + '</small></div><p>' + esc(it.label || it.reason || '待回复') + '</p>' + renderEvidenceRefs(it.ref ? [it.ref] : []) + '</div>';
    }).join('');
  openModal(segObj.count + ' 笔交付同时待回复', html);
}

function showWorkDetail(idx) {
  const it = currentWorkItems[idx];
  if (!it) return;
  if (it.kind === 'pr') { showDeliveryDetail(it.id); return; }
  const evs = currentView.agentKitEvents.filter(function(e) {
    return (it.kind === 'flow' && e.runId === it.id) ||
      (it.kind === 'session' && e.sessionId === it.id) ||
      (it.kind === 'pr' && e.deliveryKey === it.id) ||
      (it.kind === 'worktree' && itemMatchesWorktreeClient(e, [{ id: it.id, repo: it.repo === '—' ? null : it.repo, worktreePath: it.worktreePath }], null, 'worktree'));
  });
  const deliveryObj = it.kind === 'pr'
    ? currentView.deliveries.find(function(d) { return d.key === it.id; })
    : null;
  const refs = []
    .concat(deliveryObj && Array.isArray(deliveryObj.evidenceRefs) ? deliveryObj.evidenceRefs : [])
    .concat(evs.reduce(function(acc, e) { return acc.concat(Array.isArray(e.refs) ? e.refs : []); }, []));
  const html = '<div class="stack">' +
    '<div class="hint">' + esc(it.name) + ' · <code class="id">' + esc(it.id) + '</code></div>' +
    '<div class="mini">' +
      '<span><small>仓库</small><b>' + esc(it.repo) + '</b></span>' +
      '<span><small>会话 / 请求</small><b>' + it.sessionCount + ' / ' + it.requestCount + '</b></span>' +
      '<span><small>新增 token</small><b>' + (it.addedTokens != null ? fmtCompact(it.addedTokens) : '—') + '</b></span>' +
      '<span><small>估价 USD</small><b>' + esc(it.estimatedCostUsd != null ? fmtUsd(it.estimatedCostUsd) : '—') + '</b></span>' +
    '</div>' +
    '<div><small>关联 Issue / PR</small><p>' + esc([].concat((it.issues || []).map(function(n) { return 'Issue #' + n; }), it.prs || []).join(' · ') || '—') + '</p></div>' +
    '<div><small>关联 agent-kit 记录（' + evs.length + ' 条）</small>' + (evs.length ? evs.map(function(e) { return '<p><code>' + esc(e.eventId) + '</code> · ' + esc(e.kind) + ' · ' + esc(e.detail || '—') + '</p>'; }).join('') : '<p class="small">无直接关联事件</p>') + '</div>' +
    '<div><small>凭证与引用</small><div style="margin-top:6px">' + renderEvidenceRefs(refs) + '</div></div>' +
  '</div>';
  const focusFoot = HAS_FACTS ? btn('只看此范围', 'focusScope', it.kind + '|' + it.id, 'btn primary') : '';
  openModal(it.shortLabel + ' · 工作详情', html, focusFoot);
}

function showHourDetail(hrMs) {
  const reqs = (currentView.windowRequests || []).filter(function(r) {
    return Math.floor(r.timestampMs / 3600000) * 3600000 === hrMs;
  });
  const bySid = new Map();
  reqs.forEach(function(r) {
    const sid = r.sessionId || 'unknown';
    let b = bySid.get(sid);
    if (!b) { b = { sid: sid, reqs: 0, added: 0 }; bySid.set(sid, b); }
    b.reqs++; b.added += requestAddedTokens(r);
  });
  const rows = Array.from(bySid.values()).sort(function(a, b) { return b.added - a.added; }).map(function(b) {
    return '<div class="moment"><div class="between"><b class="id">' + esc(b.sid) + '</b><small>' + b.reqs + ' 请求 · ' + fmtCompact(b.added) + ' tokens</small></div></div>';
  }).join('');
  openModal(fmtShortTime(hrMs) + ' 并行活跃会话（' + bySid.size + '）', rows || emptyBox('该小时无活跃请求。'));
}

function openScopeModal() {
  if (!HAS_FACTS) return;
  if (!state.draft) {
    state.draft = {
      project: state.scope.project,
      mode: state.scope.mode === 'pr' ? 'flow' : state.scope.mode,
      ids: state.scope.ids ? state.scope.ids.slice() : null,
      selectAll: state.scope.ids === null
    };
  }
  const base = getProjectBase(state.draft.project);
  state.draftOptions = buildOptions(base, state.draft.mode);
  if (state.draft.ids === null) {
    state.draft.ids = state.draftOptions.map(function(o) { return o.id; });
    state.draft.selectAll = true;
  } else {
    const valid = new Set(state.draftOptions.map(function(o) { return o.id; }));
    state.draft.ids = state.draft.ids.filter(function(id) { return valid.has(id); });
    state.draft.selectAll = false;
  }
  const projects = getAvailableProjects();
  const body =
    '<div class="fields">' +
      '<label><small>项目</small><select id="draftProject"><option value="all"' + (state.draft.project === 'all' ? ' selected' : '') + '>全部项目</option>' + projects.map(function(p) {
        return '<option value="' + esc(p) + '"' + (state.draft.project === p ? ' selected' : '') + '>' + esc(p) + '</option>';
      }).join('') + '</select></label>' +
      '<label><small>粒度</small>' + segControl({ flow: 'Flow', worktree: 'Worktree', session: 'Session' }, state.draft.mode, 'draftMode') + '</label>' +
    '</div>' +
    '<div class="between filters"><input id="draftLookup" type="search" value="' + esc(state.draftLookup) + '" placeholder="搜索名称、仓库、完整 ID、Issue、PR" aria-label="搜索复盘范围" style="flex:1;min-width:180px">' +
      '<div class="line">' + btn('全部工作', 'draftAll', '', 'btn') + btn('只选匹配项', 'draftMatch', '', 'btn') + btn('清空', 'draftClear', '', 'btn') + '</div>' +
    '</div>' +
    '<p class="tip" style="margin-top:8px">切换项目或粒度会清除失效选择并回到对应全集。零选时禁用生成按钮。' + (state.draft.mode === 'session' ? 'Session 模式不继承整笔 PR 评分。' : '') + '</p>' +
    '<div class="between" style="margin-top:8px"><small id="draftCount"></small></div>' +
    '<div class="choices" id="draftChoices"></div>';
  const foot = '<div id="draftPreview" style="min-width:0"></div><div class="filters">' + btn('取消', 'closeModal', '', 'btn') + btn('应用 / 生成复盘', 'draftApply', '', 'btn primary', ' id="draftApplyBtn"') + '</div>';
  openModal('选择复盘范围', body, foot);
  drawDraftChoices();
}

function draftMatches(opt) {
  const q = (state.draftLookup || '').trim().toLowerCase();
  if (!q) return true;
  return opt.search.includes(q);
}

function drawDraftChoices() {
  const box = $('draftChoices');
  if (!box || !state.draft) return;
  const matched = state.draftOptions.filter(draftMatches);
  box.innerHTML = matched.length
    ? matched.map(function(o) {
        const checked = state.draft.ids.includes(o.id);
        return '<label class="choice"><input type="checkbox" value="' + esc(o.id) + '"' + (checked ? ' checked' : '') + '>' +
          '<span class="grow"><b>' + esc(o.shortLabel) + ' · ' + esc(o.name) + '</b><small class="id">' + esc(o.sub) + '</small>' + (o.linkedPrs.length ? '<small>PR：' + esc(o.linkedPrs.join('、')) + '</small>' : '') + '</span>' +
          '<span class="amount"><b>' + esc(fmtUsd(o.estimatedCostUsd)) + '</b><small>' + o.sessionCount + ' 会话 · ' + o.requestCount + ' 请求</small></span></label>';
      }).join('')
    : emptyBox('没有匹配项，请调整搜索条件。');
  updateDraftPreview();
}

function updateDraftPreview() {
  if (!state.draft) return;
  const useFullSet = Boolean(state.draft.selectAll && state.draft.ids.length === state.draftOptions.length);
  const previewScope = { project: state.draft.project, mode: state.draft.mode, ids: useFullSet ? null : state.draft.ids };
  const pv = computeViewFromFacts(previewScope, state.gapMs);
  const tok = pv.windowResources.tokens;
  const ph = pv.windowResources.proxyHours;
  const cnt = $('draftCount');
  if (cnt) cnt.textContent = '已选 ' + state.draft.ids.length + ' / ' + state.draftOptions.length;
  const pEl = $('draftPreview');
  if (pEl) {
    pEl.innerHTML = '<b>' + tok.requestCount + ' 请求 · ' + activeSessionCount(pv) + ' 会话 · ' + (pv.isSessionScope ? pv.linkedDeliveries.length : pv.totalMerged) + ' 交付</b>' +
      '<small style="display:block">' + fmtCompact(tok.addedTokens) + ' 新增 token · ' + (ph ? fmtDurFloor(ph.totalMs) : '—') + ' 估算工时 · ' + esc(fmtUsd(tok.estimatedCostUsd)) + '</small>';
  }
  const applyBtn = $('draftApplyBtn');
  if (applyBtn) applyBtn.disabled = state.draft.ids.length === 0;
}

function render() {
  currentView = HAS_FACTS ? computeViewFromFacts(state.scope, state.gapMs) : buildFallbackView();
  renderHeader(currentView);
  renderTabs();
  const c = $('content');
  if (state.tab === 1) c.innerHTML = renderWork(currentView);
  else if (state.tab === 2) c.innerHTML = renderCost(currentView);
  else if (state.tab === 3) c.innerHTML = renderAgentKit(currentView);
  else if (state.tab === 4) c.innerHTML = renderRubric(currentView);
  else c.innerHTML = renderOverview(currentView);
}

document.addEventListener('input', function(e) {
  if (e.target.id === 'workQuery') {
    state.workQuery = e.target.value;
    const cursor = e.target.selectionStart;
    render();
    const el = $('workQuery');
    if (el) { el.focus(); try { el.setSelectionRange(cursor, cursor); } catch (_) {} }
  } else if (e.target.id === 'draftLookup') {
    state.draftLookup = e.target.value;
    drawDraftChoices();
  }
});

document.addEventListener('change', function(e) {
  const t = e.target;
  if (t.id === 'projectSelect') {
    state.scope = { project: t.value, mode: 'flow', ids: null };
    state.highlightPhase = '';
    render();
  } else if (t.id === 'draftProject' && state.draft) {
    state.draft.project = t.value;
    state.draft.ids = null;
    state.draftLookup = '';
    openScopeModal();
  } else if (t.type === 'checkbox' && state.draft) {
    const val = t.value;
    state.draft.selectAll = false;
    state.draft.ids = t.checked
      ? (state.draft.ids.includes(val) ? state.draft.ids : state.draft.ids.concat([val]))
      : state.draft.ids.filter(function(x) { return x !== val; });
    updateDraftPreview();
  }
});

document.addEventListener('keydown', function(e) {
  const tabEl = e.target && e.target.closest ? e.target.closest('[role="tab"]') : null;
  if (tabEl) {
    const cur = state.tab;
    let next = null;
    if (e.key === 'ArrowRight') next = (cur + 1) % TAB_DEFS.length;
    else if (e.key === 'ArrowLeft') next = (cur - 1 + TAB_DEFS.length) % TAB_DEFS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TAB_DEFS.length - 1;
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); render(); return; }
    if (next !== null) {
      e.preventDefault();
      state.tab = next;
      state.highlightPhase = '';
      render();
      const targetTab = $('tab-' + TAB_DEFS[next].id);
      if (targetTab && typeof targetTab.focus === 'function') targetTab.focus();
    }
  } else if (e.key === 'Escape') {
    const dlg = $('modal');
    if (dlg && dlg.open) {
      e.preventDefault();
      state.draft = null;
      closeModal();
    }
  }
});

document.addEventListener('click', function(e) {
  const dlg = $('modal');
  if (e.target === dlg) { state.draft = null; closeModal(); return; }
  const b = e.target && e.target.closest ? e.target.closest('button[data-action]') : null;
  if (!b || b.disabled) return;
  const a = b.dataset.action;
  const v = b.dataset.value;
  switch (a) {
    case 'tab': state.tab = Number(v) || 0; state.highlightPhase = ''; render(); break;
    case 'gotoBottleneck': state.tab = 2; state.costMode = 'time'; state.highlightPhase = ''; render(); break;
    case 'jumpRubric': closeModal(); state.tab = 4; render(); break;
    case 'jumpAgentKit': closeModal(); state.tab = 3; render(); break;
    case 'costMode': state.costMode = v; state.highlightPhase = ''; render(); break;
    case 'clockMode': state.clockMode = v; render(); break;
    case 'layout': state.layout = v; render(); break;
    case 'togglePhase': state.highlightPhase = state.highlightPhase === v ? '' : v; render(); break;
    case 'workMode': state.workMode = v; render(); break;
    case 'eventFilter': state.eventFilter = v; render(); break;
    case 'gapMs': state.gapMs = Number(v) || V2.DEFAULT_PROXY_GAP_MS; render(); break;
    case 'pickProject': state.scope = { project: v, mode: 'flow', ids: null }; state.highlightPhase = ''; render(); break;
    case 'resetScope': state.scope = { project: 'all', mode: 'flow', ids: null }; state.highlightPhase = ''; render(); break;
    case 'dimDetail': showDimDetail(v); break;
    case 'eventDetail': showEventDetail(v); break;
    case 'deliveryDetail': showDeliveryDetail(v); break;
    case 'timelineDetail': showTimelineDetail(v, -1); break;
    case 'segDetail': {
      const cut = v.lastIndexOf('|');
      showTimelineDetail(cut >= 0 ? v.slice(0, cut) : v, cut >= 0 ? Number(v.slice(cut + 1)) : -1);
      break;
    }
    case 'stageDetail': showStageDetail(v); break;
    case 'peakDetail': { const tl = activeTimeline(currentView); showPeakDetail((tl.wait.peaks || [])[Number(v)]); break; }
    case 'concDetail': { const tl = activeTimeline(currentView); showPeakDetail((tl.wait.trajectory || [])[Number(v)]); break; }
    case 'timingModal':
      openModal('交付历时与代理工时口径', '<div class="stack"><p>1. <b>交付历时</b>：自首版第一条关联请求至 Git 合入。默认“当前窗口”截到窗口边界，“追溯全程”补回窗前部分。</p><p>2. <b>9 阶段归属优先级</b>：待回复 &gt; 排程停派 &gt; 换树复验 &gt; 中断接续 &gt; 返修 &gt; 审查 &gt; 首版 &gt; 联验与交付 &gt; 待定位。同一 PR 的每一片只取最高优先级，阶段之和严格等于行历时。</p><p>3. <b>并发待回复</b>：按半开区间 [start, end) 扫描，同一时刻先减后加，展示所有峰值。等待覆盖仅表示存在待决事项，不等同 Owner 阅读用时。</p><p>4. <b>代理工时（估算）</b>：同会话去重排序后先判完整间隔 0 &lt; Δ ≤ ' + (state.gapMs / 1000) + 's 再按窗口边界剪裁；提供 60/120/300s 敏感性复算表。</p></div>');
      break;
    case 'workDetail': showWorkDetail(Number(v)); break;
    case 'hourDetail': showHourDetail(Number(v)); break;
    case 'focusScope': {
      const idx = v.indexOf('|');
      const fm = v.slice(0, idx);
      const fid = v.slice(idx + 1);
      closeModal();
      state.scope = { project: state.scope.project, mode: fm, ids: [fid] };
      state.tab = 0;
      render();
      break;
    }
    case 'openScope': state.draft = null; state.draftLookup = ''; openScopeModal(); break;
    case 'draftMode': if (state.draft) { state.draft.mode = v; state.draft.ids = null; state.draftLookup = ''; openScopeModal(); } break;
    case 'draftAll': if (state.draft) { state.draft.selectAll = true; state.draft.ids = state.draftOptions.map(function(o) { return o.id; }); drawDraftChoices(); } break;
    case 'draftMatch': if (state.draft) { state.draft.selectAll = false; state.draft.ids = state.draftOptions.filter(draftMatches).map(function(o) { return o.id; }); drawDraftChoices(); } break;
    case 'draftClear': if (state.draft) { state.draft.selectAll = false; state.draft.ids = []; drawDraftChoices(); } break;
    case 'draftApply':
      if (state.draft && state.draft.ids.length > 0) {
        const useFullSet = Boolean(state.draft.selectAll && state.draft.ids.length === state.draftOptions.length);
        state.scope = { project: state.draft.project, mode: state.draft.mode, ids: useFullSet ? null : state.draft.ids.slice() };
        state.draft = null;
        state.highlightPhase = '';
        closeModal();
        render();
      }
      break;
    case 'closeModal': state.draft = null; closeModal(); break;
  }
});

render();
})();
`

/**
 * Generates a self-contained, offline interactive HTML report for /jsk-retro v2.
 * Accepts either the full payload produced by eval-flow.mjs (with optional factSet)
 * or a slim/legacy payload without factSet (smooth read-only fallback).
 */
export function renderHtmlReport(payload = {}, options = {}) {
  const safePayload = payload && typeof payload === 'object' ? payload : {}
  const factSet = options?.factSet ?? safePayload.factSet ?? null
  const { factSet: _omitted, ...publicPayload } = safePayload
  const initialTab = normalizeDefaultTab(options?.defaultTab ?? safePayload.defaultTab)
  const titleProject = safePayload.target?.project || (Array.isArray(safePayload.target?.projects) ? safePayload.target.projects.join(', ') : '') || '工程复盘'
  const titleText = `jsk / retro · ${titleProject}`
  const v2Source = extractV2EngineSource()
  const embedded = {
    payload: publicPayload,
    factSet: factSet || null,
    initialTab
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(titleText)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<header>
  <div class="wrap">
    <div class="brand">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2 2h5v20H2zM10 9h5v13h-5zM18 5h5v17h-5z"/></svg>
      <span>jsk <i>/</i> retro</span>
      <span class="sub">工程复盘 · v${escHtml(FORMULA_VERSION)}</span>
    </div>
    <small id="hdrSnap">离线自包含报告</small>
  </div>
</header>
<main class="wrap">
  <div class="head" id="head"></div>
  <nav class="tabs" id="tabs" role="tablist" aria-label="复盘主标签页"></nav>
  <div id="content" class="content stack" role="tabpanel"></div>
  <footer>
    <span>离线自包含 · 零外链 · 与 CLI / JSON / Markdown 共用同一评分引擎 v${escHtml(FORMULA_VERSION)}</span>
    <span>费用为上游目录估价（USD），代理工时为估算值</span>
  </footer>
</main>
<dialog id="modal" aria-labelledby="modalTitle"></dialog>
<script type="application/json" id="retro-data">${serializeSafeJson(embedded)}</script>
<script>${v2Source}\n${CLIENT_APP_JS}</script>
</body>
</html>`
}
