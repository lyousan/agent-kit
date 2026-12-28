# bodapi #1238 · 单一工作流试用与切回

2026-12-28 · jsk 0.3.0 · [接入纠偏](issues/24-workflow-cutover.md) · [历史演练](issues/12-migration.md#两仓复现记录)

## 1. 在途任务

bodapi `e4b35653` 已锁定五个 jsk Skill 并接入 Codex 恢复 Hook。AGENTS.md 仍将新任务交给旧技能，Tracker 和角色规约继续指向旧执行、交付及脚本，派工树检出后先看到 Git 跟踪的旧入口。仅有恢复提示时迁移尚未完成。

由原协调者核对 #1238 的 jsk status、看板、Orca 派工和旧写者。沿用已确认的 Run、角色、并发上限和停止点，核实未决操作和实际工作树后继续。若已有旧写入，先核对结果与修改权，明确交接。把同一要求传入现有和新增工作包。Orca 负责执行会话，jsk 负责工作归属、接手、记录、独审和交付。历史标记由 jsk 读取。

## 2. 先切换入口，再验证业务

1. 在独立副本核对现有锁、项目导航、角色、派工模板、Tracker、Hook 和 CI。交还相关写权后，在独立迁移变更中替换默认导航。四个旧工作流移出技能发现路径。把项目验收、预设计、重规划、Heavy CI 和 PR 证据要求保存在项目文档里。仍被原生测试调用的脚本可以暂留在测试目录。切回依据取自迁移前的 Git 提交和锁。
2. 新工作树先保留本地修改，按项目锁运行上游冻结安装，再用 /jsk-setup 核对五入口、实际版本、加载路径及主工作区 Hook。检查新会话从导航、角色与派工包都能进入 jsk，旧指令已撤下。Git 管理的业务技能与锁外定制分别核实。
3. 核对历史评论和原计划，沿用 GitHub Tracker。从已有父票和派工继续，实际压缩、重启后用 /jsk-swarm 恢复原工作。保留已有草稿和人工修改。

## 3. 按 GitHub 原计划试用

以最新父票和计划评论为准。2026-12-28 已有四张原生子票，两波各一个 PR。

| Wave | 任务 | 重点 |
|---|---|---|
| 1 | #1239 Echo、#1240 专用权益、#1241 站址与缓存 | 独立树并行实施、唯一写者、整合和独审 |
| 2 | #1242 发布与自愈 | 直接依赖 #1239、#1240，前波核销后交付 |

启动前核对 test 临时权益与补给、站址持久配置及回退材料。双环境发布联验留在父票。

1. **接手与恢复。** 核实最早复核点、基线、角色和权限。首波由 Coordinator 按[父票派工规约](../../skills/jsk-swarm/references/commands.md#github-team)核对三个工作包，按原授权补齐缺项。记录 Run、Orca 派工、候选、待办与停止点。首次可复验候选产生后实际换会话一次，核实原写者停写、原 Run、派工与未决操作，验证无重复派工和重复评论。
2. **独审与 PR。** 全新只读 Reviewer 按 Spec、Standards、Ponytail View 执行 `/jsk-review`。按裁决返修并复审。干净候选运行 `just pr-preflight` 与 `node ops/ci/pr-scope-report.js --base origin/main`。每波一个 PR，首行 `Closes #本波子票`，保留唯一完整 Heavy 块、证据、首败、重试和回退。核实实际合并树与 Fast、Heavy 及适用 CI。评论、推送、PR、Heavy 打标、合并及环境发布分别按授权执行。
3. **核销。** 回读 main、子票 completed 与本波计划。获环境授权后先完成 test 全量同步与滚动发布。Owner 在 production TOML 启用 `[roles.api_service]`，核实配置编译结果、镜像与就绪状态，获生产窗口授权再联验。两环境分别留存脱敏清单、业务响应、`deployed / recorded`、体检、浏览器和缓存证据。父票逐项核销，生产待验期间保持开放。

## 4. 切回

停止新派工，核实各树停写、未决请求、候选、裁决与交接材料。交还后回读 held=false、pending=null 和占用。通过迁移前提交或独立 revert 恢复导航、原入口、匹配的锁与 Hook。核对 /hooks 实际来源、旧测试、计划行、评论和下一步，确认唯一写者再续接。业务环境回退按项目单独处理。

## 5. 试用后清理

- 逐棵树核实旧任务、旧会话及在途写入全部收尾。查找 `bodapi-skill-init`、`bodapi-spec`、`bodapi-implement`、`bodapi-pr` 和 `checkpoint.py`、`coordination.py`、`handoff.py` 的调用，包括文档链接、Hook、测试、CI 和本地自动化。保留历史评论标记及可读取的快照。
- 先迁移 `tests/workspace/quality/bodapi-checkpoint.test.js` 的有效覆盖。对照 #1217、#1238 验证历史读取、人工计划保护、过期 revision、响应丢失、并发编辑、跨会话接手和验证回执。确认项目内还有可运行的回归入口。
- 清理剩余的旧实现、测试副本与调用。保留 `bodapi-blog`、`bodapi-media`、`bodapi-landing`、`bodapi-product-bundle`、`tidy-workspace`、`todo` 和现有上游依赖。重跑冻结恢复、项目预检、独审和实际 CI。验收条件为活动调用方归零、新会话可接手、历史可读、回退可复现。
- 已合并后需回退时，先停写并核实现场。按逆序回退清理与入口迁移，核对试用前的导航、锁与 Hook。按回退后的锁恢复各树，复查旧测试和恢复提示，明确唯一写者后续接。保留业务 PR 和已发生的部署记录。
