# agent-kit — Agent Kickstart

一套面向真实工程的 **Agent Kickstart**：组合 **Orca**、**Matt skills**、**Ponytail** 与常用提效工具（`rtk`、`codegraph`、各类 MCP、`insighter-for-orca`），并在之上沉淀极薄、持续演进的 **jsk**（基于 Matt 工作流的定制增强：薄 Skill + 可选恢复 Hook + 确有确定性收益的小脚本）。

**原则：少即是多。不和 Matt 冲突，想用原版就用原版，想用定制版就用 `jsk`；宁可少做、不做，也不写没有真实收益的设计和代码。**

## 推荐研发闭环

```text
项目初始化        Matt 的 /setup-matt-pocock-skills（+ 按需启用下方工具链）
   ↓
需求讨论与审视     Matt 的 /grill-me  →  /ponytail 审视设计与实现
   ↓
开票与 Wave 规划  /jsk-spec（二次封装 Matt triage / to-spec / to-tickets + 完整 Wave 施工计划）
   ↓
多 Agent 执行     /jsk-workflow-orca（Orca + 角色机制 + 恢复 Hook + 三轴/增量独审 + 非阻塞暂存）
   ↓
PR 交付           /jsk-pr（纯交付层：封装 Matt pr + 变更分布 + 首败/重试/审查状态证据 + 严守停止点）
   ↓
收官与复盘沉淀     Spec 收官整理暂存非阻塞项（决定丢弃/沉淀/低优先级清单票）→ /jsk-retro（量化评分 + Matt /retro + orca-insighter）
                  ├─ 通用、可机械化、确定性的经验 → 持续迭代回 jsk
                  └─ 特定、领域内的经验           → 沉淀到项目内（AGENTS.md / docs/agents/）
   ↓
按需清理工作区     /jsk-tidy-workspace（只读盘点 worktree、Docker 临时栈与大目录，分级确认后清理）
```

## Kickstart 工具链

全部走各自上游安装与更新，不自造包管理器：

| 层次 | 工具 | 职责 |
|---|---|---|
| 宿主与编排 | **Orca** | worktree 隔离、多 Agent 调度、终端与嵌入式浏览器 |
| 工程方法论 | **Matt skills**（`npx skills@latest add mattpocock/skills`） | `setup-matt-pocock-skills`、`grill-me`、`tdd`、`codebase-design`、`diagnosing-bugs`、`retro` 等 |
| 防膨胀纪律 | **Ponytail** | 审视需求、设计与实现，砍掉多余复杂度 |
| 效率与复盘 | **rtk** / **codegraph** / **MCP** / **insighter-for-orca** | 压缩输出、代码图谱探索、文档检索与 Orca 会话复盘 |
| 实战增强层 | **jsk（本仓库）**（`npx skills@latest add lyousan/agent-kit`） | `/jsk-spec`、`/jsk-workflow-orca`、`/jsk-pr`、`/jsk-retro`、`/jsk-tidy-workspace` 与确定性小脚本 |

## 本仓库内容

```text
skills/
├── jsk-spec/
│   └── SKILL.md                         # 二次封装 Matt triage/to-spec/to-tickets：碰撞门禁、单一事实源与 Wave 计划
├── jsk-workflow-orca/
│   ├── SKILL.md                         # 基于 Orca 的执行流：纯调度器、压缩前交接、重波预审与 Retro-to-Guard
│   ├── references/pre-design.md         # 异常时序矩阵、Wave Invariants Contract 与 Round 1 同类扫雷
│   ├── references/roles/                # Coordinator / Implementer / Reviewer / Fixer 通用指引
│   └── scripts/
│       ├── checkpoint.mjs               # 零依赖脚本：单次 1-call 恢复快照/活跃 Wave 行、自动 bind 与 defer resolve 闭环
│       └── hook.mjs                     # 零依赖脚本：共享 common-dir 会话绑定、游标恢复、Coordinator 硬护栏、handoff 自动交接与 doctor 自检
├── jsk-pr/
│   ├── SKILL.md                         # 二次封装 Matt pr：纯交付边界、变更分布、证据折叠与 merge-gate 门禁
│   └── scripts/
│       ├── diff-summary.mjs             # 零依赖脚本：PR 变更分布（类型+目录）与增量复审交集现场
│       └── merge-gate.mjs               # 零依赖脚本：合并门禁与 --watch 阻塞盯梢（零 base 漂移、双父合并树、全检查绿灯）
├── jsk-retro/
│   ├── SKILL.md                         # v2 工程复盘：先清单选范围、统一算分出 JSON/Markdown/离线 HTML、定向语义复算与退出码
│   ├── references/rubric.md             # v2.0.0 评分契约：五维十项、共同样本与 M09 区间、代理工时敏感性、9 阶段与 Ledger v2 隔离
│   └── scripts/
│       ├── score-engine.mjs             # 零依赖唯一评分引擎（v2.0.0）：scoreDeliveries、代理工时与敏感性、时间轴切分、并发峰值与报告渲染
│       ├── eval-flow.mjs                # 零依赖只读采集器：请求级去重切窗、--list-scope、--annotations、--html、三树与版本证据、Ledger v2 原子写
│       └── render-html.mjs              # 零依赖离线交互 HTML 生成器：内联唯一评分公式、5 Tab、范围筛选、时间轴下钻与 XSS 安全转义
└── jsk-tidy-workspace/
    ├── SKILL.md                         # 工作区分级清理与验收
    ├── references/machine-disk-macos.md # macOS 整机磁盘专项巡检
    └── scripts/audit-workspace.mjs      # 零依赖只读盘点 worktree、Docker 与临时目录
```

## 安装与验证

在目标项目根目录安装（需要 Node.js >= 22.20.0，零外部 npm 依赖）：

```sh
npx skills@latest add lyousan/agent-kit
```

可选的 Codex / agy / Pi 压缩恢复 Hook 配置见 [jsk-workflow-orca/SKILL.md](skills/jsk-workflow-orca/SKILL.md#4-上下文恢复与非阻塞暂存机制)。

源码仓本地测试：

```sh
node --test
```
