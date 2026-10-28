# Jira 故障自愈 Agent 客户端

> 单号 → 下载日志 → AI 分析 → 按原因路由 Agent → 结合本地源码定位根因 → 修复方案 → 人工确认 → 修复 → 按 commit 模板提交 → push → 标记已解决 → 人工验证 → 点击走单同步 Jira。

## 发布形态

| 形态             | 入口                                                       | 说明                                              |
| ---------------- | ---------------------------------------------------------- | ------------------------------------------------- |
| 桌面（Electron） | `pnpm --filter @jira/app-main dev:electron`（构建见下）    | UI 基线：列表/筛选/流程可视化/Skill 管理/报告导出 |
| CLI              | `pnpm --filter @jira/app-main dev:cli` 或 `npx jira-agent` | 脚本化：logs tail / mcp / skill / report          |

**v1 不发布独立 Web 应用。** `app-ui` 的 Vite 服务只用于 Electron 渲染层热更新：先运行
`pnpm dev:renderer`，再以 `MX_WEB_URL=http://127.0.0.1:5173 pnpm dev:electron` 启动 Electron。
浏览器直接访问该服务没有受信任的主进程 bridge，会明确拒绝 IPC 调用；安装包也不启动 HTTP 或
WebSocket 服务端。若将来恢复 Web 目标，必须先实现并验收本地认证 transport、事件重放和
浏览器安全边界，不能把该开发服务当作产品入口。

## 快速开始

```bash
# 0) 引导 pnpm（无全局权限环境）
npm install --cache "$PWD/.npm-cache" --logs-dir "$PWD/.npm-logs"
./node_modules/.bin/pnpm install --store-dir "$PWD/.pnpm-store"

# 1) 测试 / lint / typecheck
./node_modules/.bin/pnpm -r test      # 当前仓库全量测试
./node_modules/.bin/pnpm -r lint
./node_modules/.bin/pnpm -r typecheck
npm run docs:check                    # 文档链接/编号/契约枚举一致性

# 2) 覆盖率（核心 8 包 ≥80%，S21 验收）
./node_modules/.bin/pnpm --filter @jira/task-core --filter @jira/core-storage --filter @jira/agent-runtime --filter @jira/shared-telemetry --filter @jira/skill-engine --filter @jira/duplicate-detector --filter @jira/report-engine --filter @jira/app-main test:coverage

# 3) CLI 分发验证（pack + 临时安装 + 冒烟）
bash scripts/pack-cli.sh

# 4) Electron 安装包（自动构建全部 workspace 包和 UI）
./node_modules/.bin/pnpm --filter @jira/app-main dist:mac     # dmg
./node_modules/.bin/pnpm --filter @jira/app-main dist:win     # nsis exe
./node_modules/.bin/pnpm --filter @jira/app-main dist:linux   # AppImage
```

安装包输出到 `packages/app-main/release/`。`electron-builder` 已作为项目开发依赖固定版本；首次安装依赖或打包时仍可能下载对应平台的 Electron 与打包工具资源。

应用设置的“通用”模块支持简体中文与 English 即时切换，语言偏好保存在本地并在下次启动时恢复。渲染层使用 `i18next` + `react-i18next`，语言资源位于 `packages/app-ui/src/i18n/locales/`；新增文案时必须同时补齐 `zh-CN.json` 与 `en.json`。

## CLI 用法

全流程模块化的目标设计见 [Workflow 平台架构](docs/architecture/workflow-platform-architecture.md)：统一应用命令/查询、版本化持久工作流、独立业务模块，以及三入口共享的交互/活动/产物契约。[会话设计](docs/architecture/conversation-agent-architecture.md)只定义可选对话入口与投影。上述平台重构尚未实现，不代表现有 CLI/MCP 已具备目标契约或全部失败分支的对等能力。

```bash
jira-agent mcp list | add <json> | remove <id> | test <json>
jira-agent logs tail [--lines N] [-f]
jira-agent skill list | import <file> | export <id>
jira-agent report export --format md|html --task <taskId> [--name <文件名>]
```

目标兼容矩阵见 **docs/quality/performance-compatibility.md**（macOS 13+/Win10/11/Linux；工作区与 CLI 宿主 Node ≥22.5；Electron ≥37（内置 Node）；git ≥2.30）；完整平台与外部依赖矩阵尚未全部验证。`@jira/core-storage` 使用 `node:sqlite`，因此运行 app-main 或全 workspace 前应使用 Node 22.5+。

