---
name: jsk-workflow-orca
description: 基于 Orca 与角色机制的多 Agent 执行工作流：派工预设计、停止点纪律、父票执行快照与恢复 Hook、三轴独立审查与增量复审。
disable-model-invocation: true
---

# /jsk-workflow-orca

基于 **Orca**（`orca-cli` / `orchestration`）与 Matt / Ponytail 工程实践的执行层工作流。规划用 `/grill-me` + `/ponytail` + `/jsk-spec`，交付用 `/jsk-pr`，复盘用 `/retro` + `orca-insighter`。仅在用户显式调用 `/jsk-workflow-orca` 或明确要求多 Agent 编排/独立审查时激活；上游规划（`/jsk-spec`）与下游交付（`/jsk-pr`、`$pr`、常规提交/建 PR）一律不自动过渡或反向拉起本工作流。

## 1. 角色机制与 Orca 派工

按当前职责读取随包角色指引，并优先叠加项目补充（先看 `AGENTS.md` 中的角色链接，缺省读 `docs/agents/<role>.md`）：

- **Coordinator（协调）**：[references/roles/coordinator.md](references/roles/coordinator.md)
- **Implementer（实施）**：[references/roles/implementer.md](references/roles/implementer.md)
- **Reviewer（独审）**：[references/roles/reviewer.md](references/roles/reviewer.md)
- **Fixer（返修）**：[references/roles/fixer.md](references/roles/fixer.md)

多分支写入、数据库加外部副作用或跨票并行对接时，派工前按需参考 [references/pre-design.md](references/pre-design.md)（轻量异常时序矩阵、早验真实依赖、注入命中断言与并行样例）。

使用 Orca 分工时：
- 先用 `orca agent installed --json` 核对真实执行端名（如 `antigravity`、`codex`）；用户指定的执行端不可用时先说明卡点，不擅自替换。
- **一波一 Run 与冷启动防抖**：每个新 Wave 先用 `orca orchestration run-create` 创建独立 Run 并显式传 `--run <run_id>`，不默认沿用上一波 Run；多 Agy 并行派工先 `agy models` 预热并错开 5–10 秒启动，避免并发冷启动触发模型目录丢失或启动熔断。
- **单 Wave 规模护栏**：开工前核对当波改动面，默认每波 1 张核心子票（或 ≤2–3 张无共享核心写入冲突的小票）；凡涉及数据库 Schema 迁移、多入口并发事务或公开可见性/权限契约变更的重票一律独占单波，发现拼车过度耦合先报用户拆波再派工。
- 并行写入用独立 worktree，派工写清原票、验收、角色补充、约束与停止点；派工 spec 首行推荐带 `<!-- meta: {"role":"implementer|reviewer|fixer","workItem":"#<票号>","group":"W<波次>","round":1} -->`，便于 `orca-insighter` 精准归因角色与返修轮次。**新开干净返修 worker 须显式标 `"role":"fixer"`、递增 `round` 并传 `--deps <review_task_id>`**（`--retry-of` 仅用于执行失败重派，不用于审查驳回后的返修）。不同 worktree 允许改动重叠路径并由整合者处理冲突，但返修按问题编号与共享核心文件归口，不把同一编号或同一核心文件拆给多个并行 worktree。
- Reviewer 必须使用全新只读上下文（即使与 Fixer 同用同一执行端也分开派，优先选与主要实现者不同的模型）。
- **事件驱动等待**：派工命令成功后立即汇报当前状态并**结束本回合**，等待 Orca 推送 `worker_done` / `ask` 自动唤醒；禁止在回合内调用 `sleep` 或写脚本轮询 `inbox` / `worker-read` / `worker-show`；盯 CI 优先运行项目单命令阻塞器（如 `pr-watch`）。查编排用法走 `orca skills get orchestration`，仅在异常超时或恢复时用 `orca orchestration task-list --json --full` 与 `worker-show` 核对实时状态。
- **会话保鲜与水位线门禁**：每张新子票新开干净 worker，不跨子票 `followUp`；仅在 2 个低频决策点按需探查水位（不每回合轮询，也不将冷启动 CLI 接入同步 Hook）：
  - **返修派工前（`followUp` vs 干净 `Fixer`）**：若环境可用 `orca-insighter`（优先 MCP `insight_run` 单次读取全 Run 水位与连错，单会话可用 `insight_session_context`），先查一次目标 worker 水位；命中任一即停止 `followUp`、直接新开干净 Fixer 会话返修（按 [references/roles/fixer.md](references/roles/fixer.md) 传精简返修交接包，不带旧聊天）：`compactionCount >= 1`、`usedPct >= 60%`（小/中窗口模型如 Codex/Claude）、`currentContextUsed >= 180k`（大窗口模型如 AGY/Gemini，避免远低于 60% 就进入高延迟与注意力衰退区）、`consecutiveToolErrorMax >= 3`、同票 `followUp` 满 2 轮，或本轮成立阻塞 ≥ 3 条 / 跨多文件。未装或不可用时静默退化为按轮次、已知压缩与阻塞数裁决。
  - **Coordinator 自保交接**：单 Wave 合入 PR 后，或自身 `compactionCount >= 1` / `usedPct >= 65%` / `currentContextUsed >= 200k` 时，立即同步父票执行快照收口，新开干净会话按快照续接下一 Wave。

