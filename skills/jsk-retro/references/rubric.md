# /jsk-retro 评分公式与归因口径（v1.0.0）

对应实现：`scripts/score-engine.mjs`（`FORMULA_VERSION = '1.0.0'`，纯确定性、零 I/O）。调整权重或阈值必须递增 `FORMULA_VERSION`，账本保留原始 `rawMetrics` 供未来重算。

## 1. 分群与轻问答过滤

- **`run`（jsk 编排主群）**：Orca 编排 Run，或包含 `dispatchCount >= 1` / `subagentCount >= 1` 的会话 Run。
- **`session`（独立工程会话对照）**：未归属任何 Run 的普通会话；不适用项（无绑定且无 `events.jsonl` 时的 `flow` 维度）标 `N/A` 并对其余维度重归一化。
- **轻问答过滤**：仅对 `session` 群生效；满足 `(turnCount < 3 && requestCount < 4)` 或 `(totalTokens < 15_000 && filesChanged === 0 && toolMs === 0 && toolErrorCount === 0)` 时单列 `excludedTrivialCount`，不稀释工程分。
- **投入加权聚合**：`weight = max(1, log10(max(10_000, totalTokens)) + (dispatchCount || 1))`；强制同显 **P25** 与 **最低崩盘单元分**，防止平均数掩盖事故。

## 2. 五维权重与封顶扣分表（单维 0–100）

| 维度 | 权重 | 核心指标与封顶扣分 |
| --- | :---: | --- |
| `rework`（返工与收敛） | 25% | 续派/重试率与链深（`≤-30`）；Event Graph 审修/返工往返循环（`ping_pong_loop`，`≤-25`，不含 `internal_error_streak` 避免与 `tool_error_loop` 双重扣分）；工具报错连续失败/高报错率（`≤-25`）；异常终止/中止会话（`≤-20`） |
| `context`（上下文与执行卫生） | 20% | 压缩次数与人均压缩（`≤-30`）；峰值水位（`≤-25`）；缓存低命中/悬崖（`≤-25`）；Tool I/O 膨胀（`≤-15`）；初始开销过高（`≤-12`） |
| `efficiency`（编排与时效） | 20% | 内部等待占比（**剔除 `humanGateMs`**，`≤-30`）+ `failed_preflight`（`≤-25`，合并封顶 `-35`）；Tool 耗时畸高（`≤-15`）；多任务低并行（`≤-15`）；单点关键路径瓶颈（`-8`） |
| `flow`（Flow 纪律与护栏） | 20% | 护栏成功拦截记**正向背书**仅扣极轻摩擦（`≤-8`）；Coordinator 未交接即压缩（`-18`，P0）；交接失败（`-12`）；技能漂移（`-15`，P0）；Coordinator 失联（`-10`）；缺 `<!-- meta -->` 标注（`≤-15`）；未关联 dispatch（`≤-15`）；checkpoint 冲突 ≥2（`-8`）；Merge Gate 拦截漂移记正向背书（`-2`），硬阻塞 ≥2（`-6`） |
| `roi`（产出与成本 ROI） | 15% | **Worktree 已删且 `codeOutput.attribution === 'unavailable'` 时跳过产出类扣分**。否则：高消耗零改动（`-25`）；百行成本 ≥$5（`≤-25`）；大改动无测试（`-10`）；小改动重编排（`-10`）；单节点消耗集中（`-8`）；Scout 滥用旗舰模型 >$2（`-10`） |

## 3. 独立证据置信度（不混入健康分）

满分 100，**`≥80` High / `≥55` Medium / `<55` Low**：

- `orcaSourceStatus`（`unavailable -30` / `partial -12`）
- 精确关联率 `exactLinkRatio`（`<50% -22` / `<80% -10`）
- 费用定价覆盖率 `costCoveragePct`（`<40% -15` / `<80% -8`）
- 缺失 `events.jsonl` 埋点（`-12`，平滑回退 `.meta.json`/`.lock`）
- `run` 单元 `codeOutput` 不可用占比（`<40% -12` / `<80% -6`）
- Event Graph 盲区（`inboxAvailable=false -8` / `legacyV6 -6` / `truncated -5`）
- Run 采样触帽（`-5`）；GitHub 增强不可用（`-5`）

## 4. 异常签名目录与默认归属桶

| 异常代码 | 严重度 | 默认归属桶 |
| --- | :---: | --- |
| `coordinator_guard_miss_or_compaction` | P0 | `agent-kit 规则/脚本缺陷` |
| `skill_drift_detected` | P0 | `agent-kit 规则/脚本缺陷` |
| `handoff_failed` | P1 | `agent-kit 规则/脚本缺陷` |
| `compaction_spiral` | P0/P1 | `agent-kit 流程过重/错配` |
| `initial_overhead_bloat` | P1/P2 | `agent-kit 流程过重/错配` |
| `process_overkill_or_tier_mismatch` | P2 | `agent-kit 流程过重/错配` |
| `tool_error_streak` | P0/P1 | `目标项目仓规/守卫缺失` |
| `tool_io_flood` | P1/P2 | `目标项目仓规/守卫缺失` |
| `cache_cliff_or_low_hit` | P0/P1 | `orca-insighter / Orca 上游` |
| `preflight_or_internal_wait_block` | P0/P1/P2 | `orca-insighter / Orca 上游` |
| `errored_or_aborted_session` | P0/P1 | `执行模型能力/偶发` |
| `rework_chain_elevated` | P0/P1 | `人工派工/需求边界不清` |
| `review_or_ping_pong_loop` | P0/P1 | `人工派工/需求边界不清` |
| `meta_attribution_gap` / `high_spend_low_yield` / `low_parallelism_or_bottleneck` | P1/P2 | `人工派工/需求边界不清` |

## 5. 定时告警退出码

- **`0`**：健康正常（已写账本与精简摘要）
- **`2`**：命中任一即告警：① 主分 `<75`；② 较前 5 期均值骤降 `≥8` 分；③ 存在 `<60` 崩盘单元；④ 命中 `P0` 异常；⑤ 同类异常跨周期复发 `≥2` 次
- **`1`**：参数或采集失败

## 6. 精确滑动时间窗与 Worktree 清理影响边界

- **精确滑动时间窗**：支持 `--since-hours <h>` / `--until-hours <h>`（默认 `until=0`，须 `since > until >= 0`，与 `--range` 互斥）；向 `orca-insighter` 传覆盖跨度的上游 `--range` 后，在本地严格按半开区间 `[now - sinceHours*3600s, now - untilHours*3600s)` 裁切 `runs`、`sessions`、`events.jsonl`、Git 提交与 PR 指标，并在 JSON / `ledger.jsonl` / Markdown 报告显式记录 `windowLabel`（如 `24h..0h`、`48h..24h`）、`windowStart` 与 `windowEnd`。
- 会话遥测、Run 编排图、Event Graph（`~/.orca-insighter/`）与 `jsk-sessions/events.jsonl`（主仓 `<git-common-dir>`）**均独立于子 worktree**，删树后 100% 保留。
- 仅未合入就被删除的 worktree 会失去本地 Git 历史，`eval-flow.mjs` 会自动回退主仓 `--extra-repo` 捞回已合入提交（`--run` 模式也会从 `workspacePaths[0]` 自动反推主仓）；仍为 `unavailable` 时 ROI 跳过零改动扣分并记入 `blindSpots`。
