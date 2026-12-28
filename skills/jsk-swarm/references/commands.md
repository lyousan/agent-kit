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
jsk init --source owner/repo --refresh --skill example --dry-run
jsk doctor --offline --json
```

交互终端先选择，再一次确认整份差异。`--dry-run` 只读，优先于 `--yes`。自动化和 JSON 模式用 `--yes` 才应用，缺少选择返回 `MISSING_SELECTION` 和可选名称。分开预览与应用时，将预览的 `version` 作为 HASH 传回，保持选择和来源一致。按 `--skill` 自选，逗号分隔或重复传参。单目录或单文件可直接选中，集合需指定选择。以 `./` 明确本地路径。仓外目录导入项目的 `vendor/skills/`。

固定副本包含安装器。源码开发先按包锁运行 `npm ci`。单独安装 jsk-swarm 时需要相同版本的 CLI，入口会核对项目的 `node_modules/jsk` 和 `~/.local/share/jsk/<版本>`。在安装项目中通过 `node .agents/skills/jsk-swarm/jsk.mjs status --json` 核对实际库。

安装通过 `skills@1.11.0` 准备项目级 universal 副本。工作树互斥文件为 `.jsk/init.lock`，进程退出后自动释放锁。遇到 `INIT_BUSY` 等当前安装结束，重新预览。预览变化或本地修改时先核对冲突。中断后运行 `doctor`，再用原选择重新预览并确认。准备期间中断需重新准备，官方锁已发布时只补缺失目录。旧的预览版本只适用于原现场。

Daily 使用 Matt 固定提交 `49dd158d1076134a641b33efb035946536778336` 的审核清单。显式来源替代默认来源。其他 GitHub 仓库用 `owner/repo` 或 `owner/repo@完整提交号`，显式 `--refresh` 通过 gh 只读获取目录和技能头。`--offline` 仅核对本地材料，缺少已安装副本时须提供本地来源。自有技能可在 SKILL.md 的 `metadata` 下用 `jsk-requires: "one,two"` 显式声明必需项。模板、脚本、致谢和用户触发限制随原技能保留。

核对 `skills[].action`、`issues` 和 `problems`。有阻塞时退出码为 1，优先核实路径、版本和本地改动。旧锁在副本中预演迁移。`doctor` 检查项目锁、安装副本、本地来源和可见的全局目录。客户端实际加载项以宿主为准。

### 离线冻结恢复

把完整工具包放到 `~/.local/share/jsk/<版本>`，从项目根用其中的 `bin/jsk.mjs` 操作。首次安装用本地来源。恢复时带齐项目的 v2 `skills-lock.json` 和原相对路径下的技能源。先用上面的冻结预览查看整份锁。已匹配副本复用，缺失的本地技能标为新增。缺少远端副本、材料变化或条件依赖缺失会阻止整批应用。按原确认版本恢复后，核对锁原文和 `doctor --offline`。中断后重新预览剩余项。

### 项目工作流

单独选择技能只处理安装。加 `--workflow` 选中 jsk-swarm 和项目导航，沿用现有任务约定。新项目默认 `--tracker local`，GitHub 用 `--tracker github --repo owner/repo`。加 `--ignore` 才补充 `/.jsk/`，选用 triage 才补标签表。Matt 的 `/setup-matt-pocock-skills` 由用户显式调用。

核对 `workflow.files` 中的路径、原文摘要、插入位置和新增内容，用相同选择加 `--yes --version HASH` 应用。已有文档按原文复用。中断后重新预览缺项。已有 CLAUDE.md 时优先在其中补链接，其次使用 AGENTS.md。支持两个文件内的 Matt 小节和明确标注 Issue tracker、Domain docs、Triage labels 的项目内 Markdown 链接。其他布局交给 Agent 读原文核实。

用 `context` 或 `context --task FILE` 查看 `rules`。文档路径相对项目根，`summary` 是开头摘录。按 Matt 五行表的前两列映射角色和实际标签。核实 `pending` 后在 `accept --verified` 写明文件路径、核对结论及用户授权出处。自定义表或多远端也要核对。项目约定在认领后变化时，用原 Run 恢复并重读。缺失的必读材料先找回。

## 读取本地任务图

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

<a id="write-scope"></a>

## 跨工作树修改权

从实际工作树根运行。独立单票直接传文件，只有本地任务图才加 `--only`。

```text
jsk status --json
jsk context --task task.md --write src/api --write test/api.test.mjs --json
jsk accept --task task.md --write src/api --write test/api.test.mjs --version HASH --owner SESSION --source SOURCE --stop STOP --json
```

- 同一 Git 仓库使用同一版工具。默认占用全仓。需要并行时，为每张票明确列出授权的文件或目录，按相同顺序重复传入 `--write`。本地票自身也受保护。`--scope` 记录文字说明。
- 每棵工作树一位写者。分支取实际 HEAD 引用，分离 HEAD 只跳过分支比较。不同分支也按仓内相对路径比较，目录覆盖子路径。大小写与 Unicode 等价形式保守合并。仓内链接同时占用原路径和实际目标。使用明确路径，避开仓外、父级跳转、Git 元数据、悬空链接、硬链接和通配符。
- `status` 的 `run` 属于当前工作树，`claims` 列出共享库全部占用。单票看 `busy`，任务图看 `reasons`，按 `resource`、`target`、`occupied` 和 Run 核实。旧版持权记录按全仓处理。
- `CLAIM_CHANGED` 或 `AMBIGUOUS_TARGET` 时核对原引用、路径和实际目标。先停写，找回原现场，或按授权取消、核清在途操作并交还后再预览。失联、关掉终端、删除工作树及单独报告停写均保留占用。原生工具由 Agent 自行遵守范围。

## 定位和领取

```text
jsk status
jsk status --run ID
jsk context --task FILE
jsk accept --task FILE --version HASH --owner SESSION --source SOURCE --scope SCOPE --stop STOP --constraint RULE
```

HASH 取 task.version，SESSION 用本次会话独有标识。SOURCE 标明指令来源及原意。独立单票遇到前置票或缺失字段，用 `--verified` 写明实际核对依据，必要时 `--goal` 补目标。确认有权开工再接手。B 表示当前会话持有的 binding，ID 为 run.id。普通命令按内容去重，丢响应重发原命令。独立发生的同内容操作用不同的 `--request KEY`，重试沿用原键。遇到 execute=false 先看当前状态。

## 工作变化

```text
jsk progress --binding B --message SUMMARY --decision DECISION --reject REASON --source SOURCE --todo NEXT
jsk block --binding B --message WHY --responsible WHO --until CONDITION
jsk progress --binding B --message SUMMARY --resolved BASIS
jsk complete --binding B --message RESULT --candidate VERSION --evidence REF --unverified GAPS --stopped --settled BASIS
```

按需选择字段。决定、否决及新限制 `--constraint` 须附来源。用 `--pending` 保存全部未决写入，查清后用 `--settled` 记录处置依据。只有已停写且全部核清才能交还。迟到材料用 `progress --binding B --fact --message FACT --source SOURCE`。旧绑定只能追加待核实事实。

<a id="local-comment"></a>

## 本地票据评论与中断核实

仅在获得追加授权后使用。目标固定为当前 Run 的 Markdown 票，评论以引用格式追加到唯一的 `## Comments` 区块，缺少时创建。保留 jsk 标记用于回读。相同来源、相同内容默认视为同一次操作，独立的第二次评论可在前一次核清后指定新请求键。