## 2. 执行与停止点纪律

- 动手前先读 `AGENTS.md`、原票与最新 Wave 评论（优先读短执行快照与当前波次行，避免重扫整条长讨论）、各状态关联 PR（`gh pr list --state all`）与 `git status`；若 Coordinator 所在工作树落后于 `origin/main`，先对齐技能与规约（或改在最新 `main` 工作树启动），避免沿用过期规则。
- 严守**用户停止点**（如「仅做 Wave 1」「止于 PR 等确认」），到达即停并汇报已完成项、候选、验证依据与未验项。
- 收到暂停或停手指令立刻停写并同步状态；若用户中断当前流程并切换至更轻量指令或技能（如改用原版 `$pr` 或仅要求建 PR），立即终止编排并按最新显式指令的最小范围执行，未经明确授权绝不自行恢复或扩大范围。

## 3. 三轴独立审查与增量复审

- 仅在已激活本工作流或用户显式要求独立审查时执行三轴独审。实施者、修复者或冲突改写者不终审自己的候选。独审按 [references/roles/reviewer.md](references/roles/reviewer.md) 在全新只读会话执行，仅传需求/验收、项目规约、客观验证结果与固定 `git diff`，隔离实现聊天与自评。
- Coordinator 必须按 [references/roles/reviewer.md](references/roles/reviewer.md) 的 `Must fix` 三项闭集与当前任务范围逐条裁决，只派修成立阻塞，禁止不经裁决照单全收；未命中闭集项与 `Should fix` / `Optional` 一律降级为非阻塞，不搭车派修。**严禁擅自升级非阻塞项**：Reviewer 定级为 `Should fix` / `Optional` 的条目默认直接 `checkpoint.mjs defer add` 暂存；Coordinator（尤其在上下文压缩恢复后）除非能给出命中 `Must fix` 三项闭集的主路径反例，否则不升级为阻塞派修。**首轮跨波越界早收口**：首轮独审若暴露某阻塞必须提前建设下游票状态机或越出当前 `Scope boundaries`，先停下裁决是否收窄为 fail-fast 并延后下游票，不放任返修在越界实现上打补丁。**裁决后置的非阻塞项、过程优化点与暂缓决策，当场用 `checkpoint.mjs defer add` 暂存到父票（本地记入 `spec.md` / `wave-plan.md` 暂存区）**，保持核心波次聚焦提速并沉淀决策轨迹。
- **Spec 收官非阻塞整理规划**：整份 Spec 全部子票合入、全部阻塞关闭且末波 `P` 场景核销后，关闭父票前运行 `checkpoint.mjs defer list <父票>` 集中整理暂存清单，按 Ponytail 原则归类为「已自然解决」「直接丢弃（留裁决说明）」「沉淀规约/守卫（移交 `/retro`）」「合并新开 1 张低优先级附属清单票（如 `priority:low` + `needs-triage` / `ready-for-human`，不自动开工）」，经用户确认落地后再关闭父票。
- 同一根因进入第二次返修前，先按 [references/pre-design.md](references/pre-design.md#2-共享规则与同根二次返修) 核对业务规则正反例、全部消费入口与变化时点，合并反例交回原作者；仅在多次修复失败且跨票复杂时按需指派独立 Fixer。
- **审查/返修熔断**：自动独立审查上限固定为 **3 轮（首审 + 最多 2 轮增量复审）**。同一根因返修满 2 轮仍未关闭，或第 3 轮独审仍未通过（禁止自动进入第 3 次返修或派发第 4 轮）时，立即停止自动续派并向用户汇报未关闭阻塞、根因与复杂度代价，由用户裁决降级后置、简化为 fail-fast 或继续攻坚。
- **增量复审**：新只读会话对照上轮成立编号逐项核销关闭证据，并检查上审至当前差异及与主线改动的文件交集；若改动触及共享契约或大范围重写，切回全审。
- **机械 CI 返修收口**：修复提交默认走独立增量复审；仅当上轮独审已通过、且 `git diff <上次独审通过SHA>..HEAD` 全量增量仅含测试、文档或守卫配置（零生产代码变更）的机械 CI 失败，先合批同轮已知失败一次修复并核对 diff 与红绿证据后，方可由 Coordinator 直接放行或合批做一次轻量增量核销。

## 4. 上下文恢复与非阻塞暂存机制（执行快照 + 进度行 + 非阻塞暂存 + 恢复 Hook）

- **父票执行快照、Wave 进度表与非阻塞暂存脚本（[scripts/checkpoint.mjs](scripts/checkpoint.mjs)）**：零依赖通用脚本，自动识别当前仓库（可用 `--repo` 指定），兼容 `<!-- jsk-* -->` 与历史 `<!-- <repo>-* -->` 标记，自带 `revision` 乐观版本校验与写后回读，避免重写整条长评论或误覆盖人工编辑：

```sh
# 1) 只读脱敏恢复 9 行执行快照（省去重扫整条 Issue 历史评论）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs summary 1238
# 2) 按模板保存/增量更新字段（patch 默认只读预览，加 --apply 才写回）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs save 1238 new draft.md
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs patch 1238 REVISION '下一步=交独立复审' --apply
# 3) 仅更新 Wave 进度表目标单行（保护同号验收表与其余人工编辑）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs row --issue 1238 --wave 1 --status '施工中'
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs row --issue 1238 --wave 1 --status '施工中' --revision REV --apply
# 4) 过程非阻塞与优化项暂存（add 默认只读预览，首次创建传 --revision new --apply）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer list 1238
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer add 1238 --source 'W2 #1240 R6' --kind 'Should fix' --summary '清理过期夹具' --revision REV --apply
```

执行快照 9 个固定字段（每行一项）：`范围`、`约束`、`派工`、`候选`、`验收`、`审查`、`阻塞`、`裁决`、`下一步`。

- **会话绑定与压缩恢复 Hook（[scripts/hook.mjs](scripts/hook.mjs)）**：零依赖脚本，开工时可选绑定当前会话到具体票号（存在 `.git/jsk-sessions/<hash>` 的 1 行纯文本指针），收尾解绑；压缩或续接时自动在提醒中带上目标票号与分支（支持 Codex / agy / Pi，未绑定时自动退化为通用提醒，异常静默返回 `{}`）：

```sh
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs bind '#1238'
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs unbind
```

- **恢复检查清单**：触发压缩恢复 Hook 或换会话接手时，先核对三件事再改代码：① `AGENTS.md`、执行快照与当前 Wave 行；② 用户最新约束、暂停状态与停止点；③ `git status`、`git diff`、`gh pr list` 与 Orca 实际现场。
- Codex 全局 `~/.codex/hooks.json` 示例（挂在全局，避免 Orca 多 worktree 逐树重复审批；非 Git 目录或未装 `jsk-workflow-orca` 的仓库自动静默跳过）：

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "^(compact|resume)$",
        "hooks": [
          {
            "type": "command",
            "command": "root=\"$(git rev-parse --show-toplevel 2>/dev/null)\"; entry=\"$root/.agents/skills/jsk-workflow-orca/scripts/hook.mjs\"; if [ -n \"$root\" ] && [ -f \"$entry\" ]; then node \"$entry\"; fi",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```
