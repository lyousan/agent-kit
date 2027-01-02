---
name: jsk-retro
description: 基于确定性 v2 交付过程评分与 orca-insighter 遥测的工程复盘：先清单选范围、统一算分出 JSON/Markdown/离线 HTML、定向补查语义裁决并回流复算。
disable-model-invocation: true
---

# /jsk-retro

基于 `orca-insighter`、本地 Git 主线与 `jsk-sessions/events.jsonl` 的 **v2 只读工程复盘**：确定性脚本统一计算范围、请求级资源、交付三树、时间线与五维十项评分；Agent 仅对缺口与重大事件做定向语义裁决并通过 `--annotations` 进同一事实集复算。**默认纯只读：不改业务仓、不自动开 Issue。**

## 1. 先列轻量清单选范围（交互场景）

用户未明确指定范围（且非无人值守定时任务）时，先跑 `--list-scope` 获取活跃工作清单，再用宿主的 `ask_user` 或等价选择器确认范围（首选 Flow / Worktree，Session 用于排查；零选禁用生成；已明确参数或无人值守时直接跳到第 2 步）：

```sh
node .agents/skills/jsk-retro/scripts/eval-flow.mjs \
  --project <name|id> --since-hours 24 --until-hours 0 \
  --list-scope --scope-kind flow --json
```

多项目并行可用 `--projects <a,b|all>`（Fork 保留独立仓库身份）；筛选用 `--scope-kind flow|worktree|session|pr` 与 `--select <id1,id2>`。

## 2. 运行确定性评分引擎（统一产出 JSON / Markdown / 离线 HTML）

```sh
# 精确滑动窗 [now - sinceHours, now - untilHours) + 离线交互 HTML 报告
node .agents/skills/jsk-retro/scripts/eval-flow.mjs \
  --project <name|id> --since-hours 24 --until-hours 0 \
  --snapshot-at <iso|ms> --report --html --json

# 指定语义裁决补充包、多项目、或离线 --bundle 回放
node .agents/skills/jsk-retro/scripts/eval-flow.mjs \
  --projects <a,b> --bundle <dir-or-file> \
  --annotations <annotations.json> --no-gh --html <out.html> --json

# 按 worktree（已删树自动回退主仓）或单个 Run
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --worktree <path> --range 7d --html --json
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --run <run_id> --extra-repo <path> --json
```

- 唯一评分语义在 `scripts/score-engine.mjs`（`FORMULA_VERSION = '2.0.0'`）；离线 HTML（`scripts/render-html.mjs`）内联同一套纯 v2 计算函数，断网打开即可筛选、切换 `60/120/300s` 敏感性与时间轴模式，并与 CLI / JSON / Markdown 完全一致。
- 默认产物落在本机 `~/.agent-kit/eval/<project>/`：`ledger.jsonl`（按 `formulaVersion + scopeKey + [windowStart, windowEnd) + metricMode` 原子去重隔离，保留历史 v1 行）、`reports/*.md` 与 `reports/*.html`。
- 禁止用 `--no-gh` 之外的手段伪造缺失数据；`gh` 触帽、读源失败、缺定价模型、时间线未覆盖均显式入 `blindSpots`。

## 3. 按缺口与重大事件定向补查与 6 类归属（取消 Top-3 限制）

先核对共同样本覆盖 `n/N`、独立置信度（High/Medium/Low）、`blindSpots` 与全量 `majorEvents`（不再限制只看最差 Top-3）。按需读取 `orca-insighter` `insight_run` / `insight_requests`、本地 Git 主线与少量原始会话行号，确认：

1. **反例身份与核销关系**（M01/M02/M03：原阻塞持续未闭、部分关闭、修复引入回归、已核销后重开、既有问题）；
2. **末审对象、增量性质与回执**（M04/M05/M09：独审候选树 / 门禁 PASS 树 / 合入树三树核对，纯同步 vs 实质修订，授权例外）；
3. **协调链与版本证据**（M08 串 Run/错误环境/中断接续；区分生成时锁 / 当时仓库锁 / 会话实际加载版本，缺证据标未知）；
4. **Owner 介入去重**（M10：例行许可仅计等待不计轮次，跨 PR 共享裁决按消息 ID 去重）。

语义裁决写入 `--annotations <annotations.json>` 后**重新运行 `eval-flow.mjs` 复算**；**严禁在报告正文手工改分、覆盖共同样本或凭 `guard_denied` 次数生成正向背书**。

每条重要事件列明：症状 → 直接诱因 → 机制解释 → 现场证据（来源类型、完整 ID 与行号/时间）→ 处置结果 → 可量化投入 → 仍未知部分 → 下一次验证方式。归属沿用 6 类（允许主因待核及多个促因）：

`agent-kit 规则/脚本缺陷` | `agent-kit 流程过重/错配` | `目标项目仓规/守卫缺失` | `orca-insighter / Orca 上游` | `执行模型能力/偶发` | `人工派工/需求边界不清`

## 4. 外部定时复盘接法与退出码

每日无人值守可只跑确定性脚本（零 LLM 成本）：仅当退出码为 `2` 时再唤醒 Agent 执行 `/jsk-retro` 完成语义补查；周报加 `--always-report` 无条件生成报告：

```sh
rc=0
node .agents/skills/jsk-retro/scripts/eval-flow.mjs --project <name> --range 24h || rc=$?
if [ "$rc" -eq 2 ]; then
  echo "TRIGGER_LLM_RETRO"
elif [ "$rc" -ne 0 ]; then
  exit "$rc"
fi
```

- **`0`**：完成且无告警（含合法空窗）；
- **`2`**：触发告警（当前仅明确 **P0 高风险事件** 或显式 `--alert-threshold <N>` 触发）；
- **`1`**：参数错误或必需采集来源全部失败。

> **告警阈值挂起说明**：旧版 v1 的 `75 / 60 / -8` 阈值**不适用且已挂起**，禁止静默套用到 v2 交付过程分；待新量表基线独立验证后再决定是否启用默认分数阈值。
