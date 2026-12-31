---
name: jsk-tidy-workspace
description: 只读盘点 worktree、Docker 临时栈和大目录，按确认范围清理并验收，支持整机巡检。
disable-model-invocation: true
---

# /jsk-tidy-workspace

## 1. 只读盘点与确认

先读项目的 `AGENTS.md`、`docs/agents/` 和主树 `orca.yaml`，核对常驻服务、临时栈命名、数据保留要求和 `archive:` 钩子。
复用项目已有的收尾命令和配置。用 `df -H`、`git worktree list` 和可用的 `docker system df` 记录基线。

从目标仓库运行随包脚本（Node.js ≥ 22.20.0，按实际安装位置调整路径）：

```sh
node .agents/skills/jsk-tidy-workspace/scripts/audit-workspace.mjs
```

- 默认盘点当前仓库全部 Git worktree（含 Orca 子树）、有路径证据的 Docker 挂载与残留栈、受保护卷数量和 `/tmp` 顶层大目录。
- 用户显式指定 `--all` 或整机巡检时，追加本机所有 Orca Git 工作区、全局 Docker 候选、Orca `agy-sessions` 和 `chat-scratch`。
  只用本机记录匹配本地路径。列出未覆盖的主机，在对应主机上单独盘点其工作区。
  仅做 macOS 整机磁盘专项时读取 [machine-disk-macos.md](references/machine-disk-macos.md)。
- `--root <dir>` 指定仓库，`--base <ref>` 指定合入基线（默认依次尝试 origin/main、main、origin/master、master）。
  `--min-mb <n>` 调整大目录阈值（默认 100 MB），`--json` 便于复核单项证据。
- 核对报告开头的覆盖范围（JSON 的 `coverage`）。工具缺失、查询失败或扫描不完整时，报告受影响项，补齐证据后再处理。
- 基线和远端分支只反映本地已有引用。引用过期时先核实，短名有歧义时用完整引用重跑，如 `--base refs/heads/main`。

### 核对分级

| 级别 | 判据与处理 |
| --- | --- |
| BLOCKED | 主树、当前会话树、基线分支、进行中的 Git 操作、锁定、脏树、挂子树、活跃终端或 Agent、固定、运行中容器引用、孤立提交、状态不明。列原因，保留。 |
| Tier 1 零风险 | 已合入、干净且无占用的树，已合入且无树检出的闲置分支，确认废弃的 Created 孤儿容器，可再生缓存。 |
| Tier 2 需确认 | 未合入但有其他分支保留历史的树、仅停止容器引用的树、未注册目录、临时产物、失去工作目录的 Exited 栈和死栈命名卷。 |
| Tier 3 选做 | 仅整机专项按用户需求列出闲置 SDK、模拟器、下载文件等。 |

- 对照 Orca 注释和分支用途，核对 Git 忽略的本地数据。历史 `done` 会话本身不算活跃。
  HEAD 未合入且任何远端分支和自身以外的本地分支都不包含它时，按孤立提交保护。
- Docker 按 bind、Compose 工作目录和配置文件的实际路径核实归属。仅当同项目全部容器均为 Created 且工作目录均已消失时，列为孤儿候选。
  任何容器仍挂载的卷、仍有容器的项目卷都受保护。只有项目名可查的死栈卷在 `--all` 中逐个核对。常驻栈即便已停也保留数据。
- 临时目录逐个确认归属与用途。进程打开、容器引用、含工作树或涉及当前会话的目录保留。
  全局 `lsof` 只覆盖可见句柄。对未注册目录另查嵌套仓库、隐藏文件与使用方，禁止按目录名批量删除。

在对话里给出精简表，逐项列出级别、对象、依据、估算大小（可用时）和拟执行的精确原生命令。
默认只在对话展示，仅整机深度报告或用户明确要求归档时写文件。
**到此停下，等用户确认具体项或明确的一组。** 只要求盘点时以此表收官。

## 2. 按确认执行与验收

执行前复跑只读盘点，核对目标路径、HEAD、分支、占用和确认时一致。状态变化或命令失败时暂停该项并汇报。
涉及多个仓库时，在各自主树操作。先处理确认废弃的临时栈，再复查卷和树，最后清理已核准的目录。

- 容器按 ID 或名称逐个 `docker rm`，卷按全名 `docker volume rm`。删除容器后新出现的候选卷需另行确认。
- Orca 托管树一律走 `orca worktree rm --worktree path:<绝对路径> --delete-branch`，同步更新注册表。
  主树有 `archive:` 时展示钩子内容与影响，经确认加 `--run-hooks`。若钩子已负责拆栈，避免重复操作。
- 仅在无 Orca 或已确认非托管时，逐棵 `git worktree remove -- <绝对路径>`。闲置分支用 `git branch -d -- <分支>`。
  对尚未合入的树，删除前再次核对保留提交的分支，避免同批删除最后一份历史。
- 禁止删除当前会话所在树。禁止默认建议或执行 `docker image prune -a`、`docker volume prune -a`、
  `rm -rf /tmp/*` 或 `rm -rf /private/tmp/*`。IM 数据只走应用内存储管理，严禁直删容器目录。

按原范围复跑脚本和基线命令。Orca 托管树同时用 `orca worktree ps --json` 核实注册记录。
核对确认项已移除、保留项仍在、常驻服务状态正常。用同一文件系统的可用空间差报告实际变化，
逐项列出成功、跳过、失败及仍受保护的对象。
