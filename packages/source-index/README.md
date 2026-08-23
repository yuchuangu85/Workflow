# @mx/source-index

- 职责：源码仓库管理（本地/在线双端、多仓库）：S7 仓库配置与同步；S8 三层索引
- 依赖：@mx/core-config、@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：主设计 §11.1（clone none/shallow、同步策略、离线降级）
- 测试：pnpm --filter @mx/source-index test
- 说明：git 操作用 execFile 数组化（不走 shell）；remote none 模式用无工作副本缓存按需拉取
