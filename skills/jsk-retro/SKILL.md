---
name: jsk-retro
description: 基于确定性量化评分与 orca-insighter 遥测的 Flow 健康度复盘：双层算分归因、跨期趋势告警、正向背书与 Retro-to-Guard 落点分流。
disable-model-invocation: true
---

# /jsk-retro

在 Matt `/retro` 与 `orca-insighter` 之上叠加**可复现量化评分（Layer 1）**与**本质化根因归因（Layer 2）**，用于周期性评估 `agent-kit` 在真实项目中的正向增益与暴露缺陷。**默认纯只读：不修改业务仓、不自动开 Issue。**

## 1. 先跑确定性评分引擎（Layer 1，零 Token）

从目标项目或 `agent-kit` 目录运行随包零依赖脚本（自动发现本机 `orca-insighter` CLI，缺失时改用 `--bundle` 传入 MCP 导出的 JSON）：

```sh
# 按项目预设时间窗评估（默认 7d，最多深拉 15 个高风险/最新 Run）
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --project <name|id> --range 7d --json

# 精确滑动时间窗 [now - sinceHours, now - untilHours)（如近 24h 与前一个 24..48h 对照）
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --project <name|id> --since-hours 24 --until-hours 0 --json
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --project <name|id> --since-hours 48 --until-hours 24 --json

# 按 worktree（已删树自动回退主仓捞已合入提交与 jsk-sessions/）
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --worktree <path> --range 7d --json

# 按单个 Run（未传 --project/--worktree 时自动从 workspacePaths 反推项目与主仓）
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --run <run_id> --extra-repo <path> --json

# 离线/无 gh 回退
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --project <name> --no-gh --bundle <dir-or-file> --json
```

产物默认落在本机 `~/.agent-kit/eval/<project>/`：`ledger.jsonl`（评分、时间窗 `windowLabel`/`windowStart`/`windowEnd`、原始 `rawMetrics`、`skills-lock` 哈希与 `formulaVersion`）与 `reports/<date>-<scope>.md`（告警或传 `--report` / `--always-report` 时生成）。脚本按 `0`（健康）、`2`（触发告警）、`1`（参数错误/采集失败）返回退出码。

## 2. 按需深挖（仅限 Top-3 异常单元）

拿到 JSON 结果后先核对**证据置信度（High/Medium/Low）**、`blindSpots` 与分群对照（`jsk 编排 Run 主群` vs `非编排独立会话对照`，轻问答已单列过滤）。**严禁篡改或覆盖 Layer 1 硬分与置信度。**

仅当某条 P0/P1 异常单凭确定性摘要无法判断本质根因时，对 **Top-3 最差/最痛单元**按需补充证据：
- 调 `orca-insighter` `insight_run`（`includeEventGraph: true`）、`insight_session_context` 或 `insight_requests` 看循环节点、缓存悬崖与报错窗口；
- 仅在仍看不清意图时定向读少量对话片段或 `gh pr view`（控制上下文体积，避免整读日志）。

## 3. 本质化归因与落点分流（Layer 2）

对照 [rubric.md](references/rubric.md) 输出精炼中文复盘，每条异常必含 5 项闭环证据：

1. **症状 → 直接诱因 → 机制根因**（引用精确 `runId` / `sessionId` / `PR` / 护栏事件，区分偶发噪音与结构性模式）；
2. **正向与反事实背书**：单列 `agent-kit` 真正发挥作用的证据（如护栏拦截越界、零压缩交接、Merge Gate 拦截漂移、零返工收敛）；
3. **跨期复发次数**：结合 `trend` 与 `recurrence` 区分新发问题与顽疾；
4. **归属桶（6 选 1）**：`agent-kit 规则/脚本缺陷` | `agent-kit 流程过重/错配` | `目标项目仓规/守卫缺失` | `orca-insighter / Orca 上游` | `执行模型能力/偶发` | `人工派工/需求边界不清`；
5. **Retro-to-Guard 分级落点**：① 同类机械违规复发 `≥2` 次 → 写目标仓 1 秒确定性守卫/脚本；② 纯判断类 → 归 Role / Reviewer 标准文档；③ 无效或过时散文 → 删减；④ 单次偶发 → 留观察项。

## 4. 外部定时复盘接法

每日无人值守可只跑确定性脚本（零 LLM 成本）：仅当退出码为 `2` 时再唤醒 Agent 执行 `/jsk-retro` 完成 Layer 2 深度归因；周报加 `--always-report` 无条件生成报告：

```sh
rc=0
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --project <name> --range 24h || rc=$?
if [ "$rc" -eq 2 ]; then
  echo "TRIGGER_LLM_RETRO"
elif [ "$rc" -ne 0 ]; then
  exit "$rc"
fi
```

无 `events.jsonl` 的历史会话会平滑降级并记入 `blindSpots`；后续新会话运行 `hook.mjs` / `checkpoint.mjs` / `merge-gate.mjs` 后会自动补齐完整正负证据。
