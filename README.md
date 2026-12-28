# Json Skills（jsk）

jsk 通过 Skill 和本地脚本帮助 Agent 接手任务、保存约束、核对修改权，在压缩或中断后找回原任务。项目自行定义并执行测试、构建和验收。

## 安装

需要 Node.js 22.20.0 或更高版本。在目标项目根目录运行，选择项目级安装和全部五个 jsk 技能。

```sh
npx skills@latest add lyousan/agent-kit
```

在 Agent 中运行一次 `/jsk-setup`。Agent 会读取已有约定和 Matt 技能，展示需要补齐的内容。随后用 `/jsk-swarm` 接手任务。自选安装至少选 `jsk-setup` 和 `jsk-swarm`。运行脚本随 jsk-swarm 分发。

本地源码也可以直接安装，例如 `npx skills@latest add ../agent-kit`。本地来源写入的相对路径需要在恢复时可访问。

已有项目工作流时，使用 `/jsk-setup 将项目工作流迁移到 jsk，先预览入口替换和切回方式`。核对项目导航、角色文档、派工模板和可发现的技能。新工作树先按项目锁恢复依赖。用新会话确认从接手、独审到交付都走同一套入口。只切换恢复 Hook 仍会沿用原来的新任务指令。

### 工作角色（0.3.2）

`/jsk-swarm` 按当前工作选择[协调](skills/jsk-swarm/references/roles/coordinator.md)、[实施](skills/jsk-swarm/references/roles/implementer.md)或[返修](skills/jsk-swarm/references/roles/fixer.md)指引。[独审](skills/jsk-review/SKILL.md)由全新只读会话执行。新项目安装后即可使用。

已有项目保留指定执行者、领域要求和验证方式。比如审查者需要额外检查兼容性，可写入 `docs/agents/reviewer.md`，也可以在项目导航用 `[Reviewer](已有路径.md)` 指向原文。每个角色优先使用导航链接，缺省读取 `docs/agents/` 下同名小写文件。迁移时逐项核对旧文档，将通用步骤交给对应 Skill。

### Codex 压缩恢复（从 RC3 开始）

在 macOS 或 Linux 的 Git 主工作区里说 `/jsk-setup 启用 Codex 恢复 Hook`。确认变更后，在可信项目中用 `/hooks` 核实并信任新定义。压缩或续接原会话时，匹配的 Agent 会收到 Run、状态与重读提示。新会话或关闭 Hook 时，直接用 `/jsk-swarm 继续当前任务`。

关联工作树请先检查主工作区的配置和各树的技能版本。只在一个项目副本试用时选择独立 clone。结束后先交还任务，再用 `/jsk-setup 切回原来的 Codex Hook`。同一主工作区使用 Git 目录中保存的原文恢复。遇到人工编辑先核对差异。最后检查 `/hooks` 的实际加载项。

## 更新

项目通过 GitHub 安装并记录了 `skills-lock.json` 时，在项目根目录先检查更新。交还在途任务并核对本地修改后，按来源更新已安装的 jsk 技能。

```sh
npx skills@latest check -p --source lyousan/agent-kit
npx skills@latest update -p --source lyousan/agent-kit
```

检查并提交更新后的 `skills-lock.json`。其他工作树同步该锁后，用 `npx skills@latest install --frozen-lockfile` 恢复。新开 Agent 会话，用 `/jsk-setup` 核对加载版本。使用 `--no-lockfile` 临时试用时，按原安装命令重新安装。

更新中断时，先用 `/jsk-setup 检查技能版本`。也可运行 `node .agents/skills/jsk-swarm/jsk.mjs doctor --offline`。查看每个已装入口的路径、所需版本和锁定来源。CLI_VERSION 表示版本不一致，MODIFIED 表示本地内容与锁有差异。先另存手改，再按原来源续装。需要回退时，在干净副本中还原升级前的锁，执行上面的冻结恢复命令并重开会话。

## 常用流程

- `/jsk-spec` 遵循项目的 Tracker。GitHub 项目可以直接从对话生成预览，整份规格获授权后可用 `spec --all` 批量发布，逐项回查并在中断后补齐差量。本地 Markdown 项目沿用 Matt 的 `.scratch/`。
- `/jsk-swarm` 接手单票或协调同库工作树。不同工作树可并行实施不同规格，允许修改同名路径，Agent 在合并时处理冲突。压缩后用 `/jsk-swarm 继续当前任务`，核实停止点、未决操作和恢复轮次。暂停中可以交接，新协调者须取得继续授权。
- `/jsk-review` 用独立会话核对候选，确认阻塞后返修、复审。`/jsk-pr` 按已授权的交付上限推进，止于 PR 时保留合并决定。

CLI 复用 Codex、agy、Pi 或 Orca 的会话标识。纯终端在每个独立会话开始时设置一次 `export JSK_SESSION_ID="$(node -p 'crypto.randomUUID()')"`。手工派工使用接收方 `status --json` 输出的公开会话指纹。各参与者使用独立会话。旧版在途任务沿原固定副本交还，再用新入口接手。

## 当前进度

当前正式版为 [v0.3.3](https://github.com/lyousan/agent-kit/releases/tag/v0.3.3)。v0.2 已交付[多 Agent 派工、等待、恢复与协调权交接](.scratch/jsk-v0.2/wave-plan.md)。v0.3 支持从本地 Markdown 或 GitHub 票据接手任务，以及独审、返修和按授权交付 PR。bodapi 和 prismitm 已在独立副本完成[切换与回退](.scratch/jsk-v0.3/wave-plan.md#wave-5-验收进度)，真实业务 Wave 的远端交付仍待验证。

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
