# @jira/core-storage

- 职责：SQLite 持久化（9 张业务表 + 审计 + 本地搜索）+ 迁移 + 审计写入器
- 依赖：@jira/shared-telemetry（logger/redactor）
- 对外契约：主设计 §5 ER / §14.3 审计、upgrade-migration §3、UI 分册 §4.1 本地搜索
- 测试：pnpm --filter @jira/core-storage test
- 说明：驱动 node:sqlite（内置零依赖，要求 Node >= 22.5 / Electron >= 37）；审计只增不改由类型面保证；FTS5 按能力检测，不可用降级 LIKE
