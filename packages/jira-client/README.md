# @mx/jira-client

- 职责：Jira REST 兜底客户端（P0-4 端点清单落地）；S14 补走单门禁与评论回写
- 依赖：@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：docs/rest-api-endpoints.md §2、主设计 §9.2
- 测试：pnpm --filter @mx/jira-client test
- 说明：token 经 vault 解析后由 tokenProvider 注入；写操作 approvalId 参数 S12 接入 Gate 校验
