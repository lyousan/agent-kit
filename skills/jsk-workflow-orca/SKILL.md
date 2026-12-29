---
name: jsk-workflow-orca
description: 基于 Orca 与角色机制的多 Agent 执行工作流：纯调度器纪律、派工预设计、执行快照与恢复 Hook、三轴独审与收官闭环。
disable-model-invocation: true
---

# /jsk-workflow-orca

基于 **Orca**（`orca-cli` / `orchestration`）与 Matt / Ponytail 实践的执行层工作流。规划用 `/grill-me` + `/ponytail` + `/jsk-spec`，交付用 `/jsk-pr`，复盘用 `/retro` + `orca-insighter`。仅在用户显式调用 `/jsk-workflow-orca` 或要求多 Agent 编排/独立审查时激活；上游规划与下游交付（`/jsk-pr`、`$pr`、常规提交/建 PR）一律不自动过渡或反向拉起本工作流。

## 核心铁律（防压缩丢失）

- **纯调度器三不碰**：Coordinator 不跑全量构建/重型集成验证栈、不亲自解多文件合并冲突（交短命整合/验证 Worker）、不直接调用 `view_image` 看图（截图外包只读子代理返纯文本结论）。
- **回执瘦身 & 禁贴长聊天**：Worker 详细过程/日志落盘或写评论，向 Coordinator 回传 ≤20 行结构化回执（SHA、`HEAD^{tree}`、1 行验证结果、报告路径、阻塞/后置项）；派工严禁粘贴历史波次长聊天。
- **压缩前主动交接**：单 Wave 合入后、主动水位达 `100k–120k`（或 `usedPct >= 45%`）、收到 `hook.mjs` 软水位提醒、或发生任意 1 次自动压缩（`compactionCount >= 1`，波内亦立即交接）时，同步快照后换新会话续接。
- **事件等待**：派工成功即结束回合等 `worker_done` / `ask` 唤醒，禁 `sleep` 或脚本轮询 `inbox` / `worker-read` / `worker-show`。
- **用户停止点 & 3 轮熔断**：到达停止点或收到暂停立刻停写汇报；自动独审上限 **3 轮**（首审 + 2 轮增量复审），禁自动第 3 次返修或第 4 轮独审。
- **阶段会话隔离**：单会话不串跑 `/jsk-spec` → `/jsk-workflow-orca` → `/jsk-pr`（或重型独立调研后直接切交付），防止多套 Skill 正文在压缩后永久重注。

## 1. 角色机制与 Orca 派工

按当前职责读取随包角色指引，并优先叠加项目补充（先看 `AGENTS.md` 中的角色链接，缺省读 `docs/agents/<role>.md`）：
- **Coordinator（协调）**：[references/roles/coordinator.md](references/roles/coordinator.md) · **Implementer（实施）**：[references/roles/implementer.md](references/roles/implementer.md)
- **Reviewer（独审）**：[references/roles/reviewer.md](references/roles/reviewer.md) · **Fixer（返修）**：[references/roles/fixer.md](references/roles/fixer.md)

多分支写入、DB 加外部副作用或跨票并行对接时，派工前参考 [references/pre-design.md](references/pre-design.md)（异常时序矩阵、重波预审与同类扫雷）。

