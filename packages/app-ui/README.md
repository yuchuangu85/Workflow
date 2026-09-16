# @jira/app-ui

- 职责：Electron React 渲染进程，S15~S17 接入业务页面
- 依赖：@jira/shared-ipc
- 对外契约：docs/design/ui-design.md、docs/contracts/ipc-protocol-spec.md
- 发布边界：v1 不发布独立 Web 应用；Vite 仅可经 `MX_WEB_URL` 嵌入 Electron 做渲染层热更新。
  浏览器直接运行没有主进程 bridge，必须拒绝 IPC 调用。
- 测试：pnpm --filter @jira/app-ui test