```text
jsk checkpoint comment --binding B --source SOURCE --message TEXT --request KEY --json
jsk checkpoint summary --run ID --json
jsk checkpoint inspect --run ID --operation OP --json
jsk checkpoint reconcile --binding B --operation OP --json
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
jsk checkpoint reconcile --binding B --operation OP --retry --attempt N --stopped --evidence BASIS --json
```

取消中的 Run 使用上式去掉 `--retry`，核实为原基线后登记取消。仅准备且从未领取的操作，取消时直接使用普通 reconcile。核清后再用 `progress --stopped --settled` 交还。若回读与原文或预期版本冲突，普通 `--settled` 无法代替核实。

## 压缩或换会话

从最新 status 取得 through。保有原绑定用第一条，新会话获准接管用第二条。原写者已可靠隔离时可用 `--isolated` 替换 `--stopped`。接管后改用返回的新 B。

关闭 Hooks 时，Runtime 只能看到已登记的指令、材料和操作。发现上下文缺口就重新读取并发起新轮次。已有恢复待确认时先完成确认，再按最新授权解除暂停。重复提交旧指令时仍须检查返回的控制版本和当前状态。

```text
jsk resume --binding B --through N
jsk resume --run ID --through N --owner SESSION --source AUTHORIZATION --takeover EVIDENCE --stopped
jsk resume --binding B --confirm TOKEN
```

