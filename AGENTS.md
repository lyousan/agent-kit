# agent-kit 开发导航

本仓库是一个 **Agent Kickstart**，其中 `jsk` 是基于 Matt 工作流、从真实工程中持续沉淀的极薄增强层（Skill + 可选 Hook + 确有确定性收益的小脚本）。

- **少即是多**：能靠清晰 Markdown 规则或上游工具（Orca、Matt skills、Git、`gh`、`npx skills`）解决的，绝不写脚本或自建状态机。
- **零依赖自包含**：确定性脚本使用零依赖 Node ESM（`.mjs`，Node >= 22.20.0），放在对应 `skills/<name>/scripts/` 下，确保 `npx skills add` 安装后开箱即用。
- **验证**：改动脚本后运行 `node --test`。
