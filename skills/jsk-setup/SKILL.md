---
name: jsk-setup
description: 用户显式请求时，引导项目接入 jsk 工作流、安装指定技能、启用或切回 Codex 恢复 Hook。支持只看差异和中断后继续接入。
disable-model-invocation: true
---

# /jsk-setup

CLI 0.3.0-rc.3 · Node ≥ 22.20.0

仅在用户调用时执行。先看项目，给出一份建议。用户只需决定项目里找不到答案、且会改变结果的事项。一次问一件，说明推荐理由，接受自由回答。直接用用户的话说明改动，命令和版本由你处理。

## 看现场

通过 `skills add` 安装后，从本 Skill 真实目录旁的 `../jsk-swarm/` 读取同版 SKILL.md 和命令规约。以下 `jsk` 代表在目标项目根运行 `node .agents/skills/jsk-swarm/jsk.mjs`。宿主使用其他位置时用相应入口的绝对路径。只选了 setup 时，按项目锁或原安装来源补选同版 jsk-swarm。旧版单独复制的引导仍可用同版固定包的 bin/jsk.mjs。

先单独运行 `jsk status --json`。存在相关在途任务时先核实归属和恢复状态，保留运行中的版本。

运行 `jsk context --json` 和 `jsk doctor --offline --json`，核对 root 和 cli。读 AGENTS.md、CLAUDE.md、相关 rules.documents 原文和 skills-lock.json。对照现有任务、项目技能、用户级同名副本和宿主实际加载路径。全局可见只能证明存在该副本。doctor 退出非零时读具体问题，区分本次选择和无关存量问题。

新克隆或独立工作树先核对 git rev-parse --show-toplevel。读当前树的 Coordinator、Implementer、Reviewer、Fixer 约定。由任务文档核实 GitHub 主仓。从 rules.baselines 追溯基线原文，结合当前任务和项目交付约定，用 git rev-parse --verify 'REMOTE/main^{commit}' 核对本地引用。多远端时分别说明主仓与实际基线。无法确定或缺少引用时先核实。

核对 doctor 的 hooks。hosts 是当前会话线索，codex 是当前项目，external 列出主工作区、用户目录和 TOML 等其他可见来源。agy 配置和 Pi 扩展单独核对。用 Codex /hooks 查看实际加载、信任状态和插件来源。遇到重复入口、定制或无效配置先核实归属。入口缺失先按原来源恢复。只向用户概括路径、用途和冲突。

## 可选的压缩恢复

在 Codex 环境首次接入时主动建议启用恢复提示。用户可以跳过。只处理 Hook 时直接走以下步骤。其他宿主沿用各自的提示或手工恢复。

1. 确认目标工作树、同版入口、原绑定和未决事项。切换前先交还相关写权。检查 /hooks 的有效来源，尤其是主工作区、用户配置、插件和 TOML 中的重复入口。遇到 hooks.main 时核对主工作区的 Hook，逐树检查实际技能。主工作区变更影响多树，须确认范围。单独试用选择独立 clone。保留无关 Hook。发现旧流程先说明替换范围及切回方法。
2. 预览运行 `jsk init --hooks codex --dry-run --json`。切回或卸载用 `remove-codex` 替换 `codex`。展示 change 的原入口、操作、目标及冲突。无差异时复核加载状态即可。遇到定制或人工改动保留现场，请用户裁决。
3. 获得该项授权后用相同选项将 --dry-run 换为 --yes --version HASH。中断或预览过期时重新预览。回读 doctor 和原文件差异。在 Codex 里请用户用 /hooks 核准变更后的定义。用匹配会话实际验证恢复，区分已配置、已信任与已触发。切回后再移出试用技能。

## 只预览用户需要的内容

