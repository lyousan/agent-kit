---
name: jsk-setup
description: 用户显式请求时，引导项目接入 jsk 工作流或安装指定技能。支持只看差异和中断后继续接入。
disable-model-invocation: true
---

# /jsk-setup

CLI 0.2.0-wave.0.1 · Node ≥ 22.20.0

仅在用户调用时执行。先看项目，给出一份建议。用户只需决定项目里找不到答案、且会改变结果的事项。一次问一件，说明推荐理由，接受自由回答。直接用用户的话说明改动，命令和版本由你处理。

## 看现场

从本 Skill 的真实目录向上两级找配套工具包。单独复制的 Skill 可查 `~/.local/share/jsk/<版本>` 或项目的 `node_modules/jsk`。核对 `package.json` 的 name 为 jsk、version 与上方一致。以下 `jsk` 代表在目标项目根运行 `node "<工具包绝对路径>/bin/jsk.mjs"`。找不到时告知所需版本和缺少的路径，请用户提供匹配的完整工具包，保留项目现场。

运行 `jsk context --json` 和 `jsk doctor --offline --json`，核对 root 和 cli。读 AGENTS.md、CLAUDE.md、相关 rules.documents 原文和 skills-lock.json。对照现有任务、项目技能、用户级同名副本和宿主实际加载路径。全局可见只能证明存在该副本。doctor 退出非零时读具体问题，区分本次选择和无关存量问题。

## 只预览用户需要的内容

- 接入工作流用 `jsk init --workflow --offline --dry-run --json`。默认只接入 jsk-swarm 和缺少的项目约定，沿用已有 Matt 技能。新项目推荐本地 Markdown。已有任务规则按原文复用。用户选择 GitHub 时用 `--tracker github --repo owner/repo`，多仓先读项目映射，无法确定主仓再问。仅有 Git 远端时保留本地建议。
- 用户只想用某个技能且宿主已加载合适副本，直接说明用法。明确要求项目安装单项时用 `jsk init --skill tdd --dry-run --json`，替换成所选名称，跳过工作流配置。只在明确选择时加入 `--preset daily` 或工作流的 `--ignore`。Matt 的 setup 由用户另行调用。
- 离线来源用 `jsk init --source ./vendor/skills --skill tdd --offline --dry-run --json`。缺项时说明所需本地材料。在线安装需说明下载来源，显式允许远端查询后才用 `--refresh`，去掉 `--offline`。
- 用户要离线恢复已有项目时用 `jsk init --offline --frozen-lockfile --dry-run --json`。只按原锁恢复。先看缺失的本地来源、条件依赖、已修改副本和缺少的远端条目。缺项时列出名称与路径，等材料齐全后重新预览。应用后核对锁文件与预览前逐字节一致。

检查 error、blocked、problems、skills[].issues、workflow.current.pending 和加载歧义。报错、阻塞或本次变更涉及旧锁、人工修改、版本冲突时停在写入前。指出路径及保留现状的方案，例如只接入工作流来保留已有 Matt 版本。遇到未识别的项目约定先核实，避免创建重复文档。

按预览说明复用项、新增技能及依赖、来源、导入和安装位置、锁变化。按 workflow.files 的 path、offset、add 展示实际增量。仅预览时到此结束。全部复用且没有文档增量时直接回读。其余情况一次确认整份差异，用户调整选择就重新预览。

## 应用与核实

明确确认后，在同一项目用同一工具和原选项，将 `--dry-run` 换成 `--yes --version HASH`，HASH 取自已确认预览的 version。检查返回的 mode、installed 和 written。

遇到现场变化、安装中断、压缩或丢回执，先核对原请求与确认记录。等原安装结束，重读锁和文件，运行 doctor 并按原选择重新预览。只处理剩余差异。版本变化或确认依据缺失时，先展示剩余改动并重新确认。

再用 `jsk doctor --offline --json` 对照项目锁和实际副本。工作流还要从项目根运行 `node .agents/skills/jsk-swarm/jsk.mjs context --json`，核对导航原文和任务来源。报告已完成项、待处理项和一个适用入口，例如 `/jsk-swarm <已有票据路径>` 或所选技能。到此结束，选票和认领由用户另行发起。
