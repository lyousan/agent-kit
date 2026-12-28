# 06: 按会话找回工作并核对 Orca 交接

**What to build:** 压缩或换人时从正确工作树定位原任务，验证宿主归属和未读消息后确认协调权。

**Blocked by:** 04

**Status:** ready-for-agent

- [x] Codex 和 agy 可选提示只引导重读，旧指针、错误工作树和暂停保持安全。
- [x] 核对原 Orca Run、Task、Dispatch、Worker、收件项和接收会话。run-use 丢回执先回查。
- [x] 多 Agent 演练叠加协调者失联、Worker 中断、暂停和未读消息，核对恢复、旧权失效和最终释放。

## Comments

2026-12-28 · Codex · 项目验收通过

固定入口 0.3.0-wave.2.1，Run e9c0b368-853b-43fa-8cda-5ce034362f08 在位置 6 交还。候选 0.3.0-wave.2.2，清单摘要 760508e8b7f23ecff6d3c8970258e8bbae876c22f8e7143e0980056bce7c2567。

Codex 和 agy 可选提示、Orca 归属与收件核实、交接后派工复查。协调者和 GitHub 回执同时丢失时，接收者可核清原评论，禁止重发。写回保留 Markdown 代码示例。真实开发 Run 在位置 2 压缩，经 3、4 原绑定恢复。Node 22.20.0、24.15.0、26.15.0 各 146/146，固定版 68 份材料与 705 份依赖文件一致，隔离专项 6/6。两棵 Worker 树叠加中断、协调者失联、切权后 SIGKILL、暂停、消息窗口缺口和未读，切权调用一次，旧绑定失效，候选续接后占用归零。本机 Orca 只读核对 4 项任务和 2 个历史 Worker，独立库准备和撤回前后宿主代次均为 1。GitHub 写入与 Orca 切权使用替身，Worker 使用独立 CLI 进程。Hook 用模拟事件验证，实际宿主安装和两仓迁移留待试用。

固定候选 0.3.0-wave.2.2 在同库接手并交还 [07](07-review.md#comments)，Run 6c2c4078-4449-4fe9-a10a-4cc7ee81fec8。
