# 15: 发现恢复 Hook 与宿主

**What to build:** 从 /jsk-setup 看清当前项目、工作树及宿主的恢复入口和迁移风险。

**Blocked by:** 14

**Status:** ready-for-agent

- [x] 只读识别 Codex、agy、Pi、Orca 的可见线索，区分实际配置和待核实来源。
- [x] 识别两仓标准旧入口、jsk、缺失、冲突和自定义配置，保留无关 Hook。
- [x] 提供人读和结构化结果，避免输出其他 Hook 命令和会话标识。

## Comments

2026-12-28 · Codex · 项目验收通过

固定版 0.3.0-rc.2 接手，Run af8a015e-7fa7-4937-8172-5c83a2e5ee75 在位置 3 交还。候选 0.3.0-rc.3-15，清单 0aa1c7473a70bf425bec3651f10c19334c477cdd0cd1bbca9a3d6f1238f84950。Node 26 全量 179/179。两个独立 clone 的 doctor 命中 bodapi 和 prismitm，用户 TOML 单列待核实，测试覆盖隐私、重复和坏配置。真实宿主信任与触发待 17。
