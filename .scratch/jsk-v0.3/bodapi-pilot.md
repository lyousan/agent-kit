# bodapi #1238 · 接入 jsk、试用与旧流程退役

2026-12-28 · 试用候选 `0.3.0-rc.3` · [Hook 验收](issues/17-hook-pilot.md) · [两仓切回演练](issues/12-migration.md#两仓复现记录)

## 1. 安装并开始试用

先确认 GitHub 安装来源已包含 RC3。用最新 `origin/main` 创建独立 bodapi clone，在 Orca 中打开。Codex 0.180.0 从主工作区加载项目 Hook，独立 clone 可以把试用限制在该组工作树。根目录运行以下命令，选择全部五个 jsk 技能。

```sh
npx skills@latest add lyousan/agent-kit -a universal --no-lockfile
```

在新会话中运行以下指令。

```text
/jsk-setup 用 #1238 试用 jsk，沿用 bodapi 的项目约定和 Matt 技能，预览切换 Codex 恢复 Hook，保留旧流程供切回。
```

在独立 clone 的主工作区核对差异并确认切换。用 Codex `/hooks` 核准新定义，确认只有一套工作流恢复入口。用 `/jsk-spec #1238 复用原票，先给我看拆票和 Wave 计划` 开始规划。

## 2. Agent 负责的接入核对

- 试用时用 `--no-lockfile` 将安装变更留在本地，记录来源提交和实际版本。已有同名定制先保留。试用目录由 Git 忽略，各工作树核对相同内容。正式接入时通过上游 CLI 安装并提交锁。
- 核对 status、项目角色、主仓、多远端基线与写者。新工作树按项目原锁补齐已有依赖，缺项先核对来源和本地修改。每棵树的旧绑定在各自 Git 目录的 `bodapi-implement/`。旧写者先交还。#1238 的派工、审查记录、状态写回与交付只用 jsk，保留 bodapi 的业务规则与原生测试。新会话避开旧绑定，压缩后用 `/jsk-swarm 继续 #1238` 恢复。
- 试用期间 `doctor` 会把锁外的本地技能标为 UNMANAGED。核对本次新增的五个目录、来源摘要和加载版本，保留原导航。单独记录 .codex/hooks.json 的试用改动，提交业务 PR 前核对暂存范围。每棵派工树恢复同版技能，核对 /hooks 来源。用真实会话触发压缩和重启，检查 Run、派工和最新 status。历史提醒可能保留原状态。
- 在 `8d526353` 的独立 clone 中，用 skills 1.12.2 从本地源码安装，默认新增 5 项且保留原 48 项，Team 预览复用 14 项。使用试用参数后原锁逐字节一致、Git 干净，直接读取 #1238 成功。Git 来源的冻结恢复在本机镜像验证。

## 3. 以 #1238 验证交付

截至 2026-12-28，#1238 为 open、ready-for-agent，9 项验收，无原生子票、阻塞边或评论。RC 的单票 frontier 包含 #1238。按业务主题、分支及票号重查所有状态的 PR、子票与主线。完整派工和 PR 流程需要原生父子关系与唯一计划行。复用原票，保留正文和人工计划。

**先核对 test 余量。** 票中记载临时权益于北京时间 2027-01-04 10:26 到期，复验时剩 8 积分，可能提前耗尽。由运维核实现状、可持续时长及临时补给方案。站址手工补丁也会被完整同步替换，首次同步前先确认持久配置与回退材料。

| 建议波次 | 子票草案 | 合入与联验边界 |
|---|---|---|
| 1 | T01 内部产品和长期权益 | 幂等初始化和迁移，隐藏与专用授权分开验收。覆盖管理员、公开面、直达与热缓存、普通客户、历史账务和存量授权。核对跨环境隔离、临期、耗尽、补给、轮换和回退。保留可用的旧探针至替代路径已验证 |
| 2 | T02 网关、发布与自愈探针，依赖 T01 | 本环境专用身份经网关命中内网 Echo，核实 200 和业务响应、计量、无额外公开入口。用隔离环境或 test 验证缺配置、失效和错误响应能阻止误报，恢复后同清单成功。明确切换与回退时机 |
| 3 | T03 双环境站址与缓存，可提前准备 | 按 ADR-0002 持久传递站址。验证完整同步、重建、重启、定向缓存刷新、冷热门页及索引链接，复核 test 的隔离头、robots、站点地图和 production 的主域。与 T02 共用的部署配置指定唯一写者 |

以上为施工建议。发布规划前确认每波可独立合入，若探针强制启用会阻断现有发布，先确定兼容切换顺序。第 9 项双环境发布联验留在父票，跟踪至实际部署完成。

```sh
node .agents/skills/jsk-swarm/jsk.mjs spec --task .scratch/1238-jsk/spec.md --repo lyousan/bodapi --parent 1238 --refresh --json
```

独立副本用临时三票草案只读验证，匹配原父票 #1238，首个拟执行操作为创建 T01。正式草案逐项覆盖 9 项验收后再预览。获发布授权后按 [规格发布规约](../../skills/jsk-spec/SKILL.md#增量发布) 逐项补子票、原生关系和六列计划，回读实际编号和评论 revision，交还发布 Run。以实际编号替换 `CHILD_NUMBER`。

```sh
node .agents/skills/jsk-swarm/jsk.mjs context --task '#1238' --repo lyousan/bodapi --wave 1 --only CHILD_NUMBER --coordinate 1 --refresh --json
```

1. **接手与恢复。** 核实最早复核点、基线、角色和权限。首波由 Coordinator 按[父票派工规约](../../skills/jsk-swarm/references/commands.md#github-team)派一位 Implementer。记录 Run、Orca 派工、候选、待办与停止点。首次可复验候选产生后实际换会话一次，核实原写者停写、原 Run、派工与未决操作，验证无重复派工和重复评论。
2. **独审与 PR。** 全新只读 Reviewer 按 Spec、Standards、Ponytail View 执行 `/jsk-review`。按裁决返修并复审。干净候选运行 `just pr-preflight` 与 `node ops/ci/pr-scope-report.js --base origin/main`。每波一个 PR，首行 `Closes #本波子票`，保留唯一完整 Heavy 块、证据、首败、重试和回退。核实实际合并树与 Fast、Heavy 及适用 CI。评论、推送、PR、Heavy 打标、合并及环境发布分别按授权执行。
3. **核销。** 回读 main、子票 completed 与本波计划。获环境授权后先完成 test 全量同步与滚动发布。Owner 在 production TOML 启用 `[roles.api_service]`，核实配置编译结果、镜像与就绪状态，获生产窗口授权再联验。两环境分别留存脱敏清单、业务响应、`deployed / recorded`、体检、浏览器和缓存证据。父票逐项核销，生产待验期间保持开放。

## 4. 中途切回与完成后清场

1. 停止新派工，逐人确认停写或可靠隔离。保存工作树、分支、候选、未提交差异、未读消息、裁决和下一步。结果不明时保留占用，按原请求核实 Orca、评论、推送、PR、Heavy、合并和部署。暂停中的 Run 单独核实取消或继续授权。
2. 核清后按原 Run 交还，回读每棵树的 status、相关 Run 和看板，检查 `held=false`、`pending=null`、相关占用与在途派工均已清零。用旧 `checkpoint.py summary 1238` 对照 jsk 刷新结果，核对计划行、执行评论、PR、候选、下一步和停止点。差异由协调者核实并补交接记录。
3. 在试用 clone 主工作区用 `/jsk-setup 切回原来的 Codex Hook`，核对文件与切换前逐字节一致、/hooks 来源及信任。遇到人工修改先保留现场，核实差异。核对安装清单和摘要，只移出本次新增且内容未变的试用目录。保留原有技能、锁、Git 历史、指针和 Runtime 数据。重跑 `node --test tests/workspace/quality/bodapi-checkpoint.test.js`，验证旧入口可读。若需要继续旧流程，经授权后从新会话重新绑定。业务部署回退由项目按环境单独处理。

## 5. #1238 完成后，分两个 PR 退役

### PR A · 默认接入

- 按项目约定先建 Issue。记录切换前提交、原锁、导航、Hook、各工作树的忽略文件与回退负责人。远端包含该版本后用 `npx skills@latest add lyousan/agent-kit` 安装，核对五个条目的来源、提交和摘要。在新工作树用 `npx skills@latest install --frozen-lockfile` 验证项目锁和实际运行。
- 用 `/jsk-setup` 引导新树，`/jsk-spec` 接规格，`/jsk-swarm` 接派工与恢复，`/jsk-review` 接独审，`/jsk-pr` 接交付。更新 AGENTS、repo-layout、issue-tracker 和角色文档。把预设计、重规划、返修、同树 Heavy、过期 CI 和项目验收规则留在受跟踪的 bodapi 文档中。
- Codex 的 compact/resume 改接同版 `jsk.mjs hook`。旧实现保留供切回。干净 clone、新 worktree、已有本地技能修改三种现场分别验证冻结恢复、同名冲突保护、真实宿主压缩与重启、关闭 Hook 后手工恢复。验证一次切回，再从安装说明复现接入。

### PR B · 删除旧实现

- 逐棵树核实旧任务、旧会话及在途写入全部收尾。查找 `bodapi-skill-init`、`bodapi-spec`、`bodapi-implement`、`bodapi-pr` 和 `checkpoint.py`、`coordination.py`、`handoff.py` 的调用，包括文档链接、Hook、测试、CI 和本地自动化。保留历史评论标记及可读取的快照。
- 先迁移 `tests/workspace/quality/bodapi-checkpoint.test.js` 的有效覆盖。对照 #1217、#1238 验证历史读取、人工计划保护、过期 revision、响应丢失、并发编辑、跨会话接手和验证回执。确认项目内还有可运行的回归入口。
- 删除上述四个旧技能目录以及已替换的调用。保留 `bodapi-blog`、`bodapi-media`、`bodapi-landing`、`bodapi-product-bundle`、`tidy-workspace`、`todo` 和现有上游依赖。重跑冻结恢复、项目预检、独审和实际 CI。验收条件为活动调用方归零、新会话可接手、历史可读、回退可复现。
- 已合并后需回退时，先停写并核实现场。通过独立 revert PR 先恢复 B 删除的实现，再按需回退 A 的导航、锁与 Hook。按回退后的锁恢复各树，复查旧测试和恢复提示，明确唯一写者后续接。保留业务 PR 和已发生的部署记录。
