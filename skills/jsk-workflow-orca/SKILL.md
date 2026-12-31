---
name: jsk-workflow-orca
description: 基于 Orca 与角色机制的多 Agent 执行工作流：纯调度器纪律、派工预设计、执行快照与恢复 Hook、三轴独审与收官闭环。
disable-model-invocation: true
---

# /jsk-workflow-orca

基于 **Orca**（`orca-cli` / `orchestration`）与 Matt / Ponytail 实践的执行层工作流。规划用 `/grill-me` + `/ponytail` + `/jsk-spec`，交付用 `/jsk-pr`，复盘用 `/retro` + `orca-insighter`。仅在用户显式调用 `/jsk-workflow-orca` 或要求多 Agent 编排/独立审查时激活；上游规划与下游交付（`/jsk-pr`、`$pr`、常规提交/建 PR）一律不自动过渡或反向拉起本工作流。

## 核心铁律（防压缩丢失）

- **纯调度器三不碰**：Coordinator 不跑全量构建/重型集成验证栈、不亲自解多文件合并冲突、不直接调用 `view_image` 看图（截图交只读子代理返纯文本）。
- **回执瘦身 & 禁贴长聊天**：Worker 日志落盘，仅回传 ≤20 行结构化回执；派工严禁粘贴历史长聊天。
- **Coordinator 主动交接**：Wave 收口、命中硬水位（默认 Codex `190k` / Agy `240k` 或窗口 `55%`）或 `compactionCount >= 1` 即同步快照、执行 `hook.mjs handoff` 并停手（软水位仅剩收尾/关 PR ≤20 请求可热会话直完，多 Run 并行将平行活跃 Run ID 写入 `--note`）。接棒依次跑 `checkpoint.mjs summary`、`orca orchestration run-use --id <run_id>`、`hook.mjs bind ... --role coordinator`。
- **事件等待**：派工成功即结束回合等 `worker_done` / `ask` 唤醒，禁 `sleep` 或脚本轮询 `inbox` / `worker-read` / `worker-show`。
- **停止与熔断**：用户叫停即停写汇报。同一 `R#` 过 Round 2 未清或同票连续两轮 `REQUEST_CHANGES` 未收敛，禁派第 3 个同设计 Fixer，按 [Coordinator 裁决](references/roles/coordinator.md#裁决与水位探测) 升级。自动独审最多 3 轮（首审 + 2 次复审）。
- **阶段会话隔离**：单会话不串跑 `/jsk-spec` → `/jsk-workflow-orca` → `/jsk-pr`，防多套 Skill 正文在压缩后永久重注。

## 1. 角色机制与 Orca 派工

按职责读取随包指引并优先叠加项目补充（先看 `AGENTS.md` 链接，缺省读 `docs/agents/<role>.md`）：
- [coordinator.md](references/roles/coordinator.md) · [implementer.md](references/roles/implementer.md) · [reviewer.md](references/roles/reviewer.md) · [fixer.md](references/roles/fixer.md)
- 多分支写入、DB 加外部副作用或跨票并行对接时，派工前参考 [pre-design.md](references/pre-design.md)。

派工前用 `orca agent installed --json` 核对执行端；**Scout 与机械取证验证显式传低价模型**（如 Codex `--model auto/gpt-6.2-sol` 或 Agy），仅重波架构预审与终审 Reviewer 用旗舰异模型；Implementer / Fixer 交接或返修按 [Coordinator 指引](references/roles/coordinator.md) 沿用原 `--agent` 与 `model` / `effort`（指定前用 `orca agent models --agent <agent> --json` 核验）。按 [Coordinator 指引](references/roles/coordinator.md) 建 Run、准备 Scout 交接包与派工元数据。
- Worktree 初始化优先从主树离线复用已校验 `.agents/skills/*`，升级主线后对活跃 worktree 同步 `just skills-install`；查编排走 `orca skills get orchestration`，盯 CI 用项目阻塞器或 `merge-gate.mjs --watch`。

## 2. 执行与停止点纪律

- 动手前或触发 Hook / 换会话恢复时先核对：① `AGENTS.md`、原票与最新 Wave 评论（优先 `checkpoint.mjs summary`）；② 用户约束、暂停状态与停止点；③ `git status`、`git diff`、`gh pr list --state all` 与 Orca 实际现场；升级 `agent-kit` 后核对仓内 `docs/agents/coordinator.md` / `AGENTS.md` 是否与纯调度器规则冲突。
- 严守用户停止点与暂停指令；用户改用更轻量指令（如 `$pr` / 仅建 PR）时立即终止编排按最新最小范围执行。

## 3. 三轴独立审查与收官

- 实施者、修复者与冲突改写者不终审自己的候选；独审与 `Must fix` 三项闭集、测试真实性 4 点审计、`Sibling Sweep Receipt` 见 [reviewer.md](references/roles/reviewer.md) 与 [fixer.md](references/roles/fixer.md)。
- 未命中闭集项直接 `checkpoint.mjs defer add` 暂存；全部子票合入与 `P` 场景核销后用 `defer list` + `defer resolve` 闭环，经用户裁决后再关父票。
- 移交 `/retro` 按 **Retro-to-Guard** 三类分诊：① 同类机械违规复发 `≥2` 波/票 → 沉淀为目标仓 1 秒确定性守卫；② 纯判断类 → 归 Reviewer 标准文档；③ 过时散文 → 删减。
- 收官后可按需使用 `/jsk-tidy-workspace` 盘点并清理已合入的 worktree 与临时栈。

## 4. 上下文恢复与非阻塞暂存机制

- **父票快照、进度行与非阻塞暂存（[scripts/checkpoint.mjs](scripts/checkpoint.mjs)）**：零依赖通用脚本，兼容 `<!-- jsk-* -->` 与历史 `<!-- <repo>-* -->` 标记，自带 `revision` 乐观锁与写后回读；`summary` 单次 API 拉取快照 + 活跃 Wave 行 + 暂存统计（默认 600 字截断，`--full` 全量），并自动绑定当前会话票号：

```sh
# 1) 单次恢复 9 行快照 + 活跃 Wave 行 + 暂存统计（--full 取消 600 字截断）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs summary 1238 [--full]
# 2) 保存 / 增量更新快照字段与单行 Wave 进度（默认预览，加 --apply 写回）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs save 1238 new draft.md
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs patch 1238 REVISION '下一步=交独立复审' --apply
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs row --issue 1238 --wave 1 --status '施工中' --revision REV --apply
# 3) 非阻塞项暂存与核销闭环（list 输出 1-based 序号，resolve 按序号或唯一子串）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer list 1238
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer add 1238 --source 'W2 #1240 R6' --kind 'Should fix' --summary '清理过期夹具' --revision REV --apply
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer resolve 1238 --match 1 --disposition '已随 PR #1250 清理' --revision REV --apply
```

快照固定 9 字段：`范围`、`约束`、`派工`、`候选`、`验收`、`审查`、`阻塞`、`裁决`、`下一步`。

**[会话 Hook](scripts/hook.mjs)** 跨 worktree 共享 `<git-common-dir>/jsk-sessions`。Agy 的 `bind`、`unbind`、`handoff` 须用内置 `run_command`，MCP `run_checks` 可能缺失会话 ID。

- Agy `SessionStart` 查 CHECKPOINT 与技能锁漂移，`PreInvocation` 按递增 `step_index` 恢复。AGY `PreInvocation` 与 Codex `PreToolUse` 优先按真实 token + 原子锁防重触发（支持 `JSK_SOFT_WARN_TOKENS` / `JSK_HARD_HANDOFF_TOKENS` 覆盖与 `=0` 关闭）：Coordinator 默认 Codex `140k/190k`、Agy `160k/240k`（或 55%，软提醒含收尾豁免）；Worker 默认 Codex `190k/230k`、Agy `260k/360k`；只读 `reviewer`/`scout` 自动识别并仅 `180k` 发收敛提醒、永不触发 `worker-wrap`（缺 token 时 AGY 走 `250KB`/`500KB`、Codex Coordinator 硬门走 `1.5MB` 兜底）。
- `--role coordinator` 或 `JSK_ROLE=coordinator` 启用硬护栏，拦截重型构建、轮询和文件写入（仅放行仓外 `/tmp/`、`/chat-scratch/`），压缩后或命中硬水位时禁新派工；临时关闭用 `JSK_COORDINATOR_GUARD=0`。
- `handoff` 聚焦同端新会话、更新双标签与卡片、记录 `handedOffTo` 防重并解绑。`doctor` 核对角色、授权、matcher、技能锁与最近触发。测试设 `JSK_HOOK_NO_RECORD=1` 跳过 `last-fire-<client>.json` 与 meta 写入。

```sh
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs bind '#1238' --role coordinator
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs handoff --label 'W4' --note '当前状态与下一步' [--rev REV]
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs unbind
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs doctor
```

- **Hook 挂载**：
  - **Codex**：仓内 Hook 按绝对 worktree 路径授权。将下方条目合入当前账号的 `$CODEX_HOME/hooks.json`（默认 `~/.codex/hooks.json`），在 `/hooks` 启用。新建 linked worktree 后用 `doctor` 核对授权，并在该树启动会话核实 Codex 触发时间，再移除仓内重复的 jsk 条目。
    `{"hooks":{"SessionStart":[{"matcher":"^(startup|compact|resume)$","hooks":[{"type":"command","command":"entry=\"$(git rev-parse --show-toplevel 2>/dev/null)/.agents/skills/jsk-workflow-orca/scripts/hook.mjs\"; if [ -f \"$entry\" ]; then node \"$entry\"; fi","timeout":5}]}],"PreToolUse":[{"matcher":"Bash|exec|exec_command|shell_command|write_stdin|apply_patch","hooks":[{"type":"command","command":"entry=\"$(git rev-parse --show-toplevel 2>/dev/null)/.agents/skills/jsk-workflow-orca/scripts/hook.mjs\"; if [ -f \"$entry\" ]; then node \"$entry\"; fi","timeout":5}]}]}}`
  - **AGY（推荐仓内 `.agents/hooks.json`）**：自动发现（`cwd` 为 `.agents/`），无需手动放行：
    `{"jsk-recovery":{"SessionStart":[{"type":"command","command":"if [ -f ./skills/jsk-workflow-orca/scripts/hook.mjs ]; then node ./skills/jsk-workflow-orca/scripts/hook.mjs; else printf '{}\\n'; fi","timeout":5}],"PreInvocation":[{"type":"command","command":"if [ -f ./skills/jsk-workflow-orca/scripts/hook.mjs ]; then node ./skills/jsk-workflow-orca/scripts/hook.mjs; else printf '{}\\n'; fi","timeout":5}],"PreToolUse":[{"matcher":"run_command|edit_file|write_file|mcp_agy-fast_fast_run_checks|mcp_agy-fast_fast_apply_edits","hooks":[{"type":"command","command":"if [ -f ./skills/jsk-workflow-orca/scripts/hook.mjs ]; then node ./skills/jsk-workflow-orca/scripts/hook.mjs; else printf '{}\\n'; fi","timeout":5}]}]}}`
