# @mx/agent-runtime

- 职责：Agent SPI 与注册表（Agent 分册 §4）：类型契约、L1 规则引擎、Registry、三种 loader、冒烟自检
- 依赖：@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：docs/agent-routing-orchestration-design.md §4、builtin-agents-prompts.md 输出契约
- 测试：pnpm --filter @mx/agent-runtime test
- 说明：Agent 的 analyze 经注入的 Analyzer 执行器运行（S10 接入 LLM）；plugin loader 的动态加载在 S10 补受限环境