使用 Orca 分工时：
- 先用 `orca agent installed --json` 核对真实执行端名（如 `antigravity`、`codex`）；指定端不可用先说明卡点，不擅自替换。
- **一波一 Run 与冷启动防抖**：每个新 Wave 用 `orca orchestration run-create` 创建独立 Run 并显式传 `--run <run_id>`；多 Agy 并行先 `agy models` 预热并错开 5–10 秒启动。`setup_wait` 启动脚本失败重试前，先核实目标树本地基础依赖（构建/运行工具、锁定技能）已就绪。
- **单 Wave 规模护栏与重波预审**：默认每波 1 张核心子票（或 ≤2–3 张无共享核心写入冲突的小票）；涉及 Schema 迁移、多入口并发事务或公开权限/可见性契约的重票独占单波，且编码前先派 1 名全新只读异模型 Reviewer 审 Spec + `pre-design.md` 异常时序矩阵，冻结 5–8 行 `Wave Invariants Contract` 原样贴入 Implementer 与 Reviewer 派工单。
- **Scout 上下文包与 1 票 1 Worktree**：涉及 `>800` 行核心文件或跨模块调用链时，先做廉价只读探索产出 ≤1.5k token 的 Context Packet（`file:line` 区间、关键签名、唯一标准验证命令、最邻近既有集成夹具与仓内符号检索 CLI）写入派工单。**1 票 1 Worktree**：干净 Fixer 换全新会话但复用同票干净 Worktree，只读 Reviewer 不建常驻树；合波后与新波开工时安全清理已合入/废弃且干净（`GIT_OPTIONAL_LOCKS=0 git -C <wt> status --porcelain`）的旧树并执行 `git worktree prune`。
- 派工 spec 首行推荐带 `<!-- meta: {"role":"implementer|reviewer|fixer","workItem":"#<票号>","group":"W<波次>","round":1} -->`。**新开干净返修 worker 须显式标 `"role":"fixer"`、递增 `round` 并传 `--deps <review_task_id>`**（`--retry-of` 仅用于执行失败重派）。不同 worktree 允许重叠路径并由整合者解冲突，返修按问题编号与共享核心文件归口。
- Reviewer 须用全新只读上下文（优先与主要实现者异模型）。查编排用法走 `orca skills get orchestration`，仅在异常超时或恢复时用 `orca orchestration task-list --json --full` 与 `worker-show` 核对；盯 CI 优先项目单命令阻塞器（如 `pr-watch`）。
- **返修水位线门禁**：每张新子票新开干净 worker；返修派工前若有 `orca-insighter`（优先 MCP `insight_run` / `insight_session_context`；无 MCP 时退回 CLI `node bin/orca-insighter.mjs run <id> --json` 或 `context <session_id> --json`）先查一次水位，解读 `consecutiveToolErrorMax` 须区分上游 SSE 网络抖动与 TDD 红灯退出。命中任一即停 `followUp`、新开干净 [Fixer](references/roles/fixer.md)（不带旧聊天）：`compactionCount >= 1`、`usedPct >= 60%`（小/中窗口）、`currentContextUsed >= 180k`（大窗口）、`consecutiveToolErrorMax >= 3`、同票 `followUp` 满 2 轮，或成立阻塞 ≥3 条 / 跨多文件。

## 2. 执行与停止点纪律

- 动手前读 `AGENTS.md`、原票与最新 Wave 评论（优先短快照与活跃波次行）、关联 PR（`gh pr list --state all`）与 `git status`；工作树落后于 `origin/main` 时先对齐技能与规约。
- 严守用户停止点，到达即停并汇报已完成项、候选、验证依据与未验项。收到暂停/停手立刻停写同步状态；若用户切换更轻量指令（如改用 `$pr` 或仅建 PR），立即终止编排按最新最小范围执行，未经授权不恢复或扩面。

## 3. 三轴独立审查与增量复审

- 实施者、修复者或冲突改写者不终审自己的候选。独审按 [references/roles/reviewer.md](references/roles/reviewer.md) 在全新只读会话执行（含测试真实性 4 点审计与 `Must fix` 同类扫描线索），仅传需求/验收、项目规约、客观验证结果与固定 `git diff`。
- Coordinator 按 `reviewer.md` 的 `Must fix` 三项闭集与当前范围逐条裁决；未命中闭集项与 `Should fix` / `Optional` 直接 `checkpoint.mjs defer add` 暂存，压缩恢复后无主路径反例绝不升级。**Round 1 强制同类兄弟入口扫雷**（见 `fixer.md` / `pre-design.md`）：扫净同一缺陷类的兄弟入口属问题闭环非扩面，交回必附 3 行 `Sibling Sweep Receipt`。首轮若暴露必须提前建下游状态机，先停下裁决是否收窄为 fail-fast 并延后下游票。
- **Spec 收官闭环与 Retro-to-Guard 分诊**：全部子票合入、阻塞关闭且 `P` 场景核销后，运行 `checkpoint.mjs defer list` 逐项整理并用 `defer resolve` 闭环，经用户裁决归类（自然解决 / 丢弃 / 沉淀 / 新开 1 张低优先级附属清单票）后再关父票。移交 `/retro` 时按三类分诊：① 同类机械违规复发 `≥2` 波/票 → 沉淀为目标仓 1 秒确定性守卫（报错自带修复指引），禁继续堆散文；② 纯判断类 → 归 Reviewer 专读标准文档；③ 过时/无收益散文 → 主动删减。
- **3 轮熔断 / 增量复审 / 机械 CI**：自动独审上限 3 轮，同一根因满 2 轮或第 3 轮未过立刻停派报用户裁决。增量复审核销上轮编号、增量差异及主线交集（触及共享契约或大范围重写切回全审）。上轮独审已过且仅含测试/文档/守卫配置（零生产代码）的机械 CI 失败，合批修复核对 diff 与红绿证据后可由 Coordinator 放行或轻量核销。

