# jsk v0.1 · 单票可恢复

[开发计划](wave-plan.md) · [设计基线](../../docs/design.md#roadmap) · [Runtime 协议](../../docs/runtime.md#agent-contract)

## Problem Statement

Agent 换会话后可能记得要实现什么，却丢失已经否决的方案、用户要求的停止点和上一次写入的结果。开发 jsk 自身时，直接加载正在修改的脚本还可能让当前任务失去恢复入口。

## Solution

用固定版本的 `/jsk-swarm` 接手一张本地票，按项目原生方法工作。重要进展随流程操作保存。新会话先读原 Run，再核对约束、现场和授权。用独立项目验证候选，交还当前写权后，再让候选接手下一张真实票。

## User Stories

1. 给出单个 Markdown 文件，断网、无 Git、关闭 Hooks 时也能开始、报告和续接。
2. 给出 Matt 规格或 GitHub Issue，能解释哪些票可做、哪些仍在等待，以及判断依据。
3. 用户追加限制或暂停后，换会话仍能查到原文来源、当前角色和允许动作。
4. 两次接手或写入后丢失回执时，能区分已完成、仍在执行和需要核实的工作。
5. 已有项目能预览 Daily 或自选接入，复用 Matt setup 和上游锁。离线项目能从本地完整来源恢复。

## Implementation Decisions

- [单票协议](../../docs/runtime.md#checkpoint)采用 Node ESM、Node ≥ 22.20.0、内置 SQLite。脚本管理事实、版本与占用，Agent 判断语义、按项目规约执行并报告。
- 本计划采用 Matt 本地格式。项目验收人逐项核对后勾选，在 `## Comments` 记录“项目验收通过”、候选、验证依据和结论人。两项齐备后才解除依赖。缺项时保留待核实状态。该约定只适用于本计划。
- 项目接入以 `skills@1.11.0` 为兼容起点。上游负责安装与冻结恢复，项目以 `skills-lock.json` 为准。技能源和任务来源独立选择。

## Testing Decisions

本仓库用 `node --test` 从 CLI 验证行为。对中断与竞争，使用独立进程并回读实际库、文件与调用次数。对会话恢复，记录 Agent 实际找回的约束、遗漏和主动调用次数。按[故障矩阵](../../docs/runtime.md#tests)与[真实会话](../../docs/runtime.md#agent-tests)分别报告结果。

## Out of Scope

多人派工与协调权交接从 v0.2 开始。其余三个入口、Team、GitHub 写回和恢复 Hook 按[版本规划](../../docs/design.md#roadmap)交付。项目自行负责环境、测试、CI 和业务验收。

## Further Notes

首版放行需要同时看到故障演练、离线安装与恢复、真实开发换版记录。现有[机制实验](../../docs/audit.md#evidence)可用于构造输入。产品验收以实际 CLI 和 Skill 的表现为准。
