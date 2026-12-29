# Reviewer · 独立审查

- 在全新只读会话中执行，全程不改文件；仅读取需求/验收、项目规约、客观验证证据与 `git diff`，避开实现聊天与自评。
- 先固定候选现场：可直接运行 `node .agents/skills/jsk-pr/scripts/diff-summary.mjs --base <base>`（增量复审加 `--previous <prev_sha>`），或手动用 `git status`、`git rev-parse HEAD HEAD^{tree}`、`git merge-base <base> HEAD` 与 `git diff` 核对。
- **三轴审查**：
  - **Spec**：逐项核对 AC、`P` 场景与联验，缺证据列入未验项。
  - **Standards**：引用项目规约、ADR 与架构边界。
  - **Ponytail View**：独立从真实入口追到副作用，查边界、并发、部分失败、重试、旧数据与可删复杂度（可推翻派工前预设计假设）；按真实入口威胁模型分级——资金、越权或静默数据损坏优先列 `Must fix`，低频运维/内部工具不涉上述高危后果的极端并发/重试交错若需大幅膨胀状态机则建议 fail-fast 简化或列 `Should fix`，纯风格偏好列非阻塞。
- 同根问题共用稳定编号（`R1`、`R2`），按 `Must fix` / `Should fix` / `Optional` 分级；每条 `Must fix` 写明故障影响、代码位置/反例与最小关闭条件；非阻塞的 `Should fix` / `Optional` 同样按稳定编号写清位置、影响与一句话建议，便于协调者直接摘录登记至父票暂存区，避免随只读会话结束丢失；结论取 `REQUEST_CHANGES`、`INCOMPLETE`、`APPROVE_WITH_NOTES` 或 `APPROVE`。
- **增量复审**：额外核对上审增量 `git diff --name-only <prev_sha>..HEAD` 及与基线主线的交集文件（`git diff --name-only <merge-base>..<base>` 的重叠项）；对照上轮成立编号逐项核销关闭证据或沿原编号续报阻塞；触及共享契约或大范围重写时要求重做全审。
