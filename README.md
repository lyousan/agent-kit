# Json Skills（jsk）

jsk 通过 Skill 和本地脚本帮助 Agent 接手任务、保存约束、核对修改权，在压缩或中断后找回原任务。项目自行定义并执行测试、构建和验收。

## 当前进度

v0.1 已完成[跨版本自用验收](.scratch/jsk-v0.1/issues/14-release.md#comments)。v0.2 已实现[同库多工作树修改权](.scratch/jsk-v0.2/issues/01-worktree-claims.md#comments)。多 Agent 派工、等待与协调权交接处于设计阶段。

## 从源码验证

使用 Node.js 22.20.0 或更高版本，在仓库根运行。

```sh
npm ci
node --test
node bin/jsk.mjs --help
node bin/jsk.mjs context --task .scratch/jsk-v0.1/spec.md --json
```

## 开发与接入

- [开发导航](AGENTS.md)与[波次计划](.scratch/jsk-v0.1/wave-plan.md)记录本仓库的自举和换版规则。`.scratch/` 中的规格、票据和验收记录随仓库保存。
- [接入引导](skills/jsk-setup/SKILL.md)用于选择技能和项目约定。[执行入口](skills/jsk-swarm/SKILL.md)与[命令规约](skills/jsk-swarm/references/commands.md)说明如何接手、暂停、恢复和交还。
- [设计与版本规划](docs/design.md)、[Runtime 协议](docs/runtime.md)、[职责审计](docs/audit.md)与[术语](GLOSSARY.md)说明设计依据和验证范围。

开发 jsk 时用已验证的固定副本管理当前任务。Git 工作树共享 Git Common Directory 下的 `jsk/runtime.db`，独立 clone 使用自己的库。本机固定入口和 Runtime 数据由各自环境管理。
