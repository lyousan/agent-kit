# jsk 开发导航

jsk 只做能确定为 Agent 省事的工作。冲突交给 Agent 按实际改动处理。收益不明确的步骤、提示和限制，优先删去。

- jsk 自有 CLI、Runtime、Skill 脚本、测试与临时验证统一用 JavaScript（Node ESM，`.mjs`）。跨仓兼容性验证复用原项目读取器，jsk 运行只依赖本项目声明的工具。
- 选票、压缩或换会话时，读 [当前 Wave 计划](.scratch/jsk-v0.3/wave-plan.md)、[首版自举约定](.scratch/jsk-v0.1/wave-plan.md)、当前票与用户最新授权。计划顺序不授予下一票的执行权。
- 用固定副本开发 jsk 时，先读 `.agents/skills/jsk-swarm/SKILL.md`，从仓库根运行 `node .agents/skills/jsk-swarm/jsk.mjs status --json`。有在途 Run 时通过同一入口恢复，复核原停止点、待办、用户控制与写权。入口缺失时按 [05 的固定副本记录](.scratch/jsk-v0.1/issues/05-swarm.md) 核对版本与路径。
- 开发候选用 `node --test` 验证。试用候选时选独立目录或独立 clone，核对实际库路径。协议见 [Runtime](docs/runtime.md)，多人协作基线见 [v0.2 规格](.scratch/jsk-v0.2/spec.md)，两仓替换以 [v0.3 验收条件](.scratch/jsk-v0.3/wave-plan.md#必须保留的行为) 和当前票为准。
