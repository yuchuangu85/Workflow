# @jira/app-main

- 职责：Electron 主进程、CLI 宿主、preload 桥与任务运行时装配。
- 主要能力：注册受保护的 IPC handlers/topics，装配配置、存储、MCP/Jira、Agent、Skill、源码索引、Toolbox、报告和 `TaskRunner`，并提供任务队列、恢复预检、人工门禁、日志下载、修复工作区及 CLI 命令。
- 依赖：`@jira/agent-runtime`、`@jira/core-config`、`@jira/core-storage`、`@jira/duplicate-detector`、`@jira/jira-client`、`@jira/llm-client`、`@jira/mcp-client`、`@jira/report-engine`、`@jira/shared-ipc`、`@jira/shared-telemetry`、`@jira/skill-engine`、`@jira/skill-runtime`、`@jira/source-index`、`@jira/task-core`、`@jira/toolbox`。
- 对外契约：`docs/contracts/ipc-protocol-spec.md`、`docs/contracts/config-schema-spec.md`、`docs/design/task-queue-concurrency.md`、`docs/design/task-pause-abort-resume.md`、`docs/architecture/application-skill-runtime-design.md`。

## 当前实现边界

- `TaskRunner` 已连接工单/日志、Agent Router、源码定位、方案校验、隔离修复工作区、验证、Git commit/push 和 Jira 走单门禁。默认保持逐项人工审批；GUI 可授予单任务、限时、限定仓库/分支/文件的自动执行权限。自动决定仍经 GateManager，写入前重新校验授权；不继承到重试或重启。
- 自动任务在 commit 前执行创建时快照中的验证命令，验证失败或改变 diff 时不提交。commit、push、Jira transition 分别授权；置信度不足、缺少权限、特殊日志处理或 Jira 必填信息不全时保留现有人工检查点。
- N2 使用独立日志下载 Agent 与受限工具，不再直接按固定清单下载全部附件。API/CLI Model Transport 使用同一 `LlmClient` 的有界 Tool Loop；SDK Runtime 通过任务级 Gateway 获得相同两项日志工具。凭据、文件路径、实时附件清单、取消和授权始终由宿主管理；重试须重新确认，恢复时已有私有产物不静默重复下载。
- Application Skill 运行时通过显式 Skill Root、不可变 Snapshot、Trust Grant 和受限 Python Tool Runtime 接入主进程；Skill 正文和脚本不会因发现而自动执行。
- 主进程 IPC 采用白名单 channel、sender/frame 校验、CSP、请求大小与速率限制；浏览器直接访问 renderer 开发服务没有可信 preload bridge，不能作为独立 Web 入口。
- 外部 CLI 与 stdio MCP 复用同一宿主、TaskRegistry、Agent 和门禁。`jira-agent host start` 启动持久无窗口宿主，`jira-agent mcp serve` 提供协议入口；默认只读，控制、审批、配置和自动执行分别授权。GUI 可通过私有本地 RPC 提供相同操作，禁止同一应用目录同时启动两个宿主。完整调用与 Vault 边界见 [外部 API 契约](../../docs/contracts/external-api-spec.md)。
- 仓库内测试和 mock 集成测试不等同于真实 Electron UI、真实 Jira/MCP/LLM、真实远程仓库或跨平台安装包验收；完整边界以根目录 README 和 `docs/quality/performance-compatibility.md` 为准。

## 开发与验证

```bash
pnpm --filter @jira/app-main test
pnpm --filter @jira/app-main typecheck
pnpm --filter @jira/app-main dev:cli
pnpm --filter @jira/app-main dev:electron
pnpm --filter @jira/app-main test:electron-smoke
pnpm --filter @jira/app-main test:automation-smoke
pnpm --filter @jira/app-main test:external-smoke
```

`pnpm-workspace.yaml` 显式允许受锁文件和校验和约束的 `electron` 安装脚本下载对应平台二进制；因此 clean checkout 的 Electron 冒烟可实际启动主进程。`test:electron-smoke` 使用 Playwright 启动构建目录的 production `file://` renderer，并在临时应用目录中检查 preload bridge 和设置页导航；它不替代安装包、升级、签名或三平台验收。`dev:electron` 会先构建 TypeScript，再启动 Electron。安装包使用 `dist:mac`、`dist:win` 或 `dist:linux`，输出到 `packages/app-main/release/`。
