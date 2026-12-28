# 12: 分别验证 bodapi 和 prismitm 的替换、续接与切回

**What to build:** 维护者用固定版在两仓独立副本试用一波迁移任务，验证真实入口、项目约定和旧流程恢复。

**Blocked by:** 06, 11

**Status:** ready-for-agent

- [x] 核对两个仓库的实际基线、写者、锁、导航、Hook 和旧脚本调用方，保留已有修改与专用技能。
- [x] 用项目入口完成可追溯试用，核对两套读取结果、角色、候选、独审、原生验证依据及交付停止点。
- [x] 覆盖中断重试、并发编辑和切回，核实占用释放、材料一致、旧调用与测试恢复。
- [x] 逐仓给出能否切换与退役的判断、可复现依据和缺口。

## Comments

2026-12-28 · Codex · 项目验收通过

固定入口 0.3.0-wave.4.2，Run 4768412f-a2ac-4e0b-800a-4efd9c00aa97 在位置 7 交还。候选 0.3.0-wave.5.0，清单摘要 907947a0de9f879830a5344bf601b355460d990165a26bff37ca6e7f09296735。

完成两仓独立副本试用与回退，修复历史合入识别、读取中断与 Pi 恢复提示。Node 26 全量 175/175，固定版专项 2/2。两仓原生预检和回退通过，旧读取器、旧 Hook、实际项目材料已核实。bodapi 首审 R1 指令冲突成立，prismitm 初审 R1、R2 要求补足重放与回退证据。明确入口优先级并补实测后，两个全新会话分别对 8ca9afb2 和 08e0b8b0 增量复审，均为 APPROVE。范围限本地迁移，旧脚本仍被调用，远端只读。

### 两仓复现记录

仅在独立 Git 克隆执行。本地票用于新入口验证，历史 GitHub 父票仅回读。工具包 `0.3.0-wave.5.0`，四个项目入口为 spec、swarm、review 和 pr，另用工具包里的 jsk-setup 引导。三处 Runtime 各在自己的 Git Common Directory，独立于 jsk 开发库。

| 现场 | 试用基线 → 本地候选 | 试用 Run | 交还位置 |
|---|---|---|---|
| bodapi | origin/main `8d526353` → `8ca9afb2` | `53497b5f-867f-4be4-9ec6-2d4acc97753c` | 13 |
| prismitm 干净主线 | github/main `c0fd4bf8` → `08e0b8b0` | `9012a8de-e79d-4ea9-a00c-d3b3a5cfa84e` | 13 |
| prismitm 本地现场 | `d7454cbd` 加 8 份已修改文件、agy Hook 和 Pi 扩展 | `365ec045-8cfe-4689-bbda-4e919f8c1a63` | 10 |

1. 记录 Git 工作树、原写者和旧指针，备份导航、忽略规则、项目与外部技能、Hook、锁和未提交文件。复制本地定制时单独核对 Git 排除的文件。bodapi 另有 SEO 工作树，prismitm 有旧会话指针，均留在源仓。历史指针不足以证明原写者已停。
2. 用旧脚本 `checkpoint.py summary` 和 `context --task '仓库#编号' --refresh --json` 比对。bodapi #1217 执行版本 `8061582796-0fc95b410192d649`，13 子票、PR #1233、#1234、#1235、#1237。prismitm #1 执行版本 `8057597288-1f7c34b26acf008c`，5 子票、PR #7–10。各四波在 main，两个复核点均为空。另用 pr 只读复核两仓最后一个 PR。实际 GET 遇到 EOF 后限制比较结果的分页大小，只对短暂读取错误重试一次。旧表“已合入”按父子票和逐波合并证据核实。
3. bodapi 原 v2 锁在线冻结补齐 6 项后，用 `init --preset team --offline` 预览、应用并重跑。复用 10 项，增加 4 项。在新克隆单独恢复项目四入口，首次冻结剩余 48 项时一个上游 TLS 失败，原锁重试通过。prismitm 干净主线用 Team 加工具包 vendor/skills 作为离线来源，新克隆从锁恢复 14 项。本地 v1 锁 26 项摘要不匹配，冻结回源首个不符项为 dart-migrate-to-checks-package，普通添加触发 LEGACY_LOCK。仅复制独立暂存的四入口做兼容试用。
4. 导航明确试用期优先级和原角色规则，保留旧命令供回查。Codex 的 compact/resume 调用项目 jsk.mjs hook。prismitm 本地版还按 .agents 的相对路径接入 agy，用 Node 调用 JS 入口替换 Pi 扩展的查询命令。通过项目入口接手本地票，将项目基线、角色和停止点写入 Run。用测试事件执行真实 Hook 命令，核对异会话静默，Pi 原扩展处理 compact、resume 时均未触发新回合。宿主自动注入会话 ID 和实际触发时机待宿主实测。
5. 接手请求重投复用原绑定。progress 提交后对未转交回执的调用进程执行 SIGKILL，同键重试仍在位置 2，报告仅一条。暂停、停写、确认恢复后仍为 paused，另行解除。并发改写 AGENTS.md 后旧写入返回 RECOVERY_REQUIRED，保留改动。撤销演练编辑后重读规约再确认。
6. 按两仓原生入口运行 `just pr-preflight` 和 `node ops/ci/pr-scope-report.js --base <基线>`。bodapi 11/11，未分类路径触发 Heavy all，真实 Heavy 待验。prismitm 首次预检发现链接指向忽略目录，将 Markdown 链接改指受跟踪的 vendor 源，指定 `PRISMITM_PR_PREFLIGHT_BASE=github/main` 后通过。测试移走旧实施目录时，bodapi 的 checkpoint 测试找不到脚本，prismitm CI 的 unittest 发现路径失效。
7. 核对 stopped、held=false、pending=null 和零占用，再切回原提交与原材料。单独移出新增的忽略目录和 setup 链接，保存本地票与 Run。逐项对照备份，三个副本的旧 summary 与原文逐字节一致。用本地测试会话 bind、compact、resume、unbind，解绑后旧 Hook 静默。bodapi 原生 checkpoint 用例 7/7，prismitm 主线协调测试 6/6，带用户改动副本 7/7。

### 迁移判断

- bodapi 可在固定工具包和依赖齐备的工作树试用。旧 checkpoint 测试、项目规则引用、未分类路径和真实 Heavy 验收需要在项目内处理。
- prismitm 干净主线可试用。本地定制现场保留原锁和用户文件，需要先核对 26 项的可信来源或另行明确迁移取舍，并同步处理旧 CI、agy 和 Pi 的实际宿主配置。
- 两仓保留旧调用方。正式退役前分别用获授权的业务 Wave 验证当前角色、独审、远端写回、PR、适用 CI、核销和回退。历史 PR 只读证据与本地迁移任务仅覆盖本次试用范围。

固定候选 0.3.0-wave.5.0 在同库接手并交还 [13](13-release.md#comments)，Run 41ec35a8-41b4-443e-b258-0bf5f948f6f3。
