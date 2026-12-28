---
name: jsk-spec
description: 从需求、Matt 草案或已有父票整理验收场景、纵向票和 Wave，预览并按授权增量发布。
disable-model-invocation: true
metadata:
  jsk-requires: jsk-swarm
---

# /jsk-spec

CLI 0.3.0-rc.1 · 从项目根使用同版 jsk-swarm 目录下的 jsk.mjs。先读项目导航、任务约定、当前授权和 status。有在途 Run 先按 /jsk-swarm 恢复。

## 草案

1. 从讨论、原规格和已有票核实 Problem Statement、Solution、User Stories、Confirmed Decisions、Implementation Constraints、Testing Decisions、Out of Scope 和 Further Notes。区分已定规则和待定问题。用 P01 等稳定编号写前提、操作、结果和故障场景。
2. 沿用 Matt 的 .scratch/<feature>/spec.md 和 issues/01-xxx.md。规格首行为一级标题。按交付行为纵向拆票，每票以 “# 01: 目标” 起始，逐行填 **What to build:**、**Blocked by:**（直接编号逗号分隔或 None）、**Status:**（项目标签），用复选框引用 P 编号与结果。写清范围、验证入口、输入及预期。编号 01 对应 T01。保持原编号和已核销范围。
3. 多波在 wave-plan.md 以 T01 等列出顺序、风险、共享写入和整合人、联验、每波一个 PR 及 CI 条件。使用[六列进度表](../jsk-swarm/references/commands.md#legacy-wave)，在 ### 进度与证据 下按顺序填行。单波省略文件可生成默认表。用 spec --task FILE --json 核对场景覆盖、依赖和全文。语义覆盖、共享写入冲突、验证充分性由 Agent 按项目核实。
4. 本地草案到此可交给 /jsk-swarm。原票评论、私有上下文和凭据留在本地，发布前核对全部拟公开内容。

## 增量发布

- 核实仓库、全部状态的同主题票、未挂关系的 T 票、来源链接、已交付范围、在途 PR、计划和现有标签。显式刷新用 spec --task FILE --repo OWNER/REPO --refresh --json。已有票用 --parent 128 --map T01=129,T02=130 明确映射。逐项对照行为和原文，补齐本地草案。已有远端正文、人工进度和已关票保留。涉及改写原决策、重排旧计划、删除边或范围冲突时先核实。
- 汇报新增、复用、阻塞、预计公开内容与停止点。仅在已获发布授权且目标单写时，用 context --task FILE 的 task.version 执行 accept --publish --task FILE --version HASH --owner SESSION --source SOURCE --verified BASIS --stop STOP。发布授权只覆盖核实过的规格。
- 每次重读刷新预览，确认 action 在授权内，给相同命令加 --binding B --version VERSION --source SOURCE --yes。一次只补一项，回查后由 Agent 重复至 action 为空。首建时 T 编号保持稳定，任务正文写真实父票和直接依赖，计划补齐实际编号。遇到不明结果按[发布恢复](../jsk-swarm/references/commands.md#publication)处理。
- 回读核对父子、阻塞方向、计划评论 ID、进度、链接和剩余差异。按 /jsk-swarm 交还并报告可复制的下一步、阻塞和停止点。
