# 25: 发布 jsk v0.3.1 并验证存量项目升级

**What to build:** 已安装 0.3.0 的项目可以先升级五个入口，再由 Agent 预览项目迁移和切回。

**Blocked by:** 24

**Status:** ready-for-agent

- [x] 用 24 的固定候选接手，统一版本，完成原生回归。
- [x] 发布到 GitHub，回读正式 Release、标签和提交。
- [x] 从 GitHub 在独立目录验证安装、升级和按锁恢复，给出两仓各自的切换时机和操作。

## Comments

2026-12-28 · Codex · 项目验收通过

24 的固定候选 95b3973c 接手 Run 4962e36c-b510-446d-bb66-a7d075ca0b9d，在位置 4 交还。Node 26 原生回归 189/189。固定 0.3.1 摘要 31509d460f9014293c954fe3358670c4e12c9a98d33d26b9478bbf38041c1dec。[正式版 v0.3.1](https://github.com/lyousan/agent-kit/releases/tag/v0.3.1) 已回读为 Latest，标签与发布目标均为 3b8b335dc0c8b7534c0056cef09cb09a49eccf73。

skills 1.12.2 在独立目录从 GitHub 新装、冻结恢复、从 0.3.0 升级和工作树回读，五入口均逐文件匹配。Agent 环境更新到第二项后遇到 SKILLS_AUDIT_BLOCKED。技能页面仍展示 RC2，核对来源、发布差异和告警后仅在隔离副本显式确认续装，补齐三项。上游对本版的独立复审待核实。

prismitm 先用独立副本验证。按来源升级保留 26 项旧依赖。其原锁缺少摘要且未跟踪，新树只恢复了五个 jsk 入口。试验性重建锁可在新目录恢复 31 项，但会改变 26 项本地内容。先复核定制和调用方式，再决定项目锁，同时处理 agy、Pi 和 CI 中的旧脚本引用。[bodapi](../bodapi-pilot.md) 待 #1238 完成交还后另行迁移。