- 已通过 `skills add` 安装的 jsk 入口直接复用。已有 Matt 技能按原项目约定使用。安装了五个 jsk 入口即可走规格、执行、独审和 PR 流程。只有用户也选了 Daily 时才需要 Team 组合。用户明确只试用某张票时，核对入口、任务来源、原写者和试用优先级，止于只读报告。使用 `--no-lockfile` 的试用副本会显示 UNMANAGED，核对其来源与实际内容。
- 接入工作流用 `jsk init --workflow --offline --dry-run --json`。默认只接入 jsk-swarm 和缺少的项目约定，沿用已有 Matt 技能。新项目推荐本地 Markdown。已有任务规则按原文复用。用户选择 GitHub 时用 `--tracker github --repo owner/repo`，多仓先读项目映射，无法确定主仓再问。仅有 Git 远端时保留本地建议。
- 用户只想用某个技能且宿主已加载合适副本，直接说明用法。明确要求项目安装单项时用 `jsk init --skill tdd --dry-run --json`，替换成所选名称，跳过工作流配置。只在明确选择时加入 `--preset daily` 或工作流的 `--ignore`。Matt 的 setup 由用户另行调用。
- 选择 Team 后用 `jsk init --preset team --dry-run --json`，需要补导航时再加 `--workflow`。先核对既有 Matt 来源与锁。配套离线包可加 `--source <工具包>/vendor/skills --offline`。已装入口有缺项时按原来源和版本补齐。追加技能需使用上游安装器，完整固定包已内置，独立 Skill 按需在临时目录通过 npm 准备 skills@1.11.0，离线仅用缓存。
- 离线来源用 `jsk init --source ./vendor/skills --skill tdd --offline --dry-run --json`。缺项时说明所需本地材料。在线安装需说明下载来源，显式允许远端查询后才用 `--refresh`，去掉 `--offline`。
- 用户要离线恢复已有项目时用 `jsk init --offline --frozen-lockfile --dry-run --json`。只按原锁恢复。先看缺失的本地来源、条件依赖、已修改副本和缺少的远端条目。缺项时列出名称与路径，等材料齐全后重新预览。应用后核对锁文件与预览前逐字节一致。

- 用户要求按锁在线恢复时用 `jsk init --refresh --frozen-lockfile --dry-run --json`。列出需下载的来源、提交和同名全局副本。v1 按旧摘要验收，未固定提交的来源可能已经变化。仅在用户确认后应用。完成后用原冻结预览确认全部复用。

检查 error、blocked、problems、skills[].issues、workflow.current.pending 和加载歧义。对摘要差异，保留项目与个人副本，在独立目录复制原锁和相对本地来源，冻结恢复后用 git diff --no-index 对照目录。取不到匹配内容时核对原提交、可信归档或旧工作树。由用户决定保留或另行迁移。升级 v1 前在副本中用上游预演，核对每项来源与原摘要。遇到未识别的项目约定先核实，避免创建重复文档。

按预览说明复用项、新增技能及依赖、来源、导入和安装位置、锁变化。按 workflow.files 的 path、offset、add 展示实际增量。仅预览时到此结束。全部复用且没有文档增量时直接回读。其余情况一次确认整份差异，用户调整选择就重新预览。

## 存量项目切换

先在独立副本核对旧入口、角色文档、Hook、脚本调用方与 CI 路径。保存项目锁、未提交文件和忽略目录中的已安装技能。对已授权的试用写明新旧入口优先级，文档链接指向 Git 跟踪的材料。核对旧写者、会话和未决操作后，一次只启用一套写入流程。

切回前先核清在途操作，交还写权并回读 status。检查试用期间的人工编辑，逐项恢复导航、Hook、锁和技能目录，另存试用记录。用项目原生入口验证旧读取、恢复提示与测试。

## 应用与核实

明确确认后，在同一项目用同一工具和原选项，将 `--dry-run` 换成 `--yes --version HASH`，HASH 取自已确认预览的 version。检查返回的 mode、installed 和 written。

遇到现场变化、安装中断、压缩或丢回执，先核对原请求与确认记录。等原安装结束，重读锁和文件，运行 doctor 并按原选择重新预览。只处理剩余差异。版本变化或确认依据缺失时，先展示剩余改动并重新确认。

再用 `jsk doctor --offline --json` 对照项目锁和实际副本。工作流还要从项目根运行 `node .agents/skills/jsk-swarm/jsk.mjs context --json`，核对导航原文和任务来源。报告已完成项、待处理项和一个适用入口，例如 `/jsk-swarm <已有票据路径>` 或所选技能。到此结束，选票和认领由用户另行发起。
