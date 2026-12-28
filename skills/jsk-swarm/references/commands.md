# 命令与授权规约

以下 `jsk` 代表 `node .agents/skills/jsk-swarm/jsk.mjs`。未通过项目链接加载时，使用所读 SKILL.md 旁入口的绝对路径。普通目录默认以当前目录为根，可传 `--root DIR`。票据路径相对项目根。加 `--json` 读取结构化结果。将占位符替换为实际值，带空格的参数加引号。

## 接入、重试和诊断

```text
jsk init
jsk init --preset daily --dry-run --json
jsk init --preset daily --yes --version HASH --json
jsk init --skill jsk-swarm --yes
jsk init --workflow --ignore --dry-run --json
jsk init --workflow --tracker github --repo owner/repo --dry-run
jsk init --workflow --skill triage --dry-run
jsk context --json
jsk init --skill tdd,pr --dry-run
jsk init --source ./vendor/skills --skill tdd --offline --dry-run
jsk init --source ./vendor/tdd/SKILL.md --source ./vendor/codebase-design --dry-run
jsk init --offline --frozen-lockfile --dry-run --json
jsk init --offline --frozen-lockfile --yes --version HASH --json
jsk init --refresh --frozen-lockfile --dry-run --json
jsk init --refresh --frozen-lockfile --yes --version HASH --json
jsk init --source owner/repo --refresh --skill example --dry-run
jsk doctor --offline --json
```

交互终端先选择，再一次确认整份差异。`--dry-run` 只读，优先于 `--yes`。自动化和 JSON 模式用 `--yes` 才应用，缺少选择返回 `MISSING_SELECTION` 和可选名称。分开预览与应用时，将预览的 `version` 作为 HASH 传回，保持选择和来源一致。按 `--skill` 自选，逗号分隔或重复传参。单目录或单文件可直接选中，集合需指定选择。以 `./` 明确本地路径。仓外目录导入项目的 `vendor/skills/`。

从仓库用 `skills add` 安装后，jsk-swarm 自带 CLI 与运行脚本。用 `node .agents/skills/jsk-swarm/jsk.mjs status --json` 核对实际库。项目按原锁恢复使用 `npx skills install --frozen-lockfile`。已安装的入口和项目导航配置可直接用 Node 运行。需要通过 init 追加技能时，固定包内置上游安装器，独立 Skill 在临时目录用 npm 准备 skills@1.11.0，离线仅使用缓存。源码开发按包锁运行 `npm ci`。

安装通过 `skills@1.11.0` 准备项目级 universal 副本。工作树互斥文件为 `.jsk/init.lock`，进程退出后自动释放锁。遇到 `INIT_BUSY` 等当前安装结束，重新预览。预览变化或本地修改时先核对冲突。中断后运行 `doctor`，再用原选择重新预览并确认。准备期间中断需重新准备，官方锁已发布时只补缺失目录。旧的预览版本只适用于原现场。

Daily 使用 Matt 固定提交 `49dd158d1076134a641b33efb035946536778336` 的审核清单。显式来源替代默认来源。其他 GitHub 仓库用 `owner/repo` 或 `owner/repo@完整提交号`，显式 `--refresh` 通过 gh 只读获取目录和技能头。`--offline` 仅核对本地材料，缺少已安装副本时须提供本地来源。自有技能可在 SKILL.md 的 `metadata` 下用 `jsk-requires: "one,two"` 显式声明必需项。模板、脚本、致谢和用户触发限制随原技能保留。

核对 `skills[].action`、`issues` 和 `problems`。有阻塞时退出码为 1，优先核实路径、版本和本地改动。旧锁在副本中预演迁移。`doctor` 检查项目锁、安装副本、本地来源和可见的全局目录。客户端实际加载项以宿主为准。

### 冻结恢复

每棵工作树从自己的根目录预览。在线选 --refresh，离线选 --offline。在线确认后在独立目录用 skills 1.11.0 按 v2 锁恢复固定提交。v1 缺失条目在临时目录从原来源准备，逐项核对原路径、名称和旧摘要。源已变化时保留项目现场，找回对应版本后重试。锁文件始终沿用原文。doctor 的 LEGACY_LOCK 提醒另行迁移。

把完整工具包放到 `~/.local/share/jsk/<版本>`，从项目根用其中的 `bin/jsk.mjs` 操作。首次安装用本地来源。恢复时带齐项目的 v2 `skills-lock.json` 和原相对路径下的技能源。先用上面的冻结预览查看整份锁。已匹配副本复用，缺失的本地技能标为新增。缺少远端副本、材料变化或条件依赖缺失会阻止整批应用。按原确认版本恢复后，核对锁原文和 `doctor --offline`。中断后重新预览剩余项。

