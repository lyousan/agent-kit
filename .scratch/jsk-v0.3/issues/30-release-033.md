# 30: 发布 jsk v0.3.3

**What to build:** 发布包含多工作树并行和 GitHub 规格批量发布的正式版。

**Blocked by:** 29

**Status:** ready-for-agent

- [x] 在干净副本验证版本、分发材料和原生测试。
- [x] 发布 GitHub 正式版并核对标签、安装结果与离线诊断。

## Comments

2026-12-28 · Codex · 项目验收通过

29 的固定候选 0.3.3-rc.1 接手 Run bed39a97-c159-4576-8b46-12eea71a8531，在位置 3 交还。干净克隆经 `npm ci --offline` 安装依赖，Node 26.15.0 通过 197/197 项测试。[GitHub 正式版 v0.3.3](https://github.com/lyousan/agent-kit/releases/tag/v0.3.3) 已回读为 Latest，标签与发布目标均为 `a10b20f0d42162e6e588a90130472e2d4a334975`。

从 GitHub 重新克隆标签后，50 份分发文件与测试提交一致。以该克隆为来源，在独立项目安装全部五个 Skill，46 份技能文件逐字节一致，版本均为 0.3.3，锁匹配，`doctor --offline` 通过。
