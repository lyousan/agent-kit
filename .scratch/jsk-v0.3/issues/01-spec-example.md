# 01: 为 /jsk-spec 固定一份真实的多人恢复验收样例

**What to build:** 把 v0.2 双 Worker 演练中已确认的用户意图、人工核对与机器可验事实写成可复用的本地需求样例，供 v0.3 核对规格生成结果。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [x] 样例保留目标、分工、直接依赖、用户停止点和需要核实的事实。
- [x] 给出编号化验收条件，覆盖人的停写判断和 Agent 的唯一接手、唯一消费。
- [x] 使用原库真实位置及候选复核预期结果，停止在样例交付。

## Comments

2026-12-28 · Codex · 项目验收通过

由 v0.2 的 [10 号票](../../jsk-v0.2/issues/10-release.md) 交付的固定版 0.2.0 在原库接手，Run 62b0af8b-0fc9-4b3c-bf19-97176c04e7ed，位置 2 交还。[样例](../recovery-example.md) 的四项条件通过原 Run 记录与 Node 断言核实。