### 项目工作流

单独选择技能只处理安装。加 `--workflow` 选中 jsk-swarm 和项目导航，沿用现有任务约定。新项目默认 `--tracker local`，GitHub 用 `--tracker github --repo owner/repo`。加 `--ignore` 才补充 `/.jsk/`，选用 triage 才补标签表。Matt 的 `/setup-matt-pocock-skills` 由用户显式调用。

核对 `workflow.files` 中的路径、原文摘要、插入位置和新增内容，用相同选择加 `--yes --version HASH` 应用。已有文档按原文复用。中断后重新预览缺项。已有 CLAUDE.md 时优先在其中补链接，其次使用 AGENTS.md。支持两个文件内的 Matt 小节和明确标注 Issue tracker、Domain docs、Triage labels 的项目内 Markdown 链接。其他布局交给 Agent 读原文核实。

用 `context` 或 `context --task FILE` 查看 `rules`。文档路径相对项目根，`summary` 是开头摘录。按 Matt 五行表的前两列映射角色和实际标签。核实 `pending` 后在 `accept --verified` 写明文件路径、核对结论及用户授权出处。自定义表或多远端也要核对。项目约定在认领后变化时，用原 Run 恢复并重读。缺失的必读材料先找回。

## 读取本地任务图

项目导航中的 Coordinator、Implementer、Reviewer、Fixer 链接按角色列入 rules.documents。某角色没有链接时读取已有的 `docs/agents/<小写角色名>.md`。按 rules.baselines 的出处核对实际交付基线，使用 git rev-parse --verify 'REMOTE/main^{commit}' 定位提交。分别核对 GitHub 主仓、远端和基线，将实际选择与依据记入 --verified。

```text
jsk context --task .scratch/import/spec.md --only 01,02 --json
jsk context --task .scratch/import/issues/01-read.md --only 01,02 --json
jsk accept --task .scratch/import/issues/01-read.md --only 01,02 --version HASH --owner SESSION --source SOURCE --scope SCOPE --stop STOP
```

授权限制到指定票时，用 `--only` 列出允许的编号，预览和认领保持一致。全图读取时可省略。输入单票时只返回该票的可选情况。范围外的依赖仍参与核对。Wave、停止点和用户原意由 Agent 对照原文解释。

- `frontier` 列出可选文件路径。取 `tickets` 中对应票的 `version` 用于单票认领。版本涵盖规格、所选票、依赖和范围，遇到 TASK_CHANGED 重新预览。用 `reasons` 和 `chain` 定位受阻原因。
- 同功能目录的 `issues/NN-*.md` 使用编号或完整标题引用。多项用逗号分隔，标题含逗号时优先用编号。标题、状态和依赖有歧义时先核实。
- 脚本识别本仓库的核销格式。验收框全勾选且 `## Comments` 内有独立的“项目验收通过”结论行，可带“日期 · 结论人 · ”前缀。Agent 要按项目约定核对结论人、候选和依据。其他关闭约定需要人工核实。图内有阻塞时保留原票，`--verified` 仅供独立单票使用。

## 只读接手 GitHub Issue

```text
jsk context --task '#128' --json
jsk context --task '#128' --repo owner/repo --refresh --json
jsk accept --task 'owner/repo#129' --refresh --version HASH --owner SESSION --source SOURCE --scope SCOPE --stop STOP
jsk resume --run ID --through N --owner SESSION --source AUTHORIZATION --takeover EVIDENCE --stopped --refresh
```

- 仓库取自导航指向的任务约定，默认 `docs/agents/issue-tracker.md`，识别明确 GitHub 主仓、GitHub Issues 或 `--repo` 引用。多个候选时先核实再明确选择。缺少约定时使用用户确认的完整编号或 `--repo`。跨仓引用单独核实。Shell 中用引号包住编号。
- 默认只读项目库。显式 `--refresh` 使用 gh 读取 GitHub.com，确认具备该仓库的读取权限。父票展示直接子票。按需加 `--only 129,130`，预览与单票认领保持一致。认领、换绑各自需要刷新。同一绑定恢复按下方流程操作。
- `snapshot.at` 是本次所用材料中最早的快照时间。`snapshot.issues` 保留正文、关系来源和评论原文。原生关系列表为空时以空列表为准，能力缺失时核对明确的 Parent、Sub-issues 和 Blocked by 字段或章节。引用支持 #编号、仓库加编号、Issue 链接。打开的实现票须有 ready-for-agent 和验收框。
- 核对 `tickets[].verify` 所列已关闭的依赖，用 `--verified` 记录项目验收依据。bodapi 和 prismitm 还要核对关联 PR、目标分支和合并状态。人工项和未解除的阻塞仍须等待。
- 重新联网时先刷新当前票，对照 `snapshot.changes`、原始材料、`status --json` 中的来源、决定与停止点。指令和停止点摘录仅识别显式字段，其他评论也参与版本核对。出现 TASK_CHANGED 时先停写，用 `progress --stopped` 登记现场。用户决定取消重开时先按取消流程交还原 Run。

