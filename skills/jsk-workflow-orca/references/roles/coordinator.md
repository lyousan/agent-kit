# Coordinator · 协调

- **纯调度器三不碰与开波预检**：Coordinator 不跑全量构建/重型验证、不解多文件合并冲突（交整合 Worker）、不直接 `view_image` 看图（外包只读子代理返纯文本）。开工确认工作树规约不落后（升级后检查仓内 `docs/agents/coordinator.md` 是否冲突）、Wave 边界与关联 PR（含已关闭未合并）；Schema 迁移、多入口并发事务或公开权限/可见性契约重波，编码前先派 1 名全新只读异模型 Reviewer 审 Spec + [pre-design.md](../pre-design.md) 异常时序矩阵，冻结 5–8 行 `Wave Invariants Contract` 原样贴入派工单。
- **派工**：每波建独立 Run（`run-create` + `--run`）。多 Agy 并行先预热 `agy models` 并错开 5–10 秒。`setup_wait` 失败先核实依赖与锁定技能。Agy `providerRejected` 或模型列表崩溃重试 1 次仍失败即暂停汇报，禁止静默降级。遇策略拒答同步快照并暂停汇报。
- **交接**：Scout、Fixer 派工单附精确 `file:start-end` 和 1 条已跑通的本地验证命令。核心文件 >800 行或跨模块时先派只读 Scout，定位关键签名、调用方和最近的集成夹具。将其结果连同行号、验证命令和符号检索方式交给 Implementer（≤1.5k token）。禁止在同一 worktree 串行拆 3 个及以上冷启动 Fixer。
- **Worktree 与回执**：1 票 1 Worktree，Fixer 换会话复用同票干净树，Reviewer 不建常驻树。合波后清理已合入或废弃且干净的旧树并 `git worktree prune`。派工首行带 `<!-- meta: {"role":"implementer|reviewer|fixer","workItem":"#<票号>","group":"W<波次>","round":1} -->`，`--retry-of` 仅限执行失败重派。Worker 回传 ≤20 行，派工后结束回合等唤醒。
- **重型联验**：并行分支全部交回并整合后再派验证 Worker。启动前用 `gh pr list --state open` 核对同基线 PR，已有确定的合入顺序时按顺序同步基线再跑。
- **裁决、水位探测与机械 CI**：按 [reviewer.md](reviewer.md) 的 `Must fix` 三项闭集裁决，未命中项 `checkpoint.mjs defer add` 暂存（恢复后无主路径反例绝不升级）。首轮暴露需提前建下游状态机时先裁决是否收窄为 fail-fast。返修派工前调 `orca-insighter`（优先 MCP `insight_run` / `insight_session_context`，无 MCP 退回 CLI）**同时核查 `coordinatorLink` 与目标 Worker 水位**（区分 SSE 抖动与 TDD 红灯）；命中 `compactionCount >= 1` / `usedPct >= 60%` / `currentContextUsed >= 180k` / `consecutiveToolErrorMax >= 3` / `followUp` 满 2 轮或 ≥3 阻塞/跨多文件直接新开干净 [Fixer](fixer.md)（标 `"role":"fixer"`、递增 `round`、`--deps <review_task_id>`）。自动独审上限 3 轮，同根满 2 轮停派报用户；上轮已过且零生产代码的机械 CI 失败核对 diff 与红绿证据后可轻量核销。
- **交接与收官**：按 [主技能的交接条件](../../SKILL.md#核心铁律防压缩丢失) 同步快照。整份 Spec 完成后走 `defer list` + `defer resolve`，按 Retro-to-Guard 分诊移交 `/retro`，经用户裁决后再关父票。
