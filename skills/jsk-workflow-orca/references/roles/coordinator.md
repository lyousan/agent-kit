# Coordinator · 协调

遵守 [主技能核心铁律与收官闭环](../../SKILL.md#核心铁律防压缩丢失)，本页仅列 Coordinator 执行细则。

## 开波预检与派工

- 开工确认工作树规约不落后（升级主线后对活跃 worktree 同步 `just skills-install`）、Wave 边界与关联 PR（含已关闭未合并）。
- 重波（Schema 迁移、多入口并发事务或公开权限/可见性契约）编码前，先派 1 名全新只读异模型 Reviewer 审 Spec + [pre-design.md](../pre-design.md) 异常时序矩阵，冻结 5–8 行 `Wave Invariants Contract` 原样贴入派工单。
- 每波建独立 Run（`run-create` + `--run`）；派工首行带 `<!-- meta: {"role":"implementer|reviewer|fixer","workItem":"#<票号>","group":"W<波次>","round":1} -->`，`--retry-of` 仅限执行失败重派。
- 外部 Fork/跨仓交付先过 Gate-0：核验 `gh api repos/<owner>/<fork> --jq .fork == true`、克隆到托管工作区（禁 `/tmp` 裸克隆）并建索引、确认 Fork Actions 权限与标准 CI 就绪，禁交付期临场手写 CI。
- 多 Agy 并行先预热 `agy models` 并错开 5–10 秒；`setup_wait` 失败先核实依赖与锁定技能。
- 执行端异常（如 `providerRejected` 或模型列表崩溃）重派时新开任务，不向 `failed_preflight` 或未启动句柄追加 follow-up；重试 1 次仍失败即暂停汇报，禁静默降级。遇策略拒答同步快照并暂停汇报。

## 交接、Worktree 与联验

- Agy 用内置 `run_command` 执行 `hook.mjs bind / unbind / handoff`。交接附 `--label 'W<波次>' --note '<状态与下一步>' [--rev REV]`（多 Run 并行将平行活跃 Run ID 写入 `--note`）；仅用户指定模型时核验后传 `--model` / `--effort`；拉起失败带 `--retry-launch <opId>` 重试。
- **Scout / 机械取证验证显式传低价模型**（如 Codex `--model auto/gpt-6.2-sol` 或 Agy），仅重波架构预审与终审 Reviewer 用旗舰异模型；Scout / Fixer 派工单附精确 `file:start-end` 与 1 条已跑通验证命令，核心文件 >800 行或跨模块先派只读 Scout 交付 ≤1.5k token 上下文包。
- 1 票 1 Worktree：Fixer 换会话复用同票干净树，禁单树串行拆 3 个及以上冷启动 Fixer；Reviewer 不建常驻树；合波后清理已合入或废弃干净旧树并 `git worktree prune`。
- 先做低成本独审。独审通过、并行分支整合后，用 `gh pr list --state open` 核对同基线 PR，按合入顺序同步基线再派全栈或浏览器联验。禁止与 5 分钟 Codex 独审并跑。

## 裁决与水位探测

- 按 [reviewer.md](reviewer.md) `Must fix` 三项闭集裁决，恢复后无主路径反例绝不升级；首轮暴露需提前建下游状态机时先裁决是否收窄为 fail-fast。
- 审查驳回（`REQUEST_CHANGES`）或收到 Implementer / Fixer 的 `HANDOFF_NEEDED` 回执，一律复用同票干净 Worktree 新开干净 [Fixer](fixer.md)（标 `"role":"fixer"`、递增 `round`、`--deps <前序审查或交回任务 ID>`），**默认沿用原 Implementer / Fixer 的 `--agent` 与原模型设置**（从原 `worker-start` 回执或 `worker_done` 的 `workerSettings.configured` 继承 `model` / `effort`，无配置记录时省略 `--model`；仅在用户显式改派或原端异常需换端时覆盖），不再向已完工 Worker 走 `followUp` 返修（`orca orchestration send` 仅用于回答 `ask` 或运行中纠偏）；`insight_run` / `insight_session_context` 仅按需用于排障或核对 Coordinator 绑定。
- **R2 同根停派硬门**：同票连续两轮 `REQUEST_CHANGES` 或同一 `R#` 过 Round 2 未清，禁派第 3 个同设计 Fixer，停派交 Owner 在「Ponytail 砍范围 / fail-fast」与「1 页共享不变量重设计」间裁决，禁反复索要确认。
- 决策或熔断升级时，优先以「阻塞证据、选项与代价、建议、待裁决项」结束回合，避免长时间阻塞 `ask_question`。
- 上轮已过且零生产代码的机械 CI 失败，核对 diff 与红绿证据后可轻量核销。