<a id="legacy-wave"></a>

### 从旧计划恢复现场

1. 从父票运行 `jsk context --task '#128' --json`。允许联网时加 --refresh。限制到指定子票时加 --only 129,130。历史材料覆盖父票，only 限制可选票。单看子票可能缺其他波次的事实。
2. 看 snapshot.at、wave.sources 的评论 ID 与 revision、rows 的原行号和六列内容。旧表的“已合入”需要父子票已完成、各波 PR 唯一且合并证据与 main 一致，才能按历史交付处理。firstUnsettled 按表内顺序定位首个缺少明确核销记录的 Wave。reviewFrom 还会考虑明确引用的子票重开、PR 与主线证据缺失。两者为空时先核对 rows 和 pending。对照原文、施工表、验收表和人工备注，遇到未知状态或歧义保留原候选。
3. 按 wave.values 找范围和停止点、Owner 约束、派工与修改权、候选、验收、审查、阻塞、裁决和下一步。notes 给出其他显式指令的出处。回查 snapshot.issues 原文及更新后的用户指令，核实角色指定、并发、工作树、未决操作和停写事实。按 rules.documents 读对应角色约定。结论仍适用时记录原裁决与证据版本。
4. pulls 核对证据列和候选中显式的同仓 PR 链接或 PR #编号。比较实际 HEAD、目标分支、合并 SHA 和 main 包含关系。补查未列出的关联 PR 时，按项目约定对父票和相关子票分别用 `gh pr list --repo OWNER/REPO --state all --search '"#128" in:title,body'`，再按分支核对。已关闭未合并时查原因和遗留 CI。用 git worktree list、git status、git rev-parse HEAD 和项目原生入口核对本地及实际交付候选。候选发生变化时，旧审查与 CI 证据留在原提交。
5. 按当前授权给出下一步。frontier 只反映票据依赖、范围和本地占用。暂停、角色、项目验收和遗留写权另行核实。保留已确认的限制与出处，接手新票时写入 --source、--verified、--scope、--constraint 与 --stop。

<a id="github-team"></a>

### 父票派工

从协调树执行。按施工表和用户授权核对票号与波次的对应关系。使用上面的最早复核点，疑点未解决先停下。首个版本取父票 task.version，派工用对应 tickets[].version。

```text
jsk context --task '#128' --wave 5 --only 129,130 --coordinate 2 --refresh --json
jsk accept --task '#128' --wave 5 --only 129,130 --coordinate 2 --refresh --version HASH --verified BASIS --owner A --source SOURCE --constraint ROLES --stop STOP --json
jsk dispatch --recipient SESSION --through N --step api --worker W1 --tree ../worker --write src/api --task '#129' --version CHILD_HASH --goal GOAL --refresh --json
```

后续按多人规约执行。Worker 用定向包接手时加 --refresh。派工、返修、换人和协调交接确认各加 --refresh。已接手的原绑定可用本地快照续接。遇到 STALE_REFRESH 重读现场。来源变化先停写核实。整合用 wait 等齐已采纳步骤，再以等待名派工，省略子票。GitHub 子票关闭和本地采纳分别核实。

<a id="github-comment"></a>

### GitHub 父票评论

仅当前 Wave 协调者操作。REV 取 snapshot.wave.sources 的对应 revision，包含评论 ID 和摘要。原执行评论确实缺失时可用 new。预览核对 before、body、目标和授权。下例分别预览执行评论及进度，最后一条仅在用户已明确授权对应写回时使用。

```text
jsk checkpoint github --refresh --kind implement --revision REV --set '候选=HEAD abc1234' --set '下一步=等审查' --json
jsk checkpoint github --refresh --kind wave-plan --revision REV --set '状态=进行中' --json
jsk checkpoint github --refresh --kind wave-plan --revision REV --set '状态=进行中' --source SOURCE --request KEY --yes --json
```

