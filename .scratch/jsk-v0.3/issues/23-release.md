# 23: 发布 jsk v0.3.0 并验证实际升级

**What to build:** 其他项目从 GitHub 安装正式版，RC3 用户沿用上游安装器升级或按锁切回。

**Blocked by:** 22

**Status:** ready-for-agent

- [x] 由 22 的固定候选接手。统一五入口和包版本，在独立目录核对清单与原生回归。
- [x] 核实仓库变更、提交与远端基线，发布正式版，回读标签和 Release。
- [x] 干净项目从已发布来源安装，旧项目从 RC3 升级，按锁恢复并回读实际版本与接手结果。

## Comments

2026-12-28 · Codex · 项目验收通过

固定版 0.3.0-rc.4 接手 Run 1c2615d7-abb3-498a-b021-7140f915fb6a，位置 7 交还。候选 0.3.0 84b2378bd8d4a91a9444e20e458d20d4a1b570cc56708f781f3d199d9d26d66d。

[GitHub v0.3.0](https://github.com/lyousan/agent-kit/releases/tag/v0.3.0) 已回读为最新正式版，标签和发行目标均为 1fe391fa9b7a9d6cbc4957329b42779d156f2ce1。RC4 与正式版分发材料逐项比对，仅版本变化。干净克隆 npm ci 后清除宿主会话环境再跑 node --test，首轮发现两个故障注入用例依赖宿主，补齐测试会话后 189/189 通过。发布版 47 份材料与固定目录一致。

用 skills 1.12.2 对已推送的 GitHub 提交在独立项目执行 add lyousan/agent-kit、从 RC3 执行 update -p --source lyousan/agent-kit、另起目录按新锁 install --frozen-lockfile。三条路径五个入口的来源、提交、实际文件与锁定摘要逐项相符，doctor --offline 通过。发布后 check 回读五项最新。旧锁冻结恢复得到原 RC3 五份内容，详见 [20](20-skill-update.md#comments)。在升级和冻结后得到的副本上验证 Hook 装卸、压缩提示、单票、拒绝异会话写入、评论去重、恢复与交还重放。

安装期间，skills.sh 的 [setup](https://skills.sh/lyousan/agent-kit/jsk-setup/security/snyk) 和 [swarm](https://skills.sh/lyousan/agent-kit/jsk-swarm/security/snyk) 仍有 Critical 和 High 告警，另三个入口为 Medium。核对时两张技能页仍显示 RC2。现版在安装前展示来源、版本和改动，公开 CLI 与 Orca 工作包已去掉原始凭据。上游对 v0.3.0 的独立复审结果待确认。

复盘。用实际用户路径检验减少的工作，复用 Matt Tracker、现有会话、检查点与安装锁。RC4 作为内部候选直接接手发行。GitHub 业务操作和 Orca 异常使用替身，宿主自动触发与两仓真实业务交付按项目跟进。
