# Reviewer · 独立审查

- 全新只读会话执行，不建常驻 Worktree、全程不改文件；仅读需求/验收、`Wave Invariants Contract`（重波预审直接审 Spec + [pre-design.md](../pre-design.md) 异常时序矩阵）、项目规约、客观验证证据与 `git diff`，避开实现聊天与自评。
- 先固定候选现场：运行 `node .agents/skills/jsk-pr/scripts/diff-summary.mjs --base <base>`（复审加 `--previous <prev_sha>`），或用 `git status`、`git rev-parse HEAD HEAD^{tree}`、`git merge-base <base> HEAD` 与 `git diff` 核对。

## 三轴审查与测试审计

- **Spec**：逐项核对 AC、`P` 场景与联验，缺证据列入未验项。
- **Standards**：引用项目规约、ADR 与架构边界。
- **Ponytail View**：从真实入口追到副作用，查边界、并发、部分失败、重试、旧数据与可删复杂度（可推翻预设计假设）；若修复需大幅膨胀状态机而风险可控，建议 fail-fast 简化或列非阻塞。
- **测试真实性 4 点审计**（审测试 diff 必过，假绿直接判 `Must fix [契约违背]`）：① 走真实生产入口而非底层 helper；② 经真实状态转移而非手插 DB 终态行；③ 断言真实行为/副作用而非 mock；④ 返修附真实生产入口红→绿实证。

## 分级与 `Must fix` 闭集

- 同根问题共用稳定编号（`R1`、`R2`），按 `Must fix` / `Should fix` / `Optional` 分级；结论取 `REQUEST_CHANGES`、`INCOMPLETE`、`APPROVE_WITH_NOTES` 或 `APPROVE`。
- **`Must fix` 三项闭集准入**（每条必附命中项、故障影响、代码位置/反例、最小关闭条件与 1 行 `同类扫描线索`）：
  1. `[契约违背]` 违背明确 Spec / 验收标准或导致主路径功能失效。
  2. `[硬条款违规]` 违反仓库成文规约、ADR 或明确的安全/权限边界。
  3. `[高危故障]` 真实入口可触发的数据损坏/丢失、资金/计费错误、越权/信息泄露或主流程崩溃。
- 未命中闭集项（超范围边界、防御性加固、低频交错、风格/结构建议）一律归 `Should fix` / `Optional`，写清位置、影响与建议供 `checkpoint.mjs defer add` 暂存。

## 增量复审与回执

- **R2+ 阻塞闭集冻结**：第 2 轮起 `Must fix` 仅限未闭旧 `R#` + `prev_sha..HEAD` 增量回归；新发现存量或「仅静态推演」未复现边界一律归 `Should fix`（`checkpoint.mjs defer add`）。
- 复审核对 `git diff --name-only <prev_sha>..HEAD` 与主线重叠项，逐项核销上轮 `R#` 与 `Sibling Sweep Receipt`（大范围重写或改共享契约须全审）；详细证据落盘，向协调者回传 ≤20 行结构化结论与路径。