执行字段沿用原快照，进度字段用表头原文，仅更新本波。每次修改后回读。GitHub 评论接口缺少原子比较写入，发现其他写者先协调停写。新用户约束先登记到本地 Run。写回权限与 PR、推送、合并分别核实。

未决时按下方 checkpoint summary、inspect 和 reconcile 核对，后两条加 --refresh。丢回执先重读原请求。只有确认原尝试退出、远端未生效和重试授权才用 --retry。人工并发编辑时保留现场，核对操作结果与新指令。已授权取消且人工核清冲突时，reconcile 加 --attempt N --stopped --evidence BASIS，记录 reviewed_conflict 后按原流程交还。

<a id="write-scope"></a>

## 跨工作树修改权

从实际工作树根运行。独立单票直接传文件，只有本地任务图才加 `--only`。

```text
jsk status --json
jsk context --task task.md --write src/api --write test/api.test.mjs --json
jsk accept --task task.md --write src/api --write test/api.test.mjs --version HASH --owner SESSION --source SOURCE --stop STOP --json
```

- 不同工作树可并行实施不同规格，允许修改同名路径。Agent 在整合时处理冲突。接手和派工默认使用当前或指定工作树。需要限定范围时用 `--write`，预览和接手按相同顺序传入路径。`--scope` 记录文字说明。
- 同票、同工作树、同分支或嵌套树中同一实际写入位置只允许一位写者。分支取实际 HEAD 引用，分离 HEAD 只跳过分支比较。按实际磁盘位置比较，目录覆盖子路径。大小写与 Unicode 等价形式保守合并。仓内链接同时占用原路径和实际目标。使用明确路径，避开仓外、父级跳转、Git 元数据、悬空链接、硬链接和通配符。
- `status` 的 `run` 属于当前工作树，`claims` 列出共享库全部占用。单票看 `busy`，任务图看 `reasons`，按 `resource`、`target`、`occupied` 和 Run 核实。旧版持权记录按全仓处理。
- `CLAIM_CHANGED` 或 `AMBIGUOUS_TARGET` 时核对原引用、路径和实际目标。先停写，找回原现场，或按授权取消、核清在途操作并交还后再预览。失联、关掉终端、删除工作树及单独报告停写均保留占用。原生工具由 Agent 自行遵守范围。

## 定位和领取

```text
jsk status
jsk status --run ID
jsk context --task FILE
jsk accept --task FILE --version HASH --owner SESSION --source SOURCE --scope SCOPE --stop STOP --constraint RULE
```

HASH 取 task.version，SESSION 用本次会话独有标识。SOURCE 标明指令来源及原意。独立单票遇到前置票或缺失字段，用 `--verified` 写明实际核对依据，必要时 `--goal` 补目标。确认有权开工再接手。ID 为 run.id。status 的 session 是公开指纹。无原生会话标识时，在独立终端启动 Agent 前设置一次 `export JSK_SESSION_ID="$(node -p 'crypto.randomUUID()')"`，各会话分开设置。普通命令按内容去重，丢响应重发原命令。独立发生的同内容操作用不同的 `--request KEY`，重试沿用原键。遇到 execute=false 先看当前状态。

## 工作变化

```text
jsk progress --message SUMMARY --decision DECISION --reject REASON --source SOURCE --todo NEXT
jsk block --message WHY --responsible WHO --until CONDITION
jsk progress --message SUMMARY --resolved BASIS
jsk complete --message RESULT --candidate VERSION --evidence REF --unverified GAPS --stopped --settled BASIS
```

按需选择字段。决定、否决及新限制 `--constraint` 须附来源。用 `--pending` 保存全部未决写入，查清后用 `--settled` 记录处置依据。只有已停写且全部核清才能交还。迟到材料用 `progress --fact --message FACT --source SOURCE`。旧绑定只能追加待核实事实。

<a id="local-comment"></a>

## 本地票据评论与中断核实

仅在获得追加授权后使用。目标固定为当前 Run 的 Markdown 票，评论以引用格式追加到唯一的 `## Comments` 区块，缺少时创建。保留 jsk 标记用于回读。相同来源、相同内容默认视为同一次操作，独立的第二次评论可在前一次核清后指定新请求键。

```text
jsk checkpoint comment --source SOURCE --message TEXT --request KEY --json
jsk checkpoint summary --run ID --json
jsk checkpoint inspect --run ID --operation OP --json
jsk checkpoint reconcile --operation OP --json
```

OP 取自 `operations[].id`。`summary` 和 `inspect` 只读。核对原目标、版本、领取者、尝试号和 `observation`，按下表处理。重放得到 `execute=false` 时查看原回执和当前限制。