读完本轮材料再调用第三条。TOKEN 是恢复结果的 confirm，绑定本轮版本及已读位置。现场变化则重新读取并开启新轮次。工作树、原库或材料有误时，找回原副本再继续。

## 暂停和取消

```text
jsk control pause --run ID --source SOURCE
jsk control cancel --run ID --source SOURCE
jsk progress --binding B --stopped --message REPORT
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
jsk dispatch --binding B --through N --step api --worker W1 --tree ../worker --write src/api --goal GOAL --json
jsk withdraw --binding B --dispatch D --source SOURCE --json
jsk close --binding B --dispatch D --candidate VERSION --evidence BASIS --json
```

- 协调席占用本地票和协调工作树。用已准备好的另一棵同库工作树。目标、步骤名和接收者由协调者明确指定。N 取最新 through，D 取 receipt.dispatch。相同请求重试沿用原参数。过期时先核对 board 的 steps。
- 预留计入并发和路径占用。正常执行时仅可撤回尚未接手的预留。收到取消时先核实在途事项再报告停写与核清。取消中遇到失联成员，须核实其已经停写或可靠隔离。确认该成员未决已清后，协调者对原派工用 withdraw 加 --through N --stopped --evidence BASIS（已隔离用 --isolated）登记撤回。普通任务仍用 status 恢复。
- 面板列出同库在途 Run，传入 ID 可看已结束记录。next 是当前处置提示。执行前按角色、授权与控制状态核对最新现场。

### 交付与接手

将 Run ID、D、目标工作树、指定的 W1、目标与定向 invite 通过获准渠道交给对应执行者。保留协调者 binding，凭据只交给接收者。重投原派工请求可在有效预留期找回 invite。交接后在途定向工作包仍可使用。先查原派工和启动回执，核实未接手且原尝试已停止后方可撤回重派。

从目标工作树使用同一固定版。先看 status 和本树规约，对照原票、授权和工作包。为本会话生成独有的 KEY，丢回执原样重投。以下 W 是成功接手返回的 Worker binding。

```text
jsk accept --run ID --dispatch D --invite INVITE --owner W1 --request KEY --json
jsk status --json
jsk progress --binding W --message SUMMARY --todo NEXT --json
jsk resume --binding W --through N --json
jsk resume --binding W --confirm TOKEN --json
jsk complete --binding W --message RESULT --candidate VERSION --evidence REF --stopped --settled BASIS --json
```

- 读取本工作树 status 的 run。taskRoot 指向原票所在的协调树，root 为本次修改的工作树。核对 constraint、sharedDecisions 和本人 decisions。出现 needsRecovery 或压缩时按本轮 through 重新读取并确认。无关成员的普通进展可以同时提交。
- 用户要求暂停或取消，已接手的 Worker 可从自己的工作树提交 Run 级控制。各自用 progress --stopped 报告停写，取消核清后加 --settled。用户明确授权后由协调者解除暂停，Worker 重新恢复。失联保留占用。
- 交回候选进入 reported，等待协调者核对原记录、证据与版本后 close。关闭释放占用。协调者最后交还 Run。人工面板显示责任人、异常与候选。自动化读 runs[].steps[].next，按原始命令结果核实权限。

### Orca 本机派工

先用 `jsk hosts --json` 核对本机 Agent，目标树需已由 Orca 识别。为上面的 dispatch 增加 `--orca codex`（按实际执行者替换）。省略时仍可手工交付。把明确任务、限制和验收写入 goal。仅向已获授权的执行环境发送工作包。

看板中 host.launched、host.delivered 分别指宿主确认创建与收件。以本地派工 active 确认接手。用 `jsk inspect --run ID --dispatch D --json` 只读定位。遇到 uncertain 先核实，保留占用与请求，禁止另派。

