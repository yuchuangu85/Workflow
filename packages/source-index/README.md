# @mx/source-index

- 职责：源码仓库管理 + 三层索引：S7 仓库配置与同步；S8 符号索引 / blame / 向量索引 / 联合检索
- 依赖：@mx/core-config、@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：主设计 §11（仓库双端多仓库、AST 符号索引、git blame、向量检索、跨仓库定位）
- 测试：pnpm --filter @mx/source-index test
- 说明：符号索引 v1 为多语言正则扫描器（可换 tree-sitter）；向量索引的 embedding 当前为 HashEmbeddingProvider（测试/降级），S10 LLM Client 注入真实实现；remote clone=none 的向量构建在 S10 扩展