| 现场 | 处理 |
|---|---|
| 查无准备记录 | 核对原库、Run 和请求键后再提交原请求 |
| prepared | 重新确认授权，原命令重投会竞争唯一领取权 |
| uncertain | 先跟踪原进程。回读为 applied 时用 reconcile 补回执，保留原操作号 |
| conflict | 按 reason 核对原路径、人工改动和重复标记，保留现场等待裁决 |
| unchanged | 只证明此刻文件与基线相同。还须核实旧尝试确已停写且未生效 |
| 已有 receipt | 查看 applied 或 cancelled 及当前 Run，结束本次核实 |

仅确认原尝试未生效且已停止、授权仍有效时，使用最后一次 `attempts[].number` 作为 N。进程仍在或尝试号过期时先重新调查。换绑后先完成当前轮次的恢复确认。

```text
jsk checkpoint reconcile --operation OP --retry --attempt N --stopped --evidence BASIS --json
```

取消中的 Run 使用上式去掉 `--retry`，核实为原基线后登记取消。仅准备且从未领取的操作，取消时直接使用普通 reconcile。核清后再用 `progress --stopped --settled` 交还。若回读与原文或预期版本冲突，普通 `--settled` 无法代替核实。

## 压缩或换会话

从最新 status 取得 through。保有原绑定用第一条，新会话获准接管用第二条。原写者已可靠隔离时可用 `--isolated` 替换 `--stopped`。接管会轮换代次。

关闭 Hooks 时，Runtime 只能看到已登记的指令、材料和操作。发现上下文缺口就重新读取并发起新轮次。已有恢复待确认时先完成确认，再按最新授权解除暂停。重复提交旧指令时仍须检查返回的控制版本和当前状态。

```text
jsk resume --through N
jsk resume --run ID --through N --owner SESSION --source AUTHORIZATION --takeover EVIDENCE --stopped
jsk resume --confirm ROUND
```

读完本轮材料再调用第三条。ROUND 取恢复结果的 run.round。现场变化则重新读取并开启新轮次。工作树、原库或材料有误时，找回原副本再继续。

## 暂停和取消

```text
jsk control pause --run ID --source SOURCE
jsk control cancel --run ID --source SOURCE
jsk progress --stopped --message REPORT
jsk control resume --run ID --pause REV --source AUTHORIZATION
```

停止指令一到先执行对应控制，安全停写后用第三条确认。取消时补 `--settled BASIS` 才能终止。控制写入失败时本会话停写，其他进程是否停写标为未知。只有用户明确授权继续时才能用最后一条，REV 取最新暂停的 controlRev。

遇到存储故障时保留 `request` 和原参数。先恢复同一项目、库和实例，查 `status --run ID`。超时或丢响应时用同一请求核对，查到更新的暂停仍须遵守。若本地评论可能已经写入，先查原操作。错误中的 `execute=false` 表示本次没有新的执行许可，文件是否生效由回读确定。

<a id="dispatch"></a>

## 单票多人分工

从协调工作树读取本地票，并以相同的正整数并发上限预览和接手。普通执行沿用上面的单票命令。

```text
jsk board
jsk board --run ID --json
jsk context --task task.md --coordinate 2 --json
jsk accept --task task.md --coordinate 2 --version HASH --owner A --source SOURCE --stop STOP --json
jsk dispatch --recipient SESSION --through N --step api --worker W1 --tree ../worker --write src/api --goal GOAL --json
jsk withdraw --dispatch D --source SOURCE --json
jsk close --dispatch D --candidate VERSION --evidence BASIS --json
```

- 协调席占用本地票和协调工作树。用已准备好的另一棵同库工作树。目标、步骤名和接收者由协调者明确指定。N 取最新 through，D 取 receipt.dispatch。相同请求重试沿用原参数。过期时先核对 board 的 steps。
- 预留计入并发和路径占用。正常执行时仅可撤回尚未接手的预留。收到取消时先核实在途事项再报告停写与核清。取消中遇到失联成员，须核实其已经停写或可靠隔离。确认该成员未决已清后，协调者对原派工用 withdraw 加 --through N --stopped --evidence BASIS（已隔离用 --isolated）登记撤回。普通任务仍用 status 恢复。
- 面板列出同库在途 Run，传入 ID 可看已结束记录。next 是当前处置提示。执行前按角色、授权与控制状态核对最新现场。

### 交付与接手

