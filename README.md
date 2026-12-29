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
收官与复盘沉淀     Spec 收官整理暂存非阻塞项（决定丢弃/沉淀/低优先级清单票）→ Matt /retro + insighter-for-orca
                  ├─ 通用、可机械化、确定性的经验 → 持续迭代回 jsk
                  └─ 特定、领域内的经验           → 沉淀到项目内（AGENTS.md / docs/agents/）
```

## Kickstart 工具链

全部走各自上游安装与更新，不自造包管理器：

| 层次 | 工具 | 职责 |
|---|---|---|
| 宿主与编排 | **Orca** | worktree 隔离、多 Agent 调度、终端与嵌入式浏览器 |
| 工程方法论 | **Matt skills**（`npx skills@latest add mattpocock/skills`） | `setup-matt-pocock-skills`、`grill-me`、`tdd`、`codebase-design`、`diagnosing-bugs`、`retro` 等 |
| 防膨胀纪律 | **Ponytail** | 审视需求、设计与实现，砍掉多余复杂度 |
| 效率与复盘 | **rtk** / **codegraph** / **MCP** / **insighter-for-orca** | 压缩输出、代码图谱探索、文档检索与 Orca 会话复盘 |
| 实战增强层 | **jsk（本仓库）**（`npx skills@latest add lyousan/agent-kit`） | `/jsk-spec`、`/jsk-workflow-orca`、`/jsk-pr` 与确定性小脚本 |

## 本仓库内容

```text
skills/
├── jsk-spec/
│   └── SKILL.md                         # 二次封装 Matt triage/to-spec/to-tickets，补齐完整 Wave 施工计划
├── jsk-workflow-orca/
│   ├── SKILL.md                         # 基于 Orca 的执行流：规模护栏、事件等待、独审与非阻塞收官闭环
│   ├── references/pre-design.md         # 派工前异常时序矩阵、持锁重判、注入断言与共享规则全入口核对
│   ├── references/roles/                # Coordinator / Implementer / Reviewer / Fixer 通用指引
│   └── scripts/
│       ├── checkpoint.mjs               # 零依赖脚本：9 行执行快照、Wave 进度表更新与非阻塞项暂存
│       └── hook.mjs                     # 零依赖脚本：会话票号绑定与 Codex / agy / Pi 压缩恢复 Hook
└── jsk-pr/
    ├── SKILL.md                         # 二次封装 Matt pr：变更分布、首败/重试证据、停止点与合并护栏
    └── scripts/diff-summary.mjs         # 零依赖脚本：PR 变更分布（类型+目录）与增量复审交集现场
```

## 安装与验证

在目标项目根目录安装（需要 Node.js >= 22.20.0，零外部 npm 依赖）：

```sh
npx skills@latest add lyousan/agent-kit
```

可选的 Codex / agy / Pi 压缩恢复 Hook 配置见 [jsk-workflow-orca/SKILL.md](skills/jsk-workflow-orca/SKILL.md#4-上下文恢复机制)。

源码仓本地测试：

```sh
node --test
```