## 4. 上下文恢复与非阻塞暂存机制

- **父票快照、进度行与非阻塞暂存（[scripts/checkpoint.mjs](scripts/checkpoint.mjs)）**：零依赖通用脚本，兼容 `<!-- jsk-* -->` 与历史 `<!-- <repo>-* -->` 标记，自带 `revision` 乐观锁与写后回读；`summary` 单次 API 拉取快照 + 活跃 Wave 行 + 暂存统计（默认 600 字截断，`--full` 全量），并自动绑定当前会话票号：

```sh
# 1) 单次恢复 9 行快照 + 活跃 Wave 行 + 暂存统计（--full 取消 600 字截断）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs summary 1238 [--full]
# 2) 保存 / 增量更新快照字段与单行 Wave 进度（默认预览，加 --apply 写回）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs save 1238 new draft.md
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs patch 1238 REVISION '下一步=交独立复审' --apply
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs row --issue 1238 --wave 1 --status '施工中' --revision REV --apply
# 3) 非阻塞项暂存与核销闭环（list 输出 1-based 序号，resolve 按序号或唯一子串）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer list 1238
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer add 1238 --source 'W2 #1240 R6' --kind 'Should fix' --summary '清理过期夹具' --revision REV --apply
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer resolve 1238 --match 1 --disposition '已随 PR #1250 清理' --revision REV --apply
```

快照固定 9 字段：`范围`、`约束`、`派工`、`候选`、`验收`、`审查`、`阻塞`、`裁决`、`下一步`。

- **会话绑定、软水位与压缩恢复 Hook（[scripts/hook.mjs](scripts/hook.mjs)）**：共享 `<git-common-dir>/jsk-sessions` 存储（多 worktree 不丢绑定），以单调 `CHECKPOINT.step_index` 游标触发 Agy 恢复并兼容 `PreCompact` / `PostCompact`；Agy 默认开启单次压缩前软水位提醒（`JSK_SOFT_WARN_BYTES` 默认 `1_500_000`，设 `0` 关闭），每次触发覆写 `last-fire.json`：

```sh
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs bind '#1238'
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs unbind
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs doctor
```

- **恢复检查清单**：触发 Hook 或换会话接手时先核对：① `AGENTS.md`、执行快照与当前 Wave 行；② 用户约束、暂停状态与停止点；③ `git status`、`git diff`、`gh pr list` 与 Orca 实际现场。
- **仓内挂载（推荐，避免全局跨仓干扰与重复触发）**：
  - `.codex/hooks.json`（Codex 首次启用或新建 linked worktree 时须执行 `/hooks` 核准放行）：
    `{"hooks":{"SessionStart":[{"matcher":"^(compact|resume)$","hooks":[{"type":"command","command":"entry=\"$(git rev-parse --show-toplevel)/.agents/skills/jsk-workflow-orca/scripts/hook.mjs\"; if [ -f \"$entry\" ]; then node \"$entry\"; fi","timeout":5}]}]}}`
  - `.agents/hooks.json`（AGY 自动发现，`cwd` 为 `.agents/`，无需手动放行）：
    `{"jsk-recovery":{"SessionStart":[{"type":"command","command":"if [ -f ./skills/jsk-workflow-orca/scripts/hook.mjs ]; then node ./skills/jsk-workflow-orca/scripts/hook.mjs; else printf '{}\\n'; fi","timeout":5}],"PreInvocation":[{"type":"command","command":"if [ -f ./skills/jsk-workflow-orca/scripts/hook.mjs ]; then node ./skills/jsk-workflow-orca/scripts/hook.mjs; else printf '{}\\n'; fi","timeout":5}]}}`
