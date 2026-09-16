# @jira/app-main

- 职责：Electron 主进程、CLI 宿主、preload 桥与任务运行时装配。
- 主要能力：注册受保护的 IPC handlers/topics，装配配置、存储、MCP/Jira、Agent、Skill、源码索引、Toolbox、报告和 `TaskRunner`，并提供任务队列、恢复预检、人工门禁、日志下载、修复工作区及 CLI 命令。
- 依赖：`@jira/agent-runtime`、`@jira/core-config`、`@jira/core-storage`、`@jira/duplicate-detector`、`@jira/jira-client`、`@jira/llm-client`、`@jira/mcp-client`、`@jira/report-engine`、`@jira/shared-ipc`、`@jira/shared-telemetry`、`@jira/skill-engine`、`@jira/skill-runtime`、`@jira/source-index`、`@jira/task-core`、`@jira/toolbox`。
- 对外契约：`docs/contracts/ipc-protocol-spec.md`、`docs/contracts/config-schema-spec.md`、`docs/design/task-queue-concurrency.md`、`docs/design/task-pause-abort-resume.md`、`docs/architecture/application-skill-runtime-design.md`。

## 当前实现边界

- `TaskRunner` 已连接工单/日志、Agent Router、源码定位、方案校验、隔离修复工作区、验证、Git commit/push 和 Jira 走单门禁；所有外部写操作仍必须经过对应人工 Gate 和真实结果校验。
- Application Skill 运行时通过显式 Skill Root、不可变 Snapshot、Trust Grant 和受限 Python Tool Runtime 接入主进程；Skill 正文和脚本不会因发现而自动执行。
- 主进程 IPC 采用白名单 channel、sender/frame 校验、CSP、请求大小与速率限制；浏览器直接访问 renderer 开发服务没有可信 preload bridge，不能作为独立 Web 入口。
- 仓库内测试和 mock 集成测试不等同于真实 Electron UI、真实 Jira/MCP/LLM、真实远程仓库或跨平台安装包验收；完整边界以根目录 README 和 `docs/quality/performance-compatibility.md` 为准。

## 开发与验证

```bash
pnpm --filter @jira/app-main test
pnpm --filter @jira/app-main typecheck
pnpm --filter @jira/app-main dev:cli
pnpm --filter @jira/app-main dev:electron
pnpm --filter @jira/app-main test:electron-smoke
```

`pnpm-workspace.yaml` 显式允许受锁文件和校验和约束的 `electron` 安装脚本下载对应平台二进制；因此 clean checkout 的 Electron 冒烟可实际启动主进程。`test:electron-smoke` 使用 Playwright 启动构建目录的 production `file://` renderer，并在临时应用目录中检查 preload bridge 和设置页导航；它不替代安装包、升级、签名或三平台验收。`dev:electron` 会先构建 TypeScript，再启动 Electron。安装包使用 `dist:mac`、`dist:win` 或 `dist:linux`，输出到 `packages/app-main/release/`。
