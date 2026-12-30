---
name: jsk-spec
description: 基于 Matt 的 triage / to-spec / to-tickets 二次封装：串联前置分诊、P 场景规格、纵向拆票、完整 Wave 施工计划与非阻塞收官闭环。
disable-model-invocation: true
---

# /jsk-spec

组合封装 Matt 的 `triage`、`to-spec`、`to-tickets`，并叠加多波（Wave）施工计划与收官闭环，不重复抄写上游模板。

动手前依次确认三件事：
1. 读取项目导航（`AGENTS.md` / `CLAUDE.md`）、任务与标签约定（如 `docs/agents/issue-tracker.md`、`docs/agents/triage-labels.md`）、`GLOSSARY.md` 与相关 ADR。
2. 按本次分支直接读取已安装的 Matt 技能原文（优先 `.agents/skills/{triage,to-spec,to-tickets}/SKILL.md`，未安装回退 `~/.agents/skills/{triage,to-spec,to-tickets}/SKILL.md`；因上游均为 `disable-model-invocation: true`，直接 `read` 文件而非等待模型自动触发）。均缺失时提示用户通过 `npx skills@latest add mattpocock/skills` 或 `/setup-matt-pocock-skills` 安装，仍可按下方最小契约继续。
3. 确定写入目标是本地 `.scratch/` 还是 GitHub Issues；只看方案时在对话展示，写外部系统前先列出拟创建/更新的差量并获用户确认。

## 1. 前置分诊（复用 Matt `triage`）

从已有 Issue / PR 切入、重审旧方案，或整理 Spec 收官非阻塞项时，先按 Matt `triage` 走完分诊：
- **三项核查**：按领域概念查重/核实既有实现、查 `.out-of-scope/*.md` 历史拒收记录、验证现状或复现问题。
- **通用路线图碰撞门禁**：拟建方案引入单消费者硬编码 ID、专用路由/枚举或特殊绕过路径前，先查仓内 open 的 `type:spec` / roadmap / ADR；若撞车，立即停下交用户二选一（提前建通用原语 vs 明确批准带清理触发器的临时方案）。
- **分类与状态标签**：套用项目映射后的 Matt 角色（分类：`bug` / `enhancement`；状态：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`），按项目约定叠加 `type:*` / `domain:*` / `priority:*`。
- **分流口径**：边界与验收已定且可由 Agent 独立完成的票标 `ready-for-agent`；含待决问题或待核假设的候选波次标 `needs-info` / `needs-triage`；需人工决策、外部权限或线上实操的票标 `ready-for-human`；拒收需求写 `.out-of-scope/` 后标 `wontfix` 关闭。`ready-for-human` 运维/内容票与纯诊断实验票在 Issue 内留取证与裁决，不硬凑空 PR。

## 2. 规格与纵向拆票（复用 Matt `to-spec` + `to-tickets`）

- **规格（基于 `to-spec`）**：先与用户对齐最高测试接缝（test seams），沿用 Matt 规格模板（避免过时文件路径与大段实现代码）；叠加稳定编号 `P01`、`P02`… 验收场景（写明前置条件、操作与可观察结果，覆盖权限、失败、重试与历史数据）。
- **纵向票（基于 `to-tickets`）**：先识别预重构机会，按可独立演示或验证的 tracer-bullet 纵向切片拆票（单票适配单次干净上下文；宽重构改用 expand–contract）；发布前向用户核对粒度与真实阻塞边。叠加 `jsk` 增强：
  - 票面补充 `**Scope boundaries:**`（止于何处与共享契约）；
  - 验收复选框逐条引用 `P` 编号与验证入口；
  - 完成冷接手自检（新人仅凭票面即可定位真实入口、边界、直接依赖与验证命令），并核对全部 `P` 场景均被覆盖、依赖图无环且无悬空引用。

## 3. 完整 Wave 施工与交付计划

单票直接省略 Wave；多票分波交付时必含以下完整结构（GitHub 父票评论首行 `<!-- jsk-wave-plan -->`，兼容 `<!-- <repo>-wave-plan -->`；本地写 `.scratch/<feature>/wave-plan.md`）：

- **拆波规模护栏**：默认每波 1 张核心子票，产出 1 个独立 PR。以下任一条件成立即独占单波：数据库 Schema 迁移、多入口并发事务、公开可见性或权限契约变更、**预估改动 >1,500 LOC**，或**同票兼有复杂事务与多视口 UI 验收**。其余强内聚、无共享核心写入冲突的小票可合并 2–3 张。原生阻塞边只表达真实前置依赖，Wave 表达交付顺序。
- **GitHub Issue 严格单一事实源**：父票与子票正文只放**不可变规格与 `P` 场景**，严禁在父票正文、5 列施工表与子票正文重复手写可变审批/进度文字；实时状态唯一归口为 GitHub 原生标签/子票开闭状态 + `checkpoint.mjs` 6 列进度表与 9 行快照。
- **波次分级**：明确区分「已批准施工 Wave」与「候选 / 待定 Wave」；未核实假设或待裁决的波次写明进入条件并保持 `needs-info` / `needs-triage`。

完整计划包含 5 项：
1. **基线、前提与重审声明**：基线分支 / SHA 与关键约束；重审或重规划时注明旧候选、旧 PR 仅作历史归档，新波从主线重新取证。
2. **施工顺序与并行表（5 列）**：

```markdown
| Wave | 子票与交付目标 | 直接依赖 | 并行边界、共享写入与整合人 | 联验（P 编号）与进入条件 |
| --- | --- | --- | --- | --- |
| 1 | #N 行为目标 | None | 单人串行 / 共享文件整合人 | P01–P03；已批准可开工 |
```

3. **风险、升级红线与人工边界（按需）**：跨波共享契约、禁止静默扩面的红线（触及通用核心逻辑先回父票裁决）以及线上 / 人工操作边界（`ready-for-human`）。
4. **验收、交付与收官闭环**：每波一个 PR、干净候选预检、三轴独审、当波联验、项目 CI 门禁与停止点授权。**全部子票与阻塞合入后，逐项核销全部 `P` 场景，并用 `checkpoint.mjs defer list` + `defer resolve` 集中整理核销暂存的过程非阻塞项与优化点，经用户裁决丢弃、沉淀文档或合并新开 1 张低优先级附属清单票后再关闭父票。**
5. **进度与证据（唯一六列锚点表）**：后续仅用 `checkpoint.mjs row` 更新当前波次行，保留表外人工编辑：

```markdown
### 进度与证据

