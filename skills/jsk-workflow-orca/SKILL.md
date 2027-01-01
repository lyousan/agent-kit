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
- 派工后等 `worker_done` / `ask` 唤醒。可单次查收 inbox、查看 worker-show、查帮助或短重试 1–5 秒，禁循环轮询。
- 用户叫停即停写汇报。驳回或交回先按 [Coordinator 裁决](references/roles/coordinator.md#裁决与水位探测) 判断停派，再选 Fixer。
- 规划、施工、交付分会话。每波由一个独立 [交付会话](../jsk-pr/SKILL.md) 承接全部 PR，各自核对 base、head、CI 与合并证据。

## 1. 角色机制与 Orca 派工

按职责读取随包指引并优先叠加项目补充（先看 `AGENTS.md` 链接，缺省读 `docs/agents/<role>.md`）：
- [Coordinator 派工、交接与多 Run 恢复](references/roles/coordinator.md) · [implementer.md](references/roles/implementer.md) · [reviewer.md](references/roles/reviewer.md) · [fixer.md](references/roles/fixer.md)
- 多分支写入、DB 加外部副作用或跨票并行对接时，派工前参考 [pre-design.md](references/pre-design.md)。

编排命令查 `orca skills get orchestration`，CI 用项目阻塞器或 `merge-gate.mjs --watch`。

## 2. 执行与停止点纪律

- 动手前或触发 Hook / 换会话恢复时先核对：① `AGENTS.md`、原票与最新 Wave 评论（优先 `checkpoint.mjs summary`）；② 用户约束、暂停状态与停止点；③ `git status`、`git diff`、`gh pr list --state all` 与 Orca 实际现场；升级 `agent-kit` 后核对仓内 `docs/agents/coordinator.md` / `AGENTS.md` 是否与纯调度器规则冲突。
- 用户改用更轻量指令（如 `$pr` / 仅建 PR）时立即终止编排按最新最小范围执行。

## 3. 三轴独立审查与收官

- 实施者、修复者与冲突改写者不终审自己的候选；独审与 `Must fix` 三项闭集、测试真实性 4 点审计、`Sibling Sweep Receipt` 见 [reviewer.md](references/roles/reviewer.md) 与 [fixer.md](references/roles/fixer.md)。
- 未命中闭集项直接 `checkpoint.mjs defer add` 暂存；全部子票合入与 `P` 场景核销后用 `defer list` + `defer resolve` 闭环，经用户裁决后再关父票。
- 移交 `/retro` 按 **Retro-to-Guard** 三类分诊：① 同类机械违规复发 `≥2` 波/票 → 沉淀为目标仓 1 秒确定性守卫；② 纯判断类 → 归 Reviewer 标准文档；③ 过时散文 → 删减。
- 收官后可按需使用 `/jsk-tidy-workspace` 盘点并清理已合入的 worktree 与临时栈。

## 4. 上下文恢复与非阻塞暂存机制

- **父票快照、进度行与非阻塞暂存（[scripts/checkpoint.mjs](scripts/checkpoint.mjs)）**：零依赖通用脚本，兼容 `<!-- jsk-* -->` 与历史 `<!-- <repo>-* -->` 标记，自带 `revision` 乐观锁与写后回读；`summary` 单次 API 拉取快照 + 活跃 Wave 行 + 暂存统计（默认 600 字截断，`--full` 全量），并自动绑定当前会话票号：

```sh
# 恢复
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs summary 1238 [--full]
# save 直接保存整篇，patch 和 row 默认预览，加 --apply 写回
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs save 1238 new draft.md
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs patch 1238 REVISION '下一步=交独立复审' --apply
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs row --issue 1238 --wave 1 --status '施工中' --revision REV --apply
# 非阻塞项暂存与核销闭环（list 输出 1-based 序号，resolve 按序号或唯一子串）
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer list 1238
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer add 1238 --source 'W2 #1240 R6' --kind 'Should fix' --summary '清理过期夹具' --revision REV --apply
node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs defer resolve 1238 --match 1 --disposition '已随 PR #1250 清理' --revision REV --apply
```

快照固定 9 字段：`范围`、`约束`、`派工`、`候选`、`验收`、`审查`、`阻塞`、`裁决`、`下一步`。

增量写入仅在本次调用内发现无关并发变动且目标未变、身份唯一时重算一次。过期输入、整篇覆盖冲突、目标变化或条目换序先重读再裁决。GitHub 读写仍有竞态，父票尽量单人写。Git stash 冲突留在原树处理。

**[会话 Hook](scripts/hook.mjs)** 用 `<git-common-dir>/jsk-sessions` 跨树共享。Worker 自动识别角色，无需手动绑定。

- Agy 在 `PreInvocation` 按递增 `step_index` 恢复。与 Codex `PreToolUse` 均按真实 token 和原子锁提醒一次。阈值可用 `JSK_SOFT_WARN_TOKENS` / `JSK_HARD_HANDOFF_TOKENS` 覆盖（0 关闭）。
- Coordinator 交接见角色页。Worker 软提醒 / 收尾为 Codex 190k/230k、Agy 260k/360k。只读 Reviewer / Scout 仅 180k 提醒收敛。缺 token 时 Agy 回退到 250KB/500KB，Codex Coordinator 硬门回退到 1.5MB。
- `--role coordinator` 或 `JSK_ROLE=coordinator` 启用构建、轮询与仓内写保护。压缩或硬水位后禁新派工。临时关闭用 `JSK_COORDINATOR_GUARD=0`。
- 漂移只告警，缺入口或旧脚本可能静默。测试用 `JSK_HOOK_NO_RECORD=1` 跳过触发记录。

```sh
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs bind '#1238' --role coordinator
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs handoff --label 'W4' --note '当前状态与下一步' [--rev REV]
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs unbind
node .agents/skills/jsk-workflow-orca/scripts/hook.mjs doctor
```

安装、升级或查漏触发时见 [双端挂载与验收](references/hooks.md)。
