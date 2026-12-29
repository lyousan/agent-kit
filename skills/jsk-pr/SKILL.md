---
name: jsk-pr
description: 基于 Matt 的 pr 增强：整理每波 PR 草案、补充确定性变更分布、首败/重试与未验项证据，并严守用户授权与合并安全边界。
disable-model-invocation: true
---

# /jsk-pr

在 Matt 的 `pr`（`show-me`）之上叠加 Wave 交付、变更分布、场景差异与合并安全护栏，不重复抄写上游模板。动手前先读项目交付规约、已安装的 Matt `pr` 原文（优先 `.agents/skills/pr/SKILL.md`，未安装回退 `~/.agents/skills/pr/SKILL.md`；复用其视觉化 Summary、Before/After Evidence 与 Merge Danger 的 Door / Blast Radius 结构），并核对当前分支、干净工作树与用户停止点（仅草稿 / 推送 / 建 PR / 合并）。

## 1. 核对候选与生成变更分布

- 用 `git status`、`git rev-parse HEAD HEAD^{tree}`、`git merge-base <base> HEAD` 确认工作树干净、目标基线与已验提交一致，且独审阻塞已关闭。
- **变更分布（Scope）**：项目已有原生范围/预检脚本时（如 `just pr-preflight`、`ops/ci/pr-scope-report.js`）优先直接运行并保留原文；否则运行随包确定性脚本生成按**类型 + 目录**汇总的变更分布表（禁止手算文件数或增删行）：

```sh
node .agents/skills/jsk-pr/scripts/diff-summary.mjs --base origin/main
# 增量复审或同步主线后可追加 --previous <上审SHA>，同时输出上审增量与主线交集文件
```

- 运行项目原生测试与预检命令，记录实际命令、**首次失败记录**、重试结果与未验项，不隐藏或覆写首败；本地预检不替代远端 CI。

## 2. PR 正文结构

每波复用一个 PR，正文包含：

- **关票首行**：第 1 行起逐条列出本波子票 `Closes #N`（父票仅引用，留到整份规格验收后再关）与 `父票 #P · Wave W`；
- **Summary**：验收范围与关键决策；
- **Scope / 变更分布**：项目原生范围报告或 `diff-summary.mjs` 输出；更新 PR 时**替换**旧块，不残留重复声明；
- **Evidence**：基线与 `HEAD` SHA、`HEAD^{tree}`、工具链/验证命令、首败与重试记录、未验项；
- **Merge Danger / Rollback**：风险点与回滚方式。

## 3. 四种场景的最小动作

- **首推（新 PR）**：完整预检 + 变更分布 + 独立审查 → 建 PR，核实远端 `head` 与双父合并树。
- **修复推送（已有 PR，推新提交）**：重跑预检、替换变更分布与 Evidence，默认对新候选独立增量复审；仅当上轮独审已通过且 `git diff <上次独审通过SHA>..HEAD` 全量增量仅含测试、文档或守卫配置的机械 CI 失败，可合批修复并核对 diff 与红绿证据后收口；已有 PR 只推提交不新建 PR。
- **仅正文调整（不改代码）**：核实远端 `head`/`base`/合并树未变后更新正文与范围块；输入未变时可注明复用原预检与审查结论，不产生新提交。
- **合入新基线（同步 main / 解冲突）**：基线与合并树已变，须重跑预检、替换变更分布，并按与主线交集判断增量或完整独审。

## 4. 按授权推进与合并护栏（原生 `git` / `gh`）

- 写远端前先说明目标仓库、分支、提交 SHA 与拟公开内容；更新已有 PR 前先 `gh pr view` 回读完整正文，保留人工补充与历史证据。
- **推送 / 建 PR**：经授权后执行 `git push` 与 `gh pr create` / `gh pr edit` 并回读链接；若用户止于 PR，汇报链接、证据、未验项与阻塞后停下。
- **推送后核实与合并**：合并前查远端 PR 的 `head`、`base` 与 `merge_commit_sha`（须为双父提交且 `parents[0]==base`、`parents[1]==head`），确认所有适用 CI 对应当前合并树且已通过；获明确合并授权后使用 `gh pr merge --match-head-commit <已验 HEAD SHA>` 防合错提交，合并后回查主线、子票关闭状态并同步 Wave 进度行。