<!-- jsk-wave-progress:start -->
| Wave | 状态 | 负责人 / 分支 / SHA | PR / 审查 / CI / 联验 | 合并提交 | 阻塞与下一步 |
| --- | --- | --- | --- | --- | --- |
| 1 | 待开始 | - | - | - | - |
<!-- jsk-wave-progress:end -->
```

## 4. 发布、施工重规划与交接

- **本地 Markdown**：按 Matt 约定写入 `.scratch/<feature>/spec.md`、`issues/<NN>-<slug>.md` 与按需的 `wave-plan.md`。
- **GitHub Issues**：先用 `gh issue list --state all` 查重（含已关闭与未挂关系票），经用户确认后**按依赖顺序（阻塞方优先）**用 `gh issue create/edit --body-file` 发布并按 §1 打上 triage 标签；工作树不留临时 `.scratch/` 文件。原生关系端点需传 `gh api` 查到的**数字 `.id`** 并用 `-F` 传整数：

| 对象 | 端点（相对 `repos/<owner>/<repo>/issues/`） | 写入方式 |
| --- | --- | --- |
| 父子关系 | `<parent>/sub_issues` | `POST -F sub_issue_id=<child.id>` |
| 直接阻塞 | `<blocked>/dependencies/blocked_by` | `POST -F issue_id=<blocker.id>` |
| 计划评论 | `<parent>/comments` / `comments/<id>` | `POST` 新建 / `PATCH` 更新 |

- **施工中重规划**：任何角色发现假设失效均可提请重排；同波顺序、换人与复验范围由 Coordinator 裁决，产品语义、公开契约、增减范围或停止点交用户决定。
- **交接新会话**：回读实际票号、标签、原生关系与计划评论链接后，给出可复制的启动指令：

```text
/jsk-workflow-orca #<父票>，计划见 <Wave 评论链接>。<本波范围、执行角色、约束与停止点>。
```
