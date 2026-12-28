---
name: jsk-workflow-orca
description: 基于 Orca 与角色机制的多 Agent 执行工作流：派工预设计、停止点纪律、父票执行快照与恢复 Hook、三轴独立审查与增量复审。
disable-model-invocation: true
---

# /jsk-workflow-orca

基于 **Orca**（`orca-cli` / `orchestration`）与 Matt / Ponytail 工程实践的执行层工作流。规划用 `/grill-me` + `/ponytail` + `/jsk-spec`，交付用 `/jsk-pr`，复盘用 `/retro` + `insighter-for-orca`。

## 1. 角色机制与 Orca 派工

按当前职责读取随包角色指引，并优先叠加项目补充（先看 `AGENTS.md` 中的角色链接，缺省读 `docs/agents/<role>.md`）：

- **Coordinator（协调）**：[references/roles/coordinator.md](references/roles/coordinator.md)
- **Implementer（实施）**：[references/roles/implementer.md](references/roles/implementer.md)
- **Reviewer（独审）**：[references/roles/reviewer.md](references/roles/reviewer.md)
- **Fixer（返修）**：[references/roles/fixer.md](references/roles/fixer.md)

多分支写入、数据库加外部副作用或跨票并行对接时，派工前按需参考 [references/pre-design.md](references/pre-design.md)（轻量异常时序矩阵、早验真实依赖、注入命中断言与并行样例）。

使用 Orca 分工时：
- 先用 `orca agent installed --json` 核对真实执行端名（如 `antigravity`、`codex`）；用户指定的执行端不可用时先说明卡点，不擅自替换。
- 并行写入用独立 worktree，派工写清原票、验收、角色补充、约束与停止点；不同 worktree 允许改动重叠路径并由整合者处理冲突，但返修按问题编号与共享核心文件归口，不把同一编号或同一核心文件拆给多个并行 worktree。
- Reviewer 必须使用全新只读上下文（即使与 Fixer 同用同一执行端也分开派，优先选与主要实现者不同的模型）。
- 派工后结束当前回合，等待 Orca 推送 `worker_done` / `ask` 自动唤醒；仅在异常超时或恢复时用 `orca orchestration task-list --json --full` 与 `worker-show` 核对实时状态。
- **会话保鲜**：每张新子票新开干净 worker，不跨子票 `followUp`；同票返修沿原 `dispatch:<id>` 最多续派 2 轮，超限或已知压缩后优先改派新会话（传原票、约束、停止点、基线 SHA、成立编号、关闭条件与复现命令，不带旧聊天）。

## 2. 执行与停止点纪律

- 动手前先读 `AGENTS.md`、原票与最新 Wave 评论（优先读短执行快照与当前波次行，避免重扫整条长讨论）、各状态关联 PR（`gh pr list --state all`）与 `git status`。
- 严守**用户停止点**（如「仅做 Wave 1」「止于 PR 等确认」），到达即停并汇报已完成项、候选、验证依据与未验项。
- 收到暂停或停手指令立刻停写并同步状态；未经用户明确授权绝不自行恢复或扩大范围。

## 3. 三轴独立审查与增量复审

- 实施者、修复者或冲突改写者不终审自己的候选。独审按 [references/roles/reviewer.md](references/roles/reviewer.md) 在全新只读会话执行，仅传需求/验收、项目规约、客观验证结果与固定 `git diff`，隔离实现聊天与自评。
- Coordinator 逐项裁决 `Must fix`，只派修成立阻塞；`Should fix` / `Optional` 默认后置，不搭车派修。
- 同一根因进入第二次返修前，先按 [references/pre-design.md](references/pre-design.md#2-共享规则与同根二次返修) 核对业务规则正反例、全部消费入口与变化时点，合并反例交回原作者；仅在多次修复失败且跨票复杂时按需指派独立 Fixer。
- **审查/返修熔断**：同一根因返修 2 轮仍未关闭，或单波累计独立审查 ≥ 3 轮时，停止自动续派并向用户汇报阻塞与复杂度代价，由用户裁决简化为 fail-fast、缩窄范围或继续攻坚。
- **增量复审**：新只读会话对照上轮成立编号逐项核销关闭证据，并检查上审至当前差异及与主线改动的文件交集；若改动触及共享契约或大范围重写，切回全审。
- **机械 CI 返修收口**：修复提交默认走独立增量复审；仅当上轮独审已通过、且 `git diff <上次独审通过SHA>..HEAD` 全量增量仅含测试、文档或守卫配置（零生产代码变更）的机械 CI 失败，先合批同轮已知失败一次修复并核对 diff 与红绿证据后，方可由 Coordinator 直接放行或合批做一次轻量增量核销。

## 4. 上下文恢复机制（执行快照 + 进度行脚本 + 恢复 Hook）

- **父票执行快照与 Wave 进度表脚本（[scripts/checkpoint.mjs](scripts/checkpoint.mjs)）**：零依赖通用脚本，自动识别当前仓库（可用 `--repo` 指定），兼容 `<!-- jsk-* -->` 与历史 `<!-- <repo>-* -->` 标记，自带 `revision` 乐观版本校验与写后回读，避免重写整条长评论或误覆盖人工编辑：

```sh
# 1) 只读脱敏恢复 9 行执行快照（省去重扫整条 Issue 历史评论）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs summary 1238
# 2) 按模板保存/增量更新字段（patch 默认只读预览，加 --apply 才写回）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs save 1238 new draft.md
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs patch 1238 REVISION '下一步=交独立复审' --apply
# 3) 仅更新 Wave 进度表目标单行（保护同号验收表与其余人工编辑）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs row --issue 1238 --wave 1 --status '施工中'
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs row --issue 1238 --wave 1 --status '施工中' --revision REV --apply
```

执行快照 9 个固定字段（每行一项）：`范围`、`约束`、`派工`、`候选`、`验收`、`审查`、`阻塞`、`裁决`、`下一步`。

- **会话绑定与压缩恢复 Hook（[scripts/hook.mjs](scripts/hook.mjs)）**：零依赖脚本，开工时可选绑定当前会话到具体票号（存在 `.git/jsk-sessions/<hash>` 的 1 行纯文本指针），收尾解绑；压缩或续接时自动在提醒中带上目标票号与分支（支持 Codex / agy / Pi，未绑定时自动退化为通用提醒，异常静默返回 `{}`）：

```sh
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs bind '#1238'
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs unbind
```

- **恢复检查清单**：触发压缩恢复 Hook 或换会话接手时，先核对三件事再改代码：① `AGENTS.md`、执行快照与当前 Wave 行；② 用户最新约束、暂停状态与停止点；③ `git status`、`git diff`、`gh pr list` 与 Orca 实际现场。
- Codex 主工作区 `.codex/hooks.json` 示例：

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "^(compact|resume)$",
        "hooks": [
          {
            "type": "command",
            "command": "entry=\"$(git rev-parse --show-toplevel)/.agents/skills/jsk-workflow-orca/scripts/hook.mjs\"; if [ -f \"$entry\" ]; then node \"$entry\"; fi",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```
