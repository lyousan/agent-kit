---
name: jsk-workflow-orca
description: 基于 Orca 与角色机制的多 Agent 执行工作流：停止点纪律、上下文恢复 Hook、三轴独立审查与增量复审。
disable-model-invocation: true
---

# /jsk-workflow-orca

基于 **Orca**（`orca-cli` / `orchestration`）与 Matt / Ponytail 工程实践的执行层工作流。规划用 `/grill-me` + `/ponytail` + `/jsk-spec`，交付用 `/jsk-pr`，复盘用 `/retro` + `insighter-for-orca`。

## 1. 角色机制

按当前职责读取随包角色指引，并优先叠加项目补充（先看 `AGENTS.md` 中的角色链接，缺省读 `docs/agents/<role>.md`）：

- **Coordinator（协调）**：[references/roles/coordinator.md](references/roles/coordinator.md)
- **Implementer（实施）**：[references/roles/implementer.md](references/roles/implementer.md)
- **Reviewer（独审）**：[references/roles/reviewer.md](references/roles/reviewer.md)
- **Fixer（返修）**：[references/roles/fixer.md](references/roles/fixer.md)

单票由一个 Agent 直接实施；需要分工时由 Coordinator 通过 Orca 在独立 worktree 启动 Worker，并在派工说明中写清原票、验收、约束、角色与停止点。不同 worktree 允许修改重叠路径，合并冲突由整合者按实际改动处理。

## 2. 执行与停止点纪律

- 动手前先读 `AGENTS.md`、任务原文（`.scratch/` 或 `gh issue view` 含最新 Wave 评论）与 `git status`。
- 严守**用户停止点**（如「仅做 Wave 1」「止于 PR 等确认」），到达即停并汇报已完成项、候选、验证依据与未验项。
- 收到暂停或停手指令立刻停止写入，并在任务评论或协调渠道同步；未经用户明确授权绝不自行恢复或扩大范围。

## 3. 三轴独立审查与增量复审

- 实施者、修复者或冲突改写者不终审自己的候选。独审须由全新只读会话（或通过 Orca 启动的独立只读 Reviewer）执行，仅传入需求/验收、项目规约、客观验证结果与 `git diff`，隔离实现聊天与自评。
- 按 [references/roles/reviewer.md](references/roles/reviewer.md) 从 **Spec**、**Standards**、**Ponytail View** 三轴输出带稳定编号（`R1`、`R2`）、故障依据与最小关闭条件的报告。
- Coordinator 逐项裁决 `Must fix`，只将成立的阻塞交由 Fixer 修复；非阻塞项（`Should fix` / `Optional`）不阻塞推进。
- **增量复审**：新只读会话对照上轮已成立编号，逐项核销关闭证据或以原编号继续报阻塞；同一问题反复出现时先排查共同根因；若修复涉及共享契约或大范围重写，直接切回全审。

## 4. 上下文恢复机制

- 发生压缩、中断或换会话接手时，先停下来核对三件事再动手：
  1. 重读 `AGENTS.md`、原任务/Issue 与最新评论（含 Wave 进度表）；
  2. 核对用户最新约束、否决项、暂停状态与停止点；
  3. 用 `git status`、`git diff`、`gh pr list` 及 Orca 现场确认真实状态，不凭记忆假设前序操作成功。
- **可选压缩恢复 Hook**：随包提供零依赖无状态脚本 [scripts/hook.mjs](scripts/hook.mjs)（支持 Codex `SessionStart(compact|resume)`、agy `SessionStart`/`PreInvocation`、Pi `compact`/`resume`，出错静默返回 `{}`）。Codex 项目可在主工作区 `.codex/hooks.json` 配置：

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
