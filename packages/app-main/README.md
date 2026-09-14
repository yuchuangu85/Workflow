# @jira/app-main

- 职责：Electron 主进程 + CLI 宿主 + preload 桥（S0 空壳）
- 依赖：@jira/shared-ipc
- 对外契约：docs/ipc-protocol-spec.md §2（contextBridge 双形态之一）
- 测试：pnpm --filter @jira/app-main test
- 说明：electron 二进制在受限环境跳过下载，完整安装后 npm run dev:electron 启动