手工派工先核对接收者 status --json 的 session，将公开指纹作为 --recipient SESSION 传给 dispatch、revise 或 reassign。交付 Run ID、D、目标工作树、负责人、范围、停止点与 run.dispatches 中 D 对应的 roleGuide。Orca 派工以 --orca AGENT 取代 --recipient，按原启动回执匹配会话。回执不明先核实。

从目标工作树使用同一固定版。先看 status 和本树规约，对照原票、授权和工作包。为本会话生成独有的 KEY，丢回执原样重投。以接手、恢复返回的 run.roleGuide 为准。普通 Worker 按 Implementer 工作，裁决返修按 Fixer 工作。

```text
jsk accept --run ID --dispatch D --owner W1 --request KEY --json
jsk status --json
jsk progress --message SUMMARY --todo NEXT --json
jsk resume --through N --json
jsk resume --confirm ROUND --json
jsk complete --message RESULT --candidate VERSION --evidence REF --stopped --settled BASIS --json
```

- 读取本工作树 status 的 run。taskRoot 指向原票所在的协调树，root 为本次修改的工作树。核对 constraint、sharedDecisions 和本人 decisions。出现 needsRecovery 或压缩时按本轮 through 重新读取并确认。无关成员的普通进展可以同时提交。
- 用户要求暂停或取消，已接手的 Worker 可从自己的工作树提交 Run 级控制。各自用 progress --stopped 报告停写，取消核清后加 --settled。用户明确授权后由协调者解除暂停，Worker 重新恢复。失联保留占用。
- 交回候选进入 reported，等待协调者核对原记录、证据与版本后 close。关闭释放占用。协调者最后交还 Run。人工面板显示责任人、异常与候选。自动化读 runs[].steps[].next，按原始命令结果核实权限。

### Orca 本机派工

先用 `jsk hosts --json` 核对本机 Agent，目标树需已由 Orca 识别。为上面的 dispatch 增加 `--orca codex`（按实际执行者替换）。省略时仍可手工交付。把明确任务、限制和验收写入 goal。仅向已获授权的执行环境发送工作包。

看板中 host.launched、host.delivered 分别指宿主确认创建与收件。以本地派工 active 确认接手。用 `jsk inspect --run ID --dispatch D --json` 只读定位。遇到 uncertain 先核实，保留占用与请求，禁止另派。

### 启动回执异常

重投原 dispatch 仅回读已有操作。优先看本地接手。已有 active 绑定就跟踪该执行者。用 inspect 查同一环境的原请求或派工。按原协调绑定执行 `jsk reconcile --dispatch D --json` 补回准确回执。pending、absent、换环境或缺少请求号时保留占用。核对原启动进程以及 Worker 确实停写且未接手后，才可在 reconcile 加 `--stopped --evidence BASIS`，核清后 withdraw 再按授权另派。

### 失联与换绑

按工作树用 `jsk status --since N --json` 读角色增量，控制和未决状态每次返回。交接或压缩时读取完整工作包。失联先保留占用，核实已停写或可靠隔离并核清在途操作。协调者持最新位置运行 `jsk reassign --recipient SESSION --through N --dispatch D --worker W2 --isolated --source SOURCE --evidence BASIS --json`。确认已停写时用 --stopped 代替 --isolated。沿用原树和范围，指定接收者接手，必须 resume 后确认。

### 定向问答、等待与裁决

```text
jsk ask --message QUESTION --json
jsk ask --to D --message QUESTION --json
jsk answer --reply QUESTION_ID --message ANSWER --json
jsk wait --through N --step integrate --after api,ui --json
jsk revise --recipient SESSION --through N --dispatch D --candidate VERSION --evidence REASON --json
```

待答项默认交协调者，指定接收者用派工号。问题供协调者与相关成员核对，面板只显示待答责任。回答只记录答复，硬约束另用 progress --constraint --source。用 status 读本角色 questions。共享库属于协作项目，私密原文留在原渠道。

跨票时协调者认领首票就用 --only 列全授权编号。对其他同图票按相同 --only、--coordinate 预览，从协调树 dispatch 时加 --task FILE --version HASH。接收者从 taskRoot 核对分派票。等待名称用独立步骤名，等齐经 close 采纳的候选后按该名称派工一次。检查 waits[].missing、readyAt 和 consumedBy。需要返修时对 reported 的原候选用 revise，交付新派工号。旧候选作为历史保留。

### 可选会话提示

由 /jsk-setup 引导，单独预览 `jsk init --hooks codex --dry-run --json` 或 `jsk init --hooks remove-codex --dry-run --json`。经确认将 --dry-run 换为 --yes --version HASH。当前支持 POSIX Git 工作树的 .codex/hooks.json。实际入口须与运行版相同。核对 doctor 的 hooks、预览 change 和 Codex /hooks 的有效来源。自动替换只识别两仓约定的完整定义。

