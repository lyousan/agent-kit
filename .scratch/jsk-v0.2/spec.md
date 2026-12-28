# jsk v0.2 · 同机多 Agent 协作

## Problem Statement

同库不同工作树的 Agent 需要明确谁能写、出了故障谁负责处理。用户需要在换会话后辨认哪些工作仍在执行。

## Solution

从一张本地票内的独立步骤开始。沿用共享库、显式工作树和修改范围，先验证手工工作包，再接 Orca。流程见 [派工协议](../../docs/runtime.md#dispatch)。

## User Stories

- 用户用 /jsk-swarm board 查看目标、停止点、占用、异常与待裁决项。普通查看无需处理授权参数。
- Agent 用 JSON 定位当前角色、有效版本、关联对象、阻塞原因和下一步，只有受控命令能变更状态。
- 关闭面板、进程退出或会话压缩后，参与者从原库核对控制和在途事实。

## Implementation Decisions

协调者显式选择多人模式。保留原有单票路径。由用户或宿主准备独立工作树。首期手工传包，外部操作按原请求核实。共享视图只取必要字段。原始资料、会话凭据与控制授权按角色从执行入口读取。

## Testing Decisions

每票用前一固定版执行，源码用 node --test 回归，固定候选用独立仓库演练。人工视图验证可读理由和处置对象，机器视图验证枚举、稳定引用、重试及权限边界。按[故障表](../../docs/runtime.md#tests)区分本地进程、宿主替身和真实 Worker。

## Out of Scope

业务检查、跨机器迁移、通用消息系统与多 ADE SDK。

## Further Notes

沿用 [v0.1 项目核销约定](../jsk-v0.1/spec.md#implementation-decisions)。交还后回填票据与前序 Run，避免变更在途任务来源。
