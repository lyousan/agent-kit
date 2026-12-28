# Json Skills（jsk）

jsk 通过 Skill 和本地脚本帮助 Agent 接手任务、保存约束、核对修改权，在压缩或中断后找回原任务。项目自行定义并执行测试、构建和验收。

## 安装

需要 Node.js 22.20.0 或更高版本。在目标项目根目录运行，选择项目级安装和全部五个 jsk 技能。

```sh
npx skills@latest add lyousan/agent-kit
```

在 Agent 中运行一次 `/jsk-setup`。Agent 会读取已有约定和 Matt 技能，展示需要补齐的内容。随后用 `/jsk-swarm` 接手任务。自选安装至少选 `jsk-setup` 和 `jsk-swarm`。运行脚本随 jsk-swarm 分发。

项目共享 Git 来源的 `skills-lock.json`。新克隆或工作树用 `npx skills@latest install --frozen-lockfile` 恢复。升级前先交还在途任务并核对本地修改。

本地源码也可以直接安装，例如 `npx skills@latest add ../agent-kit`。本地来源写入的相对路径需要在恢复时可访问。

## 当前进度

当前候选为 `0.3.0-rc.2`。v0.2 已交付[多 Agent 派工、等待、恢复与协调权交接](.scratch/jsk-v0.2/wave-plan.md)。v0.3 支持从本地 Markdown 或 GitHub 票据接手任务，以及独审、返修和按授权交付 PR。bodapi 和 prismitm 已在独立副本完成[切换与回退](.scratch/jsk-v0.3/wave-plan.md#wave-5-验收进度)，真实业务 Wave 的远端交付仍待验证。

## 从源码验证

使用 Node.js 22.20.0 或更高版本，在仓库根运行。

```sh
npm ci
node --test
node bin/jsk.mjs --help
node bin/jsk.mjs context --task .scratch/jsk-v0.3/spec.md --json
```

## 开发与接入

- [开发导航](AGENTS.md)与[波次计划](.scratch/jsk-v0.3/wave-plan.md)记录本仓库的自举和换版规则。`.scratch/` 中的规格、票据和验收记录随仓库保存。
- 使用 [`/jsk-setup`](skills/jsk-setup/SKILL.md) 选择技能和项目约定。Team 包含 Daily 和四个工作流入口。
- 用 [`/jsk-spec`](skills/jsk-spec/SKILL.md) 整理规格和拆票，用 [`/jsk-swarm`](skills/jsk-swarm/SKILL.md) 接手和恢复任务。独立会话用 [`/jsk-review`](skills/jsk-review/SKILL.md) 审查候选，协调者用 [`/jsk-pr`](skills/jsk-pr/SKILL.md) 按授权交付。详见[命令规约](skills/jsk-swarm/references/commands.md)。
- [设计与版本规划](docs/design.md)、[Runtime 协议](docs/runtime.md)、[职责审计](docs/audit.md)与[术语](GLOSSARY.md)说明设计依据和验证范围。

开发 jsk 时用已验证的固定副本管理当前任务。Git 工作树共享 Git Common Directory 下的 `jsk/runtime.db`，独立 clone 使用自己的库。本机固定入口和 Runtime 数据由各自环境管理。