主工作区的 Git 目录下 jsk-codex-hook.json 保存切换前的原文，切回成功后清理。中断后从同树重新预览。HOOK_CHANGED 时保留双方内容并核实人工改动。其他克隆没有本地原文时 remove 只移除匹配的 jsk 项，需要还原旧实现时按项目版本控制记录处理。HOOK_MAIN_WORKTREE 表示关联树需要检查主工作区配置。单树试用选独立 clone，整组切换先核实各树的旧任务与授权。每棵树先按锁恢复技能，缺少入口时 Hook 静默。信任与自动触发须在宿主内核实。

默认关闭。项目可在宿主的 Hook 配置中用 Node 调用固定副本的 jsk.mjs hook，事件从 stdin 输入。Codex 的 SessionStart 选 compact 和 resume，agy 选 SessionStart 和 PreInvocation。Pi 扩展传 client=pi、source=compact 或 resume、session_id 和 cwd。使用同一个 PI_SESSION_ID 接手，回传的 issue 是用于提示去重的 Run ID。接手或确认恢复时，从当前进程的 CODEX_SESSION_ID、CODEX_THREAD_ID、ANTIGRAVITY_CONVERSATION_ID 或 PI_SESSION_ID 保存会话摘要。事件须匹配持权工作树与会话。agy 调用前只对晚于绑定或上次恢复确认的 CHECKPOINT 提示重读。空结果、漏报或关闭 Hook 时沿用手工恢复。

<a id="handoff"></a>

### 协调权交接

从协调工作树按 status 读取最新 N 和交接 H。交接期间冻结新协调操作，Worker 沿用自己的授权。接收者先读工作包、限制、控制与未决操作，认领后在该会话确认。暂停中交接保留暂停，另按用户授权解除。手工派工按下列本地流程交接。已有 Orca 归属时同时执行下方宿主核对。

```text
jsk handoff prepare --recipient SESSION --through N --source SOURCE --json
jsk handoff claim --run ID --handoff H --owner NEW --request KEY --through N --source SOURCE --json
jsk handoff confirm --run ID --handoff H --through N --source SOURCE --json
jsk handoff cancel --handoff H --through N --source SOURCE --json
```

原协调者消失时，接收者用 --run ID --stopped --evidence BASIS 替换 --recipient SESSION 准备交接。已可靠隔离可用 --isolated。接收者失联再准备时同时引用 --handoff H。正常交接尚无人认领时才可 cancel，原会话自动取得新代次。查看 board 的 handoff 字段，重投沿用原请求。

交接时若预留的启动结果不明，接收者用 reconcile --run ID --dispatch D 核对原操作。仍需停写证据时按启动回执异常规约办理。重读最新位置再确认。

原协调者失联且 GitHub 评论待核实时，先用停写或隔离证据恢复交接。接收者用 checkpoint inspect 核对，再用 checkpoint reconcile --run ID --operation OP --refresh 补已生效的回执。若回读仍是基线，核实原尝试已退出和远端未生效后加 --attempt N --stopped --evidence BASIS 登记取消。接收者只核实，禁止重试写入。确认交接前核对最新父票。

#### Orca 接收会话

1. 已记录 Orca 派工时自动定位原 Run。也可给 prepare 和 inspect 加 --orca-run R 指定已有编排。确认已授权切换宿主。普通 prepare 从当前宿主协调会话执行。
2. 在同一协调工作树的新 Orca 会话运行 jsk handoff inspect --run ID --json。核对 tasks、workers、changes、unread 和原始指令。接收会话须空闲，run-use 会解绑该会话的其他编排。
3. 在 claim 命令追加 --sequence S，取最新 sequence。认领会持久化调用意图并尝试一次 run-use。中断后在原接收会话重投完全相同的 claim 核对原回执。再次 inspect，核对 bound、原实例和代次恰好增加一次。切换不明时保留冻结，核实原会话和调用结果。
4. 用 Orca 原生入口处理未读，并核实会话中的用户指令。收到暂停立即登记。重读 status 和 inspect 后，在 confirm 追加 --sequence S，GitHub 父票还需 --refresh。保持接收会话一致。代次不符、消息缺口或新控制均需核实。后续派工、返修或换人前复查宿主和未读。

### Insighter 只读对照

