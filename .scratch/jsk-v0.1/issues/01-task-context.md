# 01: 从本地 Markdown 读取一张开发票

**What to build:** 在普通目录或 Git 仓库运行 `jsk context --task <文件>`，直接看到要做什么、原始验收和待确认条件。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [x] 用 Node ESM 提供可调用的 CLI。`node --test` 能启动独立进程读取本票和一份无编号样例。
- [x] 识别 Matt 加粗与普通字段，保留标题、状态、直接阻塞原文及复选框。无验收编号时引用原文，缺失信息标为待确认。
- [x] 输出项目根、稳定任务引用和来源版本。中文及含空格路径可用，同名票据在不同项目中可区分。
- [x] 默认输出简短文本。`--json` 只在标准输出返回一个含 `schemaVersion` 的结果，诊断走标准错误。文件缺失或不可读时指出目标和原因。
- [x] 断网、无 Git、无 Hooks、无配置时可读票。读前读后目录内容一致。

## Comments

2026-12-27 · Codex · 项目验收通过

Wave 0 源码候选，`node --test` 通过 2 项。通过真实 CLI 读取本票与无编号样例，核对字段、路径、缺失信息、错误通道和只读行为。
