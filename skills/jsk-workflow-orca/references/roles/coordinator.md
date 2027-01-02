# Coordinator · 协调

遵守 [主技能核心铁律与收官闭环](../../SKILL.md#核心铁律防压缩丢失)，本页仅列 Coordinator 执行细则。

## 开波预检与派工

- 开工确认工作树规约不落后（升级主线后对活跃 worktree 同步 `just skills-install`）、Wave 边界与关联 PR（含已关闭未合并）。
- 迁移、多入口并发事务或公开权限与可见性变更，按[重波预审](../pre-design.md)冻结契约。
- 每波建独立 Run（`run-create` + `--run`）；派工首行带 `<!-- meta: {"role":"implementer|reviewer|fixer","workItem":"#<票号>","group":"W<波次>","round":1} -->`，`--retry-of` 仅限执行失败重派。
- 外部 Fork/跨仓交付先过 Gate-0：核验 `gh api repos/<owner>/<fork> --jq .fork == true`、克隆到托管工作区（禁 `/tmp` 裸克隆）并建索引、确认 Fork Actions 权限与标准 CI 就绪，禁交付期临场手写 CI。
- 多 Agy 并行先预热 `agy models` 并错开 5–10 秒；`setup_wait` 失败先核实依赖与锁定技能。
- 执行端异常（如 `providerRejected` 或模型列表崩溃）重派时新开任务，不向 `failed_preflight` 或未启动句柄追加 follow-up；重试 1 次仍失败即暂停汇报，禁静默降级。遇策略拒答同步快照并暂停汇报。

## 交接、Worktree 与联验

- Wave 结束、压缩或硬水位（Codex 190k、Agy 240k 或窗口 55%）即同步 9 字段快照（**必留未闭反例、未发请示、已获授权与下一步**，降低中断接续成本），执行 `hook.mjs handoff --label W<波次> --run <run_id> --note '<状态、下一步、平行活跃 Run ID>' [--rev REV]` 并停手（多 Run 并行显式传 `--run`）。软提醒（140k / 160k）仅余 ≤20 请求收尾可直完。
- 拉起失败按回执用 `--retry-launch <opId>`。接棒按序执行 `checkpoint.mjs summary`、**逐项核对 Wave、Run、在途任务与停派状态（遇冲突先核对不强连）**、`orca orchestration run-use --id <run_id>`、`hook.mjs bind '#<票号>' --role coordinator`。Agy 用内置 `run_command` 做绑定、解绑与交接。
- 用 `orca agent installed --json` 核对执行端，显式指定模型前查 `orca agent models --agent <agent> --json`。Scout / 机械取证指定低价快模型，重波预审与终审用旗舰异模型。
- 核心文件 >800 行或跨模块先由只读 Scout 交付 ≤1.5k token 上下文包。给 Scout / Fixer 标出 `file:start-end` 与一条已跑通的命令。
- 一票一树。Reviewer 不建常驻树。合波后核实已合入、干净且无人使用再清理。
- 先做低成本独审。独审通过、并行分支整合后，用 `gh pr list --state open` 核对同基线 PR，按合入顺序同步基线再派全栈或浏览器联验。联验/写库类派工要求回执显式报告**目标栈、端口与数据库身份**。禁止与 5 分钟 Codex 独审并跑。

## 裁决与水位探测

1. 按 [Reviewer 闭集](reviewer.md) 核对候选与反例。按失败条件追踪，复用编号不等于同根。环境接力、同步基线或 CI 重试单记，凭增量与红绿证据判定是否回归。上轮已过且未改生产代码的机械 CI 故障可轻量核销。
2. 同票连续两轮 `REQUEST_CHANGES` 即停止自动续修。在原快照「审查 / 裁决 / 下一步」保留已关闭反例、当前反例和能改变结论的新证据。跨交接延续该票记录。自动独审最多三轮（首审加两次复审），专项追加由 Owner 裁决。
3. 停派时**并列“保留 / 缩减 / 裁撤”的实际代价与关闭条件**，给出明确建议。根因和关闭条件明确，建议 Owner 批准一次定向修复及独验。缺业务事实，列出可安全关闭的入口或需要重定的共享规则。新发现涉及资金、权限或隐私承诺，先暂停相关路径，区分增量、既存高危与待决业务规则。
4. 未触发停派或 Owner 已批准时，复用同票干净树新开 [Fixer](fixer.md)，标 `role: fixer`、递增 `round` 并用 `--deps` 关联前序任务。已完工 Worker 禁用 `followUp` 返修，`send` 仅用于运行中纠偏或答疑。
5. 默认从 `worker-start` 或 `workerSettings.configured` 继承原端及 model / effort，未配置则省略。仅 ≤3 文件且纯测试、断言或机械同步可改用低价快模型。任何付款、权限、并发等语义变化均排除。换端限用户指定或原端异常。