从 board --json 的 steps[].host 取得 Orca runId。用 Insighter 的 run RUN_ID --full --json 导出，传给 jsk board --insighter FILE 或管道输入 --insighter -。默认只读本地库。离开 Orca 后仍可从同库读取。需要核实外部效果时回到原环境使用 inspect。

boardVersion 1 以 instance、runs[].id、through 定位快照。steps[].id 是本地派工。insighter.at 为外部采样时间（毫秒）。dispatch 按 Orca 的 Run、Task、Dispatch 三项关联，重复或工作树、宿主会话矛盾时标记 conflict。session 由插件的执行端关联依据和宿主会话号共同确认。inferred 仅供定位。用量只展示已核对会话。投递、授权、控制和恢复以原库为准。

<a id="review"></a>

### 独立审查

主持人从协调工作树登记候选。单票省略 --dispatch，普通目录用可重复的 --file 替代 --base。按项目约定选主线，另用 --writer 逐个补登宿主外作者、修复者和冲突改写者的身份。使用全新会话或定向标识作为 REVIEWER，用宿主核对归属和只读权限。只传递 show 输出和获准材料。scope 写明验收、已确认决策和范围，evidence 仅列客观证据。记录 report 时从 stdin 输入原审查 JSON。

```text
jsk review prepare --dispatch D --candidate C --reviewer REVIEWER --base main --scope SCOPE --evidence REF --unverified GAPS --json
jsk review show --run ID --review RID --json
jsk review record --review RID --report - --source BASIS --json
```

RID 取 receipt.review。授权与独立身份的实际核实依据写入 BASIS。当前轮登记后核对 Run 中 reviews。每次新准备取代同一目标的上一轮，旧报告留在原候选。采纳或交还前再核对，来源、范围或材料变化时先找回原现场。仅自查的候选保留待审。

### 裁决和返修

核对当前报告与现场。逐项裁决 Must fix，同一故障跨轴复用原编号。accept 表示证据成立，reject 记录驳回依据。Should fix 和 Optional 默认后置，也可显式 defer。缺证据时先补证。实际用户要求和停止点优先。裁决完成后，单票原持权人按 run.roleGuide 读取[返修指引](roles/fixer.md)及本树补充。

```text
jsk review decide --review RID --finding R1 --decision accept --source SOURCE --evidence BASIS --json
jsk revise --recipient SESSION --dispatch D --through N --candidate C --evidence BASIS --json
```

- 同一问题再次成立时，先查共同根因、遗漏入口与失败时序。合并反例与对照，必要时重排并按已有授权通知受影响者。用 --cause ANALYSIS --notify RECORD 记录处置和通知依据。通知由主持人执行，无受影响者时写明核实依据。
- 已独审的派工只给裁决成立的 Must fix 返修。默认原作者，明确指定修复者时加 --worker FIXER。交付新派工号。接手者以 Fixer 身份核对 repair.fixes 中的范围与关闭条件。遵守原票、控制和原修改路径。单票由原持权者按成立项修改。候选、证据或角色变化后须重新核对。
- 新派工交回后用新 D、候选和全新审查会话执行 review prepare。增量复审加 --mode incremental，全审加 --mode full --reason BASIS。原裁决要求逐项复核。新阻塞按新编号裁决，重开旧项提供新证据。
- 核对 board 和 status。APPROVE_WITH_NOTES 可采纳。REQUEST_CHANGES 的原始结论保留，全部阻塞经授权驳回且无证据缺口时可按裁决采纳。发现候选或来源变化先重新核实。中断后按原请求重投，已处理的操作以原回执为准。

<a id="publication"></a>

### 发布恢复

不同规格可在同仓不同工作树同时发布。`--publish --report -` 按规格身份及实际关联票号核对占用。`spec --refresh --version VERSION --source SOURCE --yes --all --json` 在本次授权内连续发布，逐次确认并返回 receipts。省略 `--all` 只写下一项。`GITHUB_REJECTED` 的回执含 HTTP 状态及脱敏原因，按最新授权修正后重新预览，用新 `--request` 重试。`UNCERTAIN` 或回读出错时用 status 查 publishingNow 和 transport，先回查原操作。

status 返回 publishingNow 时先检查目标、版本、原进程和授权。回查只读远端并在本库补回执。

```text
jsk publication reconcile --operation ID --refresh --json
```

交接接收者在认领会话使用 --run RUN。暂停中仅核实。状态不明时保留占用，禁止另键重发。只有确认尝试已停止且人工核清结果后，才加 --stopped --evidence BASIS 登记处置。随后按最新控制、授权和实际差异重新预览，只有确认未生效且获重试授权时才用新 --request。远端缺少原子比较写入的路径须保持单写者。
