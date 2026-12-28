---
name: jsk-spec
description: 基于 Matt 的 to-spec / to-tickets 增强：产出带 P 场景的规格、纵向实现票，并在票面上补充 Wave 施工与六列进度表。
disable-model-invocation: true
---

# /jsk-spec

在 Matt 的 `to-spec` / `to-tickets` 之上补充多波（Wave）施工与进度约定。先读项目导航（`AGENTS.md` / `CLAUDE.md`）、任务约定（如 `docs/agents/issue-tracker.md`）、`GLOSSARY.md` 与相关 ADR，确定发布目标是本地 `.scratch/` 还是 GitHub Issues。只看方案时在对话展示；写入外部系统前先列出拟创建/更新的差量并取得用户确认。

## 1. 规格与纵向票

- **规格（Spec）**：写清目标、范围、已定决策、技术约束、排除项与验证方式，用稳定编号 `P01`、`P02`… 描述验收场景（前置条件、操作、可观察结果，覆盖权限、失败、重试与历史数据）。
- **按可验证行为拆票**：每票在一个新上下文内可独立演示或验证，贯穿行为所需各层，**不按文件数或 AC 数机械切分**（如格式升级按「兼容旧读 → 新写回读 → 清理旧态」安全顺序拆波）。做一次冷接手检查：新人只看票面能否定位真实入口、边界、直接依赖与验证命令。
- **纵向票格式**：每张票以 `# 01: 标题`（或 `T1` 稳定标识）起始，包含 `**What to build:**`、`**Scope boundaries:**`（止于何处与共享契约）、`**Blocked by:**`（直接前置编号或 `None`）、`**Status:**`（项目标签）、引用 `P` 编号的验收复选框与验证入口。
- 核对所有 `P` 场景均被覆盖、依赖图无环且无悬空引用。

## 2. 补充 Wave 施工与进度信息

单票直接省略 Wave。多票分波交付时，在父票/计划文档补充 **Wave 施工与交付计划**（GitHub 评论首行加 `<!-- <repo>-wave-plan -->`）：
- **施工表**：Wave、票号、直接依赖、并行项与共享写入整合顺序。**原生阻塞边只表达真实前置依赖，Wave 表达交付顺序，不加虚假依赖。**
- **验收与交付**：每波联验目标、每波一个 PR 及项目 CI/合并条件。
- **进度与证据**：在 `### 进度与证据` 下用锚点包住唯一六列表，后续只更新当前波次行，保留人工编辑：

```markdown
### 进度与证据

<!-- <repo>-wave-progress:start -->
| Wave | 状态 | 负责人 / 分支 / SHA | PR / 审查 / CI / 联验 | 合并提交 | 阻塞与下一步 |
| --- | --- | --- | --- | --- | --- |
| 1 | 待开始 | - | - | - | - |
<!-- <repo>-wave-progress:end -->
```

## 3. 写入目标与施工重规划

- **本地 Markdown**：按 Matt 约定写入 `.scratch/<feature>/spec.md`、`issues/01-<slug>.md` 及按需的 `wave-plan.md`。
- **GitHub Issues**：先用 `gh issue list --state all` 查重（含已关闭和未挂关系的票），经用户确认后用 `gh issue create/edit --body-file` 写入；工作树不留临时 `.scratch/` 文件。原生关系端点需传 `gh api` 查到的**数字 `.id`** 并用 `-F` 传整数（不要误传 Issue number）：

| 对象 | 端点（相对 `repos/<owner>/<repo>/issues/`） | 写入方式 |
| --- | --- | --- |
| 父子关系 | `<parent>/sub_issues` | `POST -F sub_issue_id=<child.id>` |
| 直接阻塞 | `<blocked>/dependencies/blocked_by` | `POST -F issue_id=<blocker.id>` |
| 计划评论 | `<parent>/comments` / `comments/<id>` | `POST` 新建 / `PATCH` 更新 |

- **施工中重规划**：任何角色发现假设失效均可提请重排；同波顺序、换人与复验范围由 Coordinator 裁决，产品语义、公开契约、增减范围或停止点交用户决定。
- **交接新会话**：发布并回读实际票号与关系后，给出一段可复制的启动指令（含父票号、Wave 计划链接、当前约束与停止点）：

```text
/jsk-workflow-orca #<父票>，计划见 <Wave 评论链接>。<本波范围、执行角色、约束与停止点>。
```
