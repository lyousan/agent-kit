---
name: jsk-spec
description: 基于 Matt 的 to-spec / to-tickets 增强：产出带 P 场景的规格、纵向实现票，并在票面上补充 Wave 施工与六列进度表。
disable-model-invocation: true
---

# /jsk-spec

在 Matt 的 `to-spec` / `to-tickets` 之上补充多波（Wave）施工与进度约定。先读项目导航（`AGENTS.md` / `CLAUDE.md`）与任务约定（如 `docs/agents/issue-tracker.md`），确定发布目标是本地 `.scratch/` 还是 GitHub Issues。只看方案时在对话展示；写入外部系统前先列出拟创建/更新的内容并取得用户确认。

## 1. 规格与纵向票

- **规格（Spec）**：写清目标、范围、已定决策、排除项与验证方式，用 `P01`、`P02` 等编号描述可验收场景（前提、动作、结果）。
- **纵向票（Ticket）**：每张票以 `# 01: 标题` 起始，包含：
  - `**What to build:**` 一句话交付目标
  - `**Blocked by:**` 直接前置编号（逗号分隔）或 `None`
  - `**Status:**` 项目约定的分流标签（如 `ready-for-agent`）
  - 验收复选框：逐条引用 `P` 编号，写清验证入口与预期结果
- 核对所有 `P` 场景均被实现票覆盖，且依赖图无循环、无悬空引用。

## 2. 补充 Wave 施工与进度信息

单票直接省略 Wave；多票需要分波交付时，补充简短 Wave 计划（波次顺序、并行边界、共享文件整合人、每波一个 PR 与 CI 准入），并在 `### 进度与证据` 下维护六列表：

```markdown
### 进度与证据

| Wave | 状态 | 负责人 / 分支 / SHA | PR / 审查 / CI / 联验 | 合并提交 | 阻塞与下一步 |
| --- | --- | --- | --- | --- | --- |
| 1 | 待开始 | - | - | - | - |
```

## 3. 写入目标

- **本地 Markdown**：按 Matt 约定写入 `.scratch/<feature>/spec.md`、`issues/01-<slug>.md` 及按需的 `wave-plan.md`。
- **GitHub Issues**：先用 `gh issue list` 查重（避免重复创建或漏挂已有旧票），经用户确认后直接用 `gh` 创建/更新父票、子票、原生父子关系、阻塞关系与 Wave 计划评论；工作树不留临时 `.scratch/` 文件。完成后回读实际票号与链接。