### 启动回执异常

重投原 dispatch 仅回读已有操作。优先看本地接手。已有 active 绑定就跟踪该执行者。用 inspect 查同一环境的原请求或派工。按原协调绑定执行 `jsk reconcile --binding B --dispatch D --json` 补回准确回执。pending、absent、换环境或缺少请求号时保留占用。核对原启动进程以及 Worker 确实停写且未接手后，才可在 reconcile 加 `--stopped --evidence BASIS`，核清后 withdraw 再按授权另派。

### 失联与换绑

按工作树用 `jsk status --since N --json` 读角色增量，控制和未决状态每次返回。交接或压缩时读取完整工作包。失联先保留占用，核实已停写或可靠隔离并核清在途操作。协调者持最新位置运行 `jsk reassign --binding B --through N --dispatch D --worker W2 --isolated --source SOURCE --evidence BASIS --json`。确认已停写时用 --stopped 代替 --isolated。沿用原树和范围，新接收者按新 invite 接手，必须 resume 后确认。

### 定向问答、等待与裁决

```text
jsk ask --binding W --message QUESTION --json
jsk ask --binding B --to D --message QUESTION --json
jsk answer --binding B --reply QUESTION_ID --message ANSWER --json
jsk wait --binding B --through N --step integrate --after api,ui --json
jsk revise --binding B --through N --dispatch D --candidate VERSION --evidence REASON --json
```

待答项默认交协调者，指定接收者用派工号。问题供协调者与相关成员核对，面板只显示待答责任。回答只记录答复，硬约束另用 progress --constraint --source。用 status 读本角色 questions。共享库属于协作项目，私密原文留在原渠道。

跨票时协调者认领首票就用 --only 列全授权编号。对其他同图票按相同 --only、--coordinate 预览，从协调树 dispatch 时加 --task FILE --version HASH。接收者从 taskRoot 核对分派票。等待名称用独立步骤名，等齐经 close 采纳的候选后按该名称派工一次。检查 waits[].missing、readyAt 和 consumedBy。需要返修时对 reported 的原候选用 revise，交付新派工号和 invite。旧候选作为历史保留。

### 协调权交接

从协调工作树按 status 读取最新 N 和交接 H。交接期间冻结新协调操作，Worker 沿用自己的授权。B 先读工作包、限制、控制与未决操作，认领后用自己的 claim 确认。暂停优先，授权解除后重读。确认只切换本地协调权，外部宿主的控制和收件归属另行核对。

```text
jsk handoff prepare --binding B --through N --source SOURCE --json
jsk handoff claim --run ID --handoff H --owner NEW --request KEY --through N --source SOURCE --json
jsk handoff confirm --run ID --handoff H --claim TOKEN --through N --source SOURCE --json
jsk handoff cancel --binding B --handoff H --through N --source SOURCE --json
```

原协调者消失时，prepare 改用 --run ID --stopped --evidence BASIS 替换 --binding B。已可靠隔离可用 --isolated。接收者失联再准备时同时引用 --handoff H。正常交接尚无人认领时才可 cancel，保留返回的新绑定。查看 board 的 handoff 字段，重投沿用原请求。

交接时若预留的启动结果不明，接收者用 reconcile --run ID --claim TOKEN --dispatch D 核对原操作。仍需停写证据时按启动回执异常规约办理。重读最新位置再确认。

### Insighter 只读对照

从 board --json 的 steps[].host 取得 Orca runId。用 Insighter 的 run RUN_ID --full --json 导出，传给 jsk board --insighter FILE 或管道输入 --insighter -。默认只读本地库。离开 Orca 后仍可从同库读取。需要核实外部效果时回到原环境使用 inspect。

boardVersion 1 以 instance、runs[].id、through 定位快照。steps[].id 是本地派工。insighter.at 为外部采样时间（毫秒）。dispatch 按 Orca 的 Run、Task、Dispatch 三项关联，重复或工作树、宿主会话矛盾时标记 conflict。session 由插件的执行端关联依据和宿主会话号共同确认。inferred 仅供定位。用量只展示已核对会话。投递、授权、控制和恢复以原库为准。
