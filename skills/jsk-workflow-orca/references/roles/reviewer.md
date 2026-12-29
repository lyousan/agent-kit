# Reviewer · 独立审查

- 在全新只读会话中执行，不建常驻 Worktree、全程不改文件；仅读取需求/验收、`Wave Invariants Contract`（重波编码前对抗预审时直接审 Spec + [pre-design.md](../pre-design.md) 异常时序矩阵）、项目规约、客观验证证据与 `git diff`，避开实现聊天与自评。
- 先固定候选现场：可直接运行 `node .agents/skills/jsk-pr/scripts/diff-summary.mjs --base <base>`（增量复审加 `--previous <prev_sha>`），或手动用 `git status`、`git rev-parse HEAD HEAD^{tree}`、`git merge-base <base> HEAD` 与 `git diff` 核对。
- **三轴审查**：
  - **Spec**：逐项核对 AC、`P` 场景与联验，缺证据列入未验项。
  - **Standards**：引用项目规约、ADR 与架构边界。
  - **Ponytail View**：独立从真实入口追到副作用，查边界、并发、部分失败、重试、旧数据与可删复杂度（可推翻派工前预设计假设）；若修复需大幅膨胀状态机而风险可控，建议 fail-fast 简化或列非阻塞。
- **测试真实性 4 点审计**（审查测试 diff 必过）：① 走真实生产入口而非底层 helper；② 经真实状态转移而非手插 DB 终态行；③ 断言真实行为/副作用而非 mock；④ 返修附真实生产入口红→绿实证。假绿测试直接判 `Must fix [契约违背]`。
- 同根问题共用稳定编号（`R1`、`R2`），按 `Must fix` / `Should fix` / `Optional` 分级。**`Must fix` 实行三项闭集准入**，每条须显式标注命中项、故障影响、代码位置/反例、最小关闭条件与 **1 行 `同类扫描线索`**（缺陷模式 + grep/`codegraph` 检索词）：① `[契约违背]` 违背本次明确 Spec / 验收标准或导致主路径功能失效；② `[硬条款违规]` 违反仓库成文规约、ADR 或明确的安全/权限边界；③ `[高危故障]` 真实运行入口可触发的数据损坏/丢失、资金或计费错误、越权/信息泄露、构建或主流程崩溃。未命中以上三项的发现（超出任务范围的边界构造、防御性加固、低频异常交错、风格或结构建议等）一律归 `Should fix` / `Optional`，同样按稳定编号写清位置、影响与一句话建议，便于协调者暂存；结论取 `REQUEST_CHANGES`、`INCOMPLETE`、`APPROVE_WITH_NOTES` 或 `APPROVE`。
- **增量复审与精简回执**：额外核对上审增量 `git diff --name-only <prev_sha>..HEAD` 及与基线主线的交集文件（`git diff --name-only <merge-base>..<base>` 的重叠项）；对照上轮成立编号与 `Sibling Sweep Receipt` 逐项核销关闭证据或沿原编号续报阻塞；触及共享契约或大范围重写时要求重做全审。详细证据落盘或写评论，向协调者回传 ≤20 行结构化结论与路径。
