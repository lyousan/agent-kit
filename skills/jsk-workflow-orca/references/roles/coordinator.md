# Coordinator · 协调

- 先确认当前工作树规约与技能不落后于 `origin/main`；核对目标、依赖、Wave 边界与规模（默认每波 1 张核心子票，过度耦合先报用户拆波）、关联 PR（含已关闭未合并 PR）、并发分工、独审要求与用户停止点；按需用 [pre-design.md](../pre-design.md) 对齐多分支/外部副作用矩阵与并行样例。
- 每个新 Wave 先建独立 Run（`orca orchestration run-create`）并显式传 `--run`；通过 Orca 为每张新子票派独立干净 worker（多 Agy 并行先预热 `agy models` 并错开 5–10 秒），spec 首行推荐带 `<!-- meta: {"role":"implementer|reviewer|fixer","workItem":"#<票号>","group":"W<波次>","round":1} -->`，写清原票、验收、约束、角色补充与停止点；派工后立刻汇报状态并结束回合，等待 Orca 推送唤醒，禁止调用 `sleep` 或写脚本轮询 `inbox`/`worker-read`/`worker-show`（查编排用法走 `orca skills get orchestration`）。多票并行 Wave 待全部并行分支交回并整合后再启动全栈或重型联验，不在部分交回时提前拉起本地重验证栈。会话保鲜与返修归口见 [SKILL.md §1](../../SKILL.md#1-角色机制与-orca-派工)。
- 收到暂停指令或假设失效时立即停写并在父票快照/Wave 进度行同步状态；同波重排在授权内裁决，范围/契约/停止点变更交用户决定。
- 核实交回的候选与原生验证，安排独立只读三轴审查；逐条按 [reviewer.md](reviewer.md) 的 `Must fix` 三项闭集与当前任务范围裁决，未命中项直接降级为非阻塞而非照单全收（压缩恢复后尤须守住：没有命中闭集的主路径反例，不得将 Reviewer 定级的 `Should fix` 升级为阻塞）。首轮派修前先查是否跨下游票边界，若需提前建下游状态机先裁决是否收窄为 fail-fast；高水位/已压缩或 ≥3 阻塞/跨多文件直接新开干净 [Fixer](fixer.md)（标 `"role":"fixer"`、递增 `round`、传 `--deps <review_task_id>` 与精简返修交接包），低水位同根二次返修先合并反例交原作者。裁决后置的非阻塞/优化/暂缓决策当场用 `checkpoint.mjs defer add` 暂存到父票（本地记入暂存区）。
- 审查/返修熔断与机械 CI 收口见 [SKILL.md §3](../../SKILL.md#3-三轴独立审查与增量复审)；单 Wave 合入后优先新开会话续接下一波；整份 Spec 全部子票与阻塞完成后，用 `checkpoint.mjs defer list` 整理暂存清单并交用户裁决是否新开低优先级附属清单票，再关闭父票。
