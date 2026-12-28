---
name: jsk-setup
description: 用户显式请求时，引导项目接入 jsk 工作流、安装指定技能、启用或切回 Codex 恢复 Hook。支持只看差异和中断后继续接入。
disable-model-invocation: true
---

# /jsk-setup

CLI 0.3.2 · Node ≥ 22.20.0 · 按用户选择引导接入。先说明计划和实际影响，只询问会改变结果且无法从项目确定的事项。

## 看现场

从目标项目根运行同版 `node .agents/skills/jsk-swarm/jsk.mjs`（下称 jsk）。其他安装位置用同版入口绝对路径。若仅装了 setup，先说明所缺入口和原安装来源，按用户选择补齐 jsk-swarm。

先单独读 `jsk status --json`。在途任务沿原固定版核实。用 `jsk context --json`、`jsk doctor --offline --json` 核对项目根、导航、rules.documents 原文、Tracker、锁、实际加载路径和本地定制。新工作树核对主仓、角色和项目基线。遇到同名副本、摘要差异或旧流程冲突先展示来源和差异。

遇到 CLI_VERSION 时，列出 doctor 中各入口的 resolved、cli.required、运行版和锁定来源。先核对 MODIFIED 和在途 Run，保存手改。按原来源重跑上游更新，或在干净副本用原锁执行 `npx skills@latest install --frozen-lockfile`。新开会话复查实际入口。

## 按目标预览

- 接入项目用 `jsk init --workflow --offline --dry-run --json`，复用 Matt 和已有任务约定。新项目可选本地 Markdown 或 `--tracker github --repo owner/repo`。
- 单项用 `--skill NAME`，Daily、Team 和忽略规则按用户选择加入。查看[安装与诊断](../jsk-swarm/references/commands.md#接入重试和诊断)或[冻结恢复](../jsk-swarm/references/commands.md#冻结恢复)。说明上游安装器、可能的下载、来源与落盘位置，离线使用本地材料。按锁恢复前核对修改项，旧锁迁移在副本预演。
- Codex 可选恢复提示。核对 doctor 的 hooks、主工作区和 /hooks 实际来源。展示影响的工作树、原入口和切回方法，保留无关 Hook。用 `jsk init --hooks codex --dry-run --json` 预览，切回用 remove-codex。切换前交还相关写权。核实 agy、Pi 时沿用宿主已有配置。

## 替换已有工作流

安装和 Hook 就绪后仍要核对新任务从哪里开始。沿项目导航、角色、Tracker 和派工模板走一遍，找出会把 Agent 带回旧流程的指令。把下面的项目改动与 CLI 预览一起交给用户确认。

- 在原位替换入口。新工作树先按项目锁恢复技能，再用 /jsk-setup 核对。规划用 /jsk-spec，派工、接手和恢复用 /jsk-swarm，独审用 /jsk-review，交付用 /jsk-pr。缺失的入口列为待补。
- 通用协调、实施和返修随 jsk-swarm 提供，独审用 jsk-review。项目只需按需保留指定执行者、领域验收、预检和 CI 等差异。沿用导航中的角色链接或已有的 `docs/agents/{coordinator,implementer,reviewer,fixer}.md`。新项目可直接使用内置指引。
- 核清旧写者与在途操作后，将被替代的自有 Skill 移出自动发现范围，保留可回退的原版本和仍被测试引用的脚本。
- 仅试用一张票时，在独立副本切换，覆盖协调者与全部派工树。运行中的任务沿原 Run 核实写权和未决操作，再按授权交接。

## 应用与回读

展示复用项、依赖、来源、冲突、安装路径、skills-lock.json 和 workflow.files 的实际增量。仅预览到此结束。用户确认的差异用原选项将 --dry-run 替换为 --yes --version HASH，HASH 取该预览的 version。中断后先等原安装结束，核对文件、原选择和授权，重新预览剩余差异。

回读 installed、written、doctor 与实际文件。核对项目导航和任务来源。Hook 由用户在 /hooks 核准后以匹配会话验证，分别报告配置、信任和触发状态。列出已完成、未完成和一个适用入口。

迁移后从新会话和新工作树回读实际可发现的技能、项目指令和恢复入口。协调者与 Worker 从接手到交还只走一套流程才算切换完成。仍有冲突时列出文件和待改指令。切回前核清在途、交还写权并保护人工修改，按原记录恢复导航、Hook、锁与技能，再用项目原入口验证。