## 架构

```text
packages/
  shared-ipc        # 协议/错误码/channel/筛选契约
  shared-telemetry  # 日志/脱敏/追踪/文件轮转
  core-config       # 配置 Schema/vault/工作区路径
  core-storage      # SQLite(node:sqlite) 迁移/DAO/审计/FTS
  mcp-client        # MCP 多服务器/9 状态连接机/路由降级
  jira-client       # Jira REST 兜底/走单闭环/JQL 编译
  source-index      # 源码索引(符号/blame/向量/git)
  llm-client        # LLM 多 Provider + 本地 CLI
  agent-runtime     # Agent SPI/路由/内置 7 Agent
  task-core         # TaskFSM/门禁/流水线/沙箱/日志分析
  skill-engine      # Node Skill 三级覆盖/渲染引擎/内置 skill
  skill-runtime     # Application Skill Catalog/Snapshot/Trust/Tool 契约
  toolbox           # 16 个受限只读 Agent 工具及结果边界
  report-engine     # 报告 md/html 渲染
  duplicate-detector# 重复问题召回/判定/聚类
  app-main          # 主进程 handlers/任务运行时/CLI
  app-ui            # React 渲染层（列表/流程/Skill/报告）
```

## Jira MCP（工单中心必填）

工单中心的服务器搜索、增量拉取、批量导入和状态刷新只通过 Jira MCP 读取，不使用 Jira REST 自动兜底。首次使用请先：

1. 在“MCP 管理”添加并启用 Jira MCP 服务器。应用提供 `mcp-jira` 与 `mcp-confluence` 两个内置模板，模板只带请求头与凭证结构，**不含任何服务地址**：在“MCP 管理 > 内置模板”里手动填写你所在环境的 MCP 服务端地址与站点地址后点“按模板添加”，再点“编辑”填入自己的 Token；
2. 打开“设置 > Jira MCP”；
3. 选择 Jira MCP 服务器；应用会从该服务器的 `list_tools` 自动识别工单查询工具，并按 `inputSchema` 适配参数；
4. 保存后点击“测试读取”。

独立绑定保存在 `~/.mx-jira-agent/jira-mcp.json`；未配置时工单中心可以查看本地缓存，但远程查询、拉取和导入按钮不可用。

服务地址不随应用发布：仓库与安装包里都不含任何 Jira/Confluence 站点或 MCP 服务端地址，全部由使用者在界面上手动输入，保存在本机 `~/.mx-jira-agent/mcp-servers.json`。地址位是必填项，编辑时清空会被拒绝保存。

Token 只保存在本机加密凭证库 `~/.mx-jira-agent/vault/`，`mcp-servers.json` 里只留 `vault://<条目名>` 引用，不会写入明文，也不会在界面回显。填完 Token 会自动重连对应服务器，不必重启应用。删掉按模板添加的服务器后不会在下次启动被塞回来，可在“MCP 管理 > 内置模板”里重新填地址添加。

## Agent Skill Loader（可选）

