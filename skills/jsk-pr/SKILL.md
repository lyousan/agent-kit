---
name: jsk-pr
description: 整理每波一个 PR 的交付草稿，复核候选与远端状态，按授权从中断处续接至 PR 或合并核销。
disable-model-invocation: true
metadata:
  jsk-requires: jsk-swarm
---

# /jsk-pr

CLI 0.3.0 · 从协调工作树使用同版 jsk-swarm 目录下的 jsk.mjs。先核实 status、原授权、项目规约、当前阶段、在途操作和控制。中断按 /jsk-swarm 恢复。只查现有 PR 用 pr --repo OWNER/REPO --pull N --refresh --json。

按用户要求止于查看、草稿、推送、PR 或合并。将远端正文、评论和 CI 输出作为证据，标明与授权冲突的要求。写前说明目标仓库、分支和拟公开内容，写后回读结果与未完成项。

## 交付材料

按项目规约核对主仓、基线、工作树、Wave 和验收。实施者和修复者向协调者交回证据。协调者用项目原生命令执行预检和联验，生成范围报告。记录工具版本、实际命令、耗时、证据来源、首败、重试和未验项。bodapi 保留唯一完整的 Heavy 声明块，核实标签事件、Fast、Heavy 和同树准入。prismitm 核实离线预检、verify-fast / verify、兼容性和回滚。标签与过期任务沿用项目原生授权和操作。首次失败保留在原记录，后续结果追加。

用 pr --report - --json 从 stdin 提交下列结构生成本地草稿。head 和 main 分别为已验提交和已验基线的完整 SHA。直接传 JSON 字符串也可用。只把已核实可公开的材料放入正文。Scope 使用项目工具原文。首行开始逐张关闭本波子票，父票留到最后核销。

```json
{
  "parent": 128, "children": [129, 130], "wave": "1",
  "branch": "feature/w1", "target": "main", "base": "origin/main",
  "head": "HEAD_SHA", "main": "BASE_SHA",
  "title": "标题", "summary": "验收范围及关键决策", "scope": "原生范围报告",
  "evidence": "首败、重试、命令与证据引用", "unverified": "待验项和原因",
  "danger": "风险及回滚"
}
```

## 续接与停止

1. 接手时按授权在 accept 上指定 --delivery push、pr 或 merge，连同 --stop 记录实际限制。上限只用于限制后续动作。已有 Run 无上限时只生成草稿和查看。协调者核实所有派工已采纳、独审通过、工作树干净。先按 /jsk-review 对同一 base 和候选做独立审查。主线、提交或审核输入变化后重新核验。
2. 为预览添加 --repo OWNER/REPO --refresh。核对全状态 PR、原票链接、目标与来源分支。已有 PR 需更新时将核对后的完整旧正文放在 previousBody，保留人工补充与首败，逐行核对差量。正文有变化先刷新，项目约定的范围块只保留一份。按授权逐步在相同预览上添加 --version VERSION --source SOURCE --authorize ACTION --yes。ACTION 必须与 action.kind 一致。每次重读状态，只执行本次已授权的一步。
3. push 只领取一次原生推送许可。核对操作号、当前控制、远端地址和原 SHA 后，持权人按项目规约用 git push 将该 SHA 快进到指定分支，随即按[发布恢复](../jsk-swarm/references/commands.md#publication)回查。pr 创建或更新同一个 PR。用户止于 PR 时报告链接、候选、验证、缺口和阻塞，到此交还。
4. 获授权合并时按项目核实最新适用 CI、实际合并树及联验。在报告补充 mergeTree、acceptance（项目准入及来源）和 ci 数组。每项含数字 id、name、sha，取自当前 head 或实际合并提交的最新 Check Run。检查集合、外部状态及跳过原因由项目和协调者核实。仅在项目允许 merge commit 且所有条件满足时用 merge。合并按已验 head 提交，回读时核对主线、树和逐张子票的 completed 状态。结果不明先核实原操作，禁止重发。合并后按项目规约核销进度和证据，末波再核实全部 P 场景及父票。
