# 28: 发布 jsk v0.3.2

**What to build:** 用户可以从 GitHub 获得包含工作角色指引的 v0.3.2。

**Blocked by:** 27

**Status:** ready-for-agent

- [x] 用 27 的固定候选接手，核对分发材料和工作区，提交版本与文档。
- [x] 从干净副本跑原生回归，发布 GitHub 正式版，确认标签与发布提交一致。
- [x] 核对远端五个入口、角色文件与发布状态，交还并整理仓库。

## Comments

2026-12-28 · Codex · 项目验收通过

固定 0.3.2 接手 Run 5397cf8b-191d-4fa1-8e22-a3f1c8d6633e，在位置 4 交还。干净克隆以 npm ci --offline 恢复依赖，Node 26.15.0 原生回归 190/190。[GitHub 正式版 v0.3.2](https://github.com/lyousan/agent-kit/releases/tag/v0.3.2) 已回读为 Latest，标签及发布目标均为 13a4fedf16e8a9c77645cae8f5ff856daa5afdf1。

从 GitHub 重新克隆发布标签，五入口和 50 份分发材料与 27 验收的固定版一致。以该克隆为本地来源，用 skills 安装到独立目录，46 份技能文件逐字节一致，doctor --offline 通过。