Agent 分析支持从 [`agent-skill-loader`](https://github.com/back1ply/agent-skill-loader) 动态发现 `SKILL.md`。这是可选的只读增强：未配置或服务不可用时，任务继续使用原有 Agent，不影响主流程。

1. 安装并确认 `agent-skill-loader` 命令可用；
2. 在“MCP 管理”添加一个 **id 必须为 `agent-skill-loader`** 的 stdio 服务器；
3. 只允许 `list_skills`、`read_skill` 两个工具，保持 `install_skill` 禁用；
4. 通过 `MCP_SKILL_PATHS` 指向团队/项目 Skill 目录，并显式设置 `MCP_WORKSPACE_ROOT`。

示例配置（`command` 推荐填写本机安装后的绝对路径）：

```json
{
  "id": "agent-skill-loader",
  "name": "Agent Skill Loader",
  "enabled": true,
  "transport": "stdio",
  "command": "/absolute/path/to/agent-skill-loader",
  "env": {
    "MCP_WORKSPACE_ROOT": "/absolute/path/to/workspace",
    "MCP_SKILL_PATHS": "[\"/absolute/path/to/workspace/.agent/skills\"]"
  },
  "toolPolicy": {
    "mode": "allow",
    "list": ["list_skills", "read_skill"]
  },
  "status": "active"
}
```

运行时流程为：Agent Router 先根据工单证据选 Agent，再用 Agent 描述、工单和证据对 Skill 元数据做保守匹配；仅最高分明确且不并列时调用 `read_skill`，正文只注入本次 Agent 上下文。每次分析重新调用 `list_skills`，因此新增或删除 `SKILL.md` 无需重启应用。

Skill 文件夹可以附带 `.py` 文件（根目录或子目录均可）。项目会在导入或动态加载时读取这些 Python 源文件，并记录相对路径、大小和 SHA-256；最多 32 个、单文件不超过 256 KiB、总计不超过 1 MiB，符号链接和虚拟环境目录不会被加载。脚本正文仅作为本次 Agent 的只读参考上下文，**不会自动执行**。审计只记录 Skill id、版本、来源、匹配依据以及 Skill/脚本哈希，不记录正文，也不会在任务路径调用 `install_skill`。

如果此前把 Token 直接写在 `mcp-servers.json` 的 `headers` 里，升级后首次启动会自动把它搬进凭证库并把该字段改成 `vault://` 引用，原值不丢；“编辑”弹窗对已填过的 Token 显示“已配置”和尾部掩码（如 `****wxyz`），输入框保持为空，留空即不修改，粘贴新值则替换。
工单中心将查询分为两个区域：**MCP 查询**只显示一个自然语言输入框，原文交由 Jira MCP 的自然语言工具解释（模块/项目范围一律可选，即使 MCP 工具 Schema 把项目字段标为必填，客户端也不再本地拦截，缺省时直接省略该参数由 MCP 决定检索范围）；**Jira 条件查询**集中承载模块名称、关键字和结构化筛选条件，并生成 JQL。筛选、重复查找和增量拉取都依赖结构化条件，只在 Jira 条件查询区显示。增量拉取必须输入模块名称（内部作为 Jira 项目标识固定加入 JQL）；关键字和其他筛选条件均为可选。拉取过程中可安全停止：当前请求页会先保存到本地并持久化游标，后续点击增量拉取会从已保存进度继续。

## 里程碑

> S0~S22 是开发计划步骤编号，不代表每一步的全部验收项均已完成。当前 `task-runner` 已接入 Agent Router、源码定位、方案校验、隔离 patch、真实 Git commit/push 与 Jira 走单门禁；但 `e2e-main-path.test.ts` 仍是 handler 装配配合 mock IPC/Jira HTTP 的集成测试，不是 Electron UI、真实仓库、真实 LLM 或真实 Jira 的端到端验收。

| 里程碑      | 步骤        | 当前状态                                                                   |
| ----------- | ----------- | -------------------------------------------------------------------------- |
| M1 地基     | S0~S6       | 基础代码与仓库内测试已具备；外部 MCP/Jira 兼容仍需专项验证                 |
| M2 分析     | S7~S11      | Agent 路由、源码定位与方案校验已接入；真实 LLM/仓库环境仍需专项验收        |
| M3 修复闭环 | S12~S17     | FSM、审批、隔离 patch、验证与 Git commit/push 门禁已接入；生产门禁仍未验收 |
| M4 走单闭环 | S14+S18+S21 | handler 级 mock 集成测试已覆盖走单主路径；不等同真实环境 E2E               |
| M5 规模化   | S19~S22     | 报告、重复检测与分发基线已具备；队列锁、生产门禁和规模化使用未验收         |

## 文档

- 设计：[docs/architecture/jira-agent-client-design.md](docs/architecture/jira-agent-client-design.md)（主设计总纲）
- 分册：[MCP](docs/architecture/mcp-multi-server-design.md) · [Agent 路由](docs/architecture/agent-routing-orchestration-design.md) · [Application Skill Runtime](docs/architecture/application-skill-runtime-design.md) · [UI](docs/design/ui-design.md) · [日志追踪](docs/design/client-logging-tracing-design.md)
- 契约：[IPC](docs/contracts/ipc-protocol-spec.md) · [配置 Schema](docs/contracts/config-schema-spec.md) · [Skill 变量目录](docs/contracts/skill-variable-catalog.md) · [REST 端点](docs/contracts/rest-api-endpoints.md)
- 工程：[开发计划](docs/planning/development-plan.md) · [ADR 索引](docs/adr/README.md) · [独立 ADR](docs/adr/) · [编码规范](docs/quality/coding-conventions.md) · [威胁模型](docs/security/threat-model.md) · [测试目录](docs/quality/test-case-catalog.md)
