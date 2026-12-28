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
- 并行写入用独立 worktree，派工写清原票、验收、角色补充、约束与停止点；不同 worktree 允许改动重叠路径，合并冲突由整合者按实际改动处理。
- Reviewer 必须使用全新只读上下文（即使与 Fixer 同用同一执行端也分开派，优先选与主要实现者不同的模型）。
- 唤醒或恢复时用 `orca orchestration task-list --json --full` 与 `worker-show` 核对实时状态，返修优先沿原 `dispatch:<id>` 续派原作者。

## 2. 执行与停止点纪律

- 动手前先读 `AGENTS.md`、原票与最新 Wave 评论（优先读短执行快照与当前波次行，避免重扫整条长讨论）、各状态关联 PR（`gh pr list --state all`）与 `git status`。
- 严守**用户停止点**（如「仅做 Wave 1」「止于 PR 等确认」），到达即停并汇报已完成项、候选、验证依据与未验项。
- 收到暂停或停手指令立刻停写并同步状态；未经用户明确授权绝不自行恢复或扩大范围。

## 3. 三轴独立审查与增量复审

- 实施者、修复者或冲突改写者不终审自己的候选。独审按 [references/roles/reviewer.md](references/roles/reviewer.md) 在全新只读会话执行，仅传需求/验收、项目规约、客观验证结果与固定 `git diff`，隔离实现聊天与自评。
- Coordinator 逐项裁决 `Must fix`，只派修成立阻塞；`Should fix` / `Optional` 默认后置，不搭车派修。
- 同一根因进入第二次返修前，先按 [references/pre-design.md](references/pre-design.md#2-共享规则与同根二次返修) 核对业务规则正反例、全部消费入口与变化时点，合并反例交回原作者；仅在多次修复失败且跨票复杂时按需指派独立 Fixer。
- **增量复审**：新只读会话对照上轮成立编号逐项核销关闭证据，并检查上审至当前差异及与主线改动的文件交集；若改动触及共享契约或大范围重写，切回全审。

## 4. 上下文恢复机制（执行快照 + 无状态 Hook）

- **父票短执行快照（长任务/GitHub 协作推荐）**：Coordinator 可在父票维护唯一一条 `<!-- <repo>-implement -->` 评论，仅在阶段、约束、派工、候选、裁决变化时更新以下 9 行短摘要，恢复时直接读它与当前波次行即可找回全貌：

```markdown
<!-- <repo>-implement -->
- 范围：计划链接、Wave、子票、阶段、停止点
- 约束：用户有效指令、范围边界与来源
- 派工：执行端、角色、在途任务/回执、分支与工作树
- 候选：基线、上一审 SHA、当前 SHA/tree、PR
- 验收：P/AC、已验与待验、预检与 CI 链接
- 审查：轮次、模式、结论与报告摘要
- 阻塞：稳定编号、证据、归属、关闭条件
- 裁决：已关闭或后置事项与依据
- 下一步：待执行或待确认动作
```

- **恢复检查清单**：触发压缩恢复 Hook 或换会话接手时，先核对三件事再改代码：① `AGENTS.md`、执行快照与当前 Wave 行；② 用户最新约束、暂停状态与停止点；③ `git status`、`git diff`、`gh pr list` 与 Orca 实际现场。
- **可选压缩恢复 Hook**：随包提供零依赖无状态脚本 [scripts/hook.mjs](scripts/hook.mjs)（支持 Codex `SessionStart(compact|resume)`、agy `SessionStart`/`PreInvocation`、Pi `compact`/`resume`，出错静默返回 `{}`）。Codex 主工作区 `.codex/hooks.json` 示例：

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
