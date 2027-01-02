---
name: jsk-pr
description: 基于 Matt 的 pr 增强：纯交付层，补充确定性变更分布、首败/重试与审查状态证据，并严守用户授权与合并安全边界。
disable-model-invocation: true
---

# /jsk-pr

在 Matt 的 `pr`（`show-me`）之上叠加 Wave 交付、变更分布、场景差异与合并安全护栏，不重复抄写上游模板。动手前先读项目交付规约（仅用于补齐仓库特有的预检命令、范围脚本、关联 Issue 与 CI/合并门禁）、已安装的 Matt `pr` 原文（优先 `.agents/skills/pr/SKILL.md`，未安装回退 `~/.agents/skills/pr/SKILL.md`；复用其视觉化 Summary、Before/After Evidence 与 Merge Danger 的 Door / Blast Radius 结构），并核对当前分支、干净工作树与用户停止点（仅草稿 / 推送 / 建 PR / 合并）。

## 1. 交付边界（单向分层，纯交付）

- **`/jsk-pr` 只做交付，不改代码、不反向编排**：不修改业务代码，不反向拉起 `/jsk-workflow-orca`，不自行派发 Reviewer 或 Fixer。
- **审查状态只核对与如实披露**：上游（如 `/jsk-workflow-orca`）已有独立审查结论时写入 Evidence；尚无独立审查结论时不擅自补审，按用户指令正常推分支/建 PR 并在 Evidence 写明 `独立审查：未执行（直接交付）`。仅当用户授权包含**合并**且项目规约明确要求合并前须独审时，在合并前停下向用户汇报缺口交由人决定。
- **最新显式指令优先**：用户中断重流程或改用原版 `$pr` / 仅要求建 PR 时，立即按当前显式指令的最小交付范围执行，不继承此前上下文的重型流程惯性。

## 2. 核对候选与生成变更分布

- 用 `git status`、`git rev-parse HEAD HEAD^{tree}`、`git merge-base <base> HEAD` 确认工作树干净、目标基线与已验提交一致，并记录当前候选的独立审查状态（已通过 `<SHA>` / 未执行）。
- **变更分布（Scope）**：项目已有原生范围/预检脚本时（如 `just pr-preflight`、`ops/ci/pr-scope-report.js`）优先直接运行并保留原文；否则运行随包确定性脚本生成按**类型 + 目录**汇总的变更分布表（禁止手算文件数或增删行）。即使项目已有原生范围脚本，`diff-summary.mjs --previous <prev_sha>` 在增量复审与同步主线交集核对时依然有效：

```sh
node .agents/skills/jsk-pr/scripts/diff-summary.mjs --base origin/main
# 增量复审或同步主线后可追加 --previous <上审SHA>，同时输出上审增量与主线交集文件
```

- 运行项目原生测试与预检命令，记录实际命令、**首次失败记录**、重试结果与未验项，不隐藏或覆写首败；本地预检不替代远端 CI。

## 3. PR 正文结构

Wave 交付每波复用一个 PR；普通 PR 直接复用 Matt `pr` 结构并补齐变更分布与证据。正文包含：

- **关票首行**：第 1 行起按仓规列出关联票（Wave PR 逐条列本波子票 `Closes #N` 与 `父票 #P · Wave W`，父票留到整份规格验收后再关）；
- **Summary**：验收范围与关键决策；
- **Scope / 变更分布**：项目原生范围报告或 `diff-summary.mjs` 输出；更新 PR 时**替换**旧块，不残留重复声明；
- **Evidence**：基线与 `HEAD` SHA、`HEAD^{tree}`、工具链/验证命令、首败与重试记录（冗长日志建议用 `<details>` 折叠）、**最后独审对象（SHA / tree）、末审后增量及性质（纯同步 vs 实质修订）、核销者与授权例外（如获准协调复核/补丁等价/机械同步）**、独立审查状态与未验项；
- **Merge Danger / Rollback**：风险点与回滚方式。

## 4. 四种场景的最小动作

- **首推（新 PR）**：预检 + 变更分布 + 如实记录审查状态 → 建 PR，推送后核实远端 `head` 与双父合并树。
- **修复推送（已有 PR，推新提交）**：重跑预检、替换变更分布与 Evidence（如实刷新审查状态）；已有 PR 只推提交不新建 PR。
- **仅正文调整（不改代码）**：核实远端 `head`/`base`/合并树未变后更新正文与范围块；输入未变时可注明复用原预检与审查结论，不产生新提交。
- **合入新基线（同步 main / 解冲突）**：基线与合并树已变，须重跑预检、替换变更分布并刷新审查状态（若需补审交由上游编排层或用户决定，交付层不擅自派审）。

## 5. 按授权推进与合并护栏（原生 `git` / `gh`）

- 写远端前先说明目标仓库、分支、提交 SHA 与拟公开内容；更新已有 PR 前先 `gh pr view` 回读完整正文，保留人工补充与历史证据。
- **推送 / 建 PR**：经授权后执行 `git push` 与 `gh pr create` / `gh pr edit` 并回读链接；触发重型 CI 或并行 Wave 推进前先跑 `gh pr list --state open` 核对是否有并发 PR 即将合入 `main`；若用户止于 PR，汇报链接、证据、未验项与阻塞后停下。
- **盯 CI**：优先项目 watcher，否则用下方 `--watch`，仅状态变化时输出（退出码 0 通过、1 失败或超时、2 基线漂移）。长任务后台运行，禁在 Codex REPL 用 `write_stdin` / `yield_time_ms` 同步盯 CI 超过 5 分钟。CI1 失败且已派修，立即停止盯旧树的 Heavy CI。
- **合并前必跑门禁**：核对 PR 开放且非草稿、本地干净且 HEAD 一致、远端基线、可合并状态、双父合并树及所有在途或失败检查。

```sh
node .agents/skills/jsk-pr/scripts/merge-gate.mjs <pr-number> --watch [--interval 20] [--require-check <name>]
node .agents/skills/jsk-pr/scripts/merge-gate.mjs <pr-number> [--require-check <name>]
```

门禁全绿并确认项目独审要求满足、获明确合并授权后，再执行 `gh pr merge <N> --match-head-commit <已验 HEAD SHA>` 防合错提交，合并后回查主线、子票关闭状态并同步 Wave 进度行。需要硬拦截时，可选在 `PreToolUse(Bash)` 中挂接 `merge-gate.mjs`。
