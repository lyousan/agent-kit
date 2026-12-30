# Coordinator · 协调

遵守 [主技能核心铁律与收官闭环](../../SKILL.md#核心铁律防压缩丢失)，本页仅列 Coordinator 执行细则。

## 开波预检与派工

- 开工确认工作树规约不落后、Wave 边界与关联 PR（含已关闭未合并）。
- 重波（Schema 迁移、多入口并发事务或公开权限/可见性契约）编码前，先派 1 名全新只读异模型 Reviewer 审 Spec + [pre-design.md](../pre-design.md) 异常时序矩阵，冻结 5–8 行 `Wave Invariants Contract` 原样贴入派工单。
- 每波建独立 Run（`run-create` + `--run`）；派工首行带 `<!-- meta: {"role":"implementer|reviewer|fixer","workItem":"#<票号>","group":"W<波次>","round":1} -->`，`--retry-of` 仅限执行失败重派。
- 外部 Fork/跨仓交付先过 Gate-0：核验 `gh api repos/<owner>/<fork> --jq .fork == true`、克隆到托管工作区（禁 `/tmp` 裸克隆）并建索引、确认 Fork Actions 权限与标准 CI 就绪，禁交付期临场手写 CI。
- 多 Agy 并行先预热 `agy models` 并错开 5–10 秒；`setup_wait` 失败先核实依赖与锁定技能。
- 执行端异常（如 `providerRejected` 或模型列表崩溃）重派时新开任务，不向 `failed_preflight` 或未启动句柄追加 follow-up；重试 1 次仍失败即暂停汇报，禁静默降级。遇策略拒答同步快照并暂停汇报。

## 交接、Worktree 与联验

- Coordinator 主动交接走 `checkpoint.mjs` 同步快照 → `hook.mjs handoff --label 'W<波次>' --note '<状态与下一步>' [--rev REV]`（仅在用户显式指定非默认模型时加 `--model`/`--effort`；拉起失败仅按提示带 `--retry-launch <opId>` 重试，切勿裸重开；成功后立刻结束回合）。接棒会话首步依次跑 `checkpoint.mjs summary`、`orca orchestration run-use --id <run_id>`（如续接原 Run）与 `hook.mjs bind '#<票号>' --role coordinator`。
- Scout、Fixer 派工单附精确 `file:start-end` 与 1 条已跑通的本地验证命令；核心文件 >800 行或跨模块先派只读 Scout，交付 ≤1.5k token 上下文包（行号、签名、调用方、验证命令与符号检索方式）。
- 1 票 1 Worktree：Fixer 换会话复用同票干净树，禁单树串行拆 3 个及以上冷启动 Fixer；Reviewer 不建常驻树；合波后清理已合入或废弃干净旧树并 `git worktree prune`。
- 重型联验等并行分支全部整合后再派验证 Worker；启动前用 `gh pr list --state open` 核对同基线 PR，按合入顺序同步基线再跑。

## 裁决与水位探测

- 按 [reviewer.md](reviewer.md) `Must fix` 三项闭集裁决，恢复后无主路径反例绝不升级；首轮暴露需提前建下游状态机时先裁决是否收窄为 fail-fast。
- 返修派工前用 `orca-insighter`（`insight_run` / `insight_session_context` 或 CLI）同时核查 `coordinatorLink` 与目标 Worker 水位（区分 SSE 抖动与 TDD 红灯）。
- 命中 `compactionCount >= 1` / `usedPct >= 60%` / `currentContextUsed >= 180k` / `consecutiveToolErrorMax >= 3` / `followUp` 满 2 轮或 ≥3 阻塞/跨多文件，直接新开干净 [Fixer](fixer.md)（标 `"role":"fixer"`、递增 `round`、`--deps <review_task_id>`）。
- 同根问题满 2 轮停派报用户；上轮已过且零生产代码的机械 CI 失败，核对 diff 与红绿证据后可轻量核销。
