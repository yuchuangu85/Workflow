# @mx/task-core

- 职责：任务编排核心（主设计 §6/§8）：TaskFSM、Gate 门禁、HandoffController、Arbitrator、Pipeline
- 依赖：@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：主设计 §6 状态机 / §14.1 门禁、Agent 分册 §6/§8、P1-6/7
- 测试：pnpm --filter @mx/task-core test
