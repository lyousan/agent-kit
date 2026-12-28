---
name: jsk-pr
description: 基于 Matt 的 pr 增强：整理每波 PR 草案、补充确定性变更分布、首败/重试与未验项证据，并严守用户授权的停止点边界。
disable-model-invocation: true
---

# /jsk-pr

在 Matt 的 `pr` 之上补充 Wave 交付、变更分布与证据纪律。动手前先读项目交付规约、核对当前分支、工作树干净状态与用户停止点（仅草稿 / 推送 / 建 PR / 合并）。

## 1. 核对候选与生成变更分布

- 用 `git status`、`git rev-parse HEAD`、`git merge-base <base> HEAD` 确认目标基线与已验提交一致，且独审阻塞已关闭。
- **变更分布（Scope）**：项目已有原生范围/预检脚本时（如 `just pr-preflight`）直接运行并保留原文；否则运行随包确定性脚本生成按目录汇总的变更分布表：

```sh
node .agents/skills/jsk-pr/scripts/diff-summary.mjs --base origin/main
```

- 运行项目原生测试与预检命令，记录实际命令、**首次失败记录**、重试结果与未验项，不隐藏或覆写首败。

## 2. PR 正文结构

每波复用一个 PR，正文包含：

- **关票链接**：首行起逐条列出本波子票 `Closes #N`（父票留到整份规格验收后再关）与 `父票 #P · Wave W`；
- **Summary**：验收范围与关键决策；
- **Scope / 变更分布**：项目原生范围报告或 `diff-summary.mjs` 输出；
- **Evidence**：`HEAD` SHA、基线、实际验证命令、首败与重试记录、未验项；
- **Merge Danger / Rollback**：风险点与回滚方式。

## 3. 按授权推进（原生 `git` / `gh`）

- 写远端前先说明目标仓库、分支、提交 SHA 与拟公开内容；如已有同波 PR，先 `gh pr view` 回读完整正文，保留人工补充与历史证据后再更新。
- **推送 / 建 PR**：经授权后执行 `git push` 与 `gh pr create` / `gh pr edit` 并回读 PR 链接；若用户止于 PR，汇报链接、证据、未验项与阻塞后停下。
- **合并**：仅在获得明确合并授权、目标分支与提交 SHA 一致、所有适用 CI 通过时执行 `gh pr merge`；合并后回查主线提交、子票关闭状态，并同步更新 Wave 进度表。
