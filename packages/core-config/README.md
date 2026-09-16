# @jira/core-config

- 职责：主配置（schema 校验/三级合并/fail-safe/热加载）+ Vault 凭证 + 工作区布局
- 依赖：@jira/shared-ipc、@jira/shared-telemetry
- 对外契约：docs/contracts/config-schema-spec.md §1/§2、主设计 §2 D8、MCP 分册 §3.4
- 测试：pnpm --filter @jira/core-config test
- 说明：Vault 当前为文件后端（AES-256-GCM，key 0600），Electron safeStorage 后端在 Electron 形态接入时启用
