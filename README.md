# Jira 故障自愈 Agent 客户端

> 单号 → 下载日志 → AI 分析 → 按原因路由 Agent → 结合本地源码定位根因 → 修复方案 → 人工确认 → 修复 → 按 commit 模板提交 → push → 标记已解决 → 人工验证 → 点击走单同步 Jira。

GUI、CLI、stdio MCP 共用本地宿主；除工单主流程外，也支持独立调用内置或导入的 Application Skill，包括声明式脚本和产物下载。当前使用顺序见[项目功能流程](docs/architecture/project-functional-flows.md)，当前实现与未来通用引擎的区别见[平台架构](docs/architecture/workflow-platform-architecture.md)。

## 发布形态

| 形态             | 入口                                                       | 说明                                              |
| ---------------- | ---------------------------------------------------------- | ------------------------------------------------- |
| 桌面（Electron） | `pnpm --filter @jira/app-main dev:electron`（构建见下）    | UI 基线：列表/筛选/流程可视化/Skill 管理/报告导出 |
| CLI / MCP        | 开发用 `pnpm --filter @jira/app-main dev:cli`，分发包安装后用 `jira-agent` | 同一宿主的工单/Skill 操作与 stdio MCP；不承诺公共 Registry 上存在发布包 |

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

Jira MCP 的服务器绑定和站点地址可在 **设置 → Jira MCP** 修改。站点地址使用实际 Jira 站点（可含部署上下文路径），不能填写 MCP 服务端接口地址；应用没有预设站点。保存后复用所选服务器的 `X-JIRA-URL` 配置并重建连接，MCP 服务端地址和 Token 保持不变。已有配置会自动回显；MCP 管理中的服务器编辑仍读写同一份地址，不创建重复配置。

### AI 连接

打开 **设置 → AI 连接**，选择 **Codex、Claude 或 Pi**。点「自动检测本地配置」自动填充能识别的模型和 API 地址；检测到可用的 API Key 时，保存连接即可将 Key 写入 Workflow 本机凭证库。也可手动填写连接名称、模型、API 地址、协议和 Key。保存后，可以先「测试已保存连接」，再启用为默认连接；无需重启，新建的常规工单任务和默认应用 Skill 调用会采用它。已经绑定连接快照的任务不会被切换到另一个 API；编辑或删除原连接时，后续发送会拒绝使用旧快照。

- **Codex**：OpenAI Responses API；读取用户级 Codex 配置及受支持的 API Key。
- **Claude**：Anthropic Messages API；读取用户级 Claude 配置及支持的 Anthropic 环境变量。
- **Pi**：读取用户选定的模型提供商；仅支持可通过 OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages 连接的提供商。不会启动 Pi CLI。

这三种连接使用 Workflow 自己的受控 Agent 与工具执行流程，不会继承外部 CLI 的 OAuth 登录、插件、Hooks 或权限。非回环地址仅允许 HTTPS，保存前须明确允许 Workflow 向所选地址发送任务数据；测试只发送一条固定提示，不发送 Jira、日志或源码。专用的 Jira 修复诊断连接仍按其独立策略配置。AI 设置写入需要桌面应用持有工作区宿主，不通过外部 CLI/MCP 发布配置操作。

任务的 **N2 日志下载**统一调用 `jira-agent/skills/jira-log-downloader` 的受控 JSON 入口。需要可用的 Python；Jira 地址和 Vault 凭证由宿主读取当前设置，不能由模型指定，也不会回退通用 URL 下载器或另一套原生实现。GUI 展示真实文件/字节进度；完整文件保存到“设置 → 日志下载与管理”的目录后展示实际路径，并提供“打开日志文件夹”。部分失败保留证据并转人工，不自动重试或自动开始分析。受控模式不下载未授权外链、不自动解压；这些来源不会被冒充为下载成功。

应用设置的“通用”模块支持简体中文与 English 即时切换，语言偏好保存在本地并在下次启动时恢复。渲染层使用 `i18next` + `react-i18next`，语言资源位于 `packages/app-ui/src/i18n/locales/`；新增文案时必须同时补齐 `zh-CN.json` 与 `en.json`。

### 工单聊天

点击窗口右上角的 **AI 聊天** 打开右侧面板。工单详情和分析流程会带入当前单号，其他页面可以手动输入单号。同一工单可建立多个会话；不同单号的会话和上下文独立保存在本机，关闭面板或重启后仍可查看。可按消息选择「设置 → AI 连接」中已保存的连接或填写该连接支持的模型 ID，不修改应用默认连接。

回复逐步显示，生成时可停止；仅支持文本和 Markdown。聊天会把该会话内用于上下文的消息发送给本次所选连接，不会自动读取 Jira、日志或源码，也不会执行工具。历史存于应用工作区的 `ticket-chat/history.sqlite`，不随现有数据备份导出。

## 同一份 jira-agent 分析：GUI 和 CLI

工单详情的 **只读故障分析** 会创建一项独立分析任务，不运行原有自动修复流程。可在**任务中心**打开同一任务并查看阶段、报告、证据 SHA-256 或阻塞原因。CLI 与 GUI 必须连接相同的 `MX_AGENT_HOME`；两边按 **taskId** 接续，不按 Jira 单号猜测任务。

```bash
# 首选：配置好 Jira 的桌面作为宿主，启动桌面前设置 MX_AGENT_CLI_GRANTS=control。
# 或在单独终端运行 headless；仅在宿主已有可用的受托凭证时才能读取 Jira。
MX_AGENT_DESKTOP_GRANTS=control jira-agent host start --allow control

# 另一个终端（已安装 CLI；源码 checkout 可用 pnpm dev:cli 代替 jira-agent）
jira-agent fix start MX-123 --review --command-id mx-123-analysis-01
jira-agent fix list --ticket MX-123
jira-agent fix attach TASK_ID
jira-agent fix show TASK_ID
```

`--review` 是可选的：勾选 GUI 中对应选项或传入此参数，会先等你决定是否读取工单及附件。打开 GUI 任务详情或在交互终端 `attach`，按显示的任务版本作答；两端同时回答，只有一个决定生效。Ctrl-C 只断开终端；取消要用 `fix cancel TASK_ID --revision N`。脚本可用 `fix watch TASK_ID --after N --json` 从上次输出的 `events.nextCursor` 接续。

同一命令 ID 与相同参数重投返回原任务；新一轮分析用新 ID。`start` 只表示接纳，最终以 `phase` 为准。离线分析不调用模型；若显式启用本机模型，还需桌面宿主的原生确认。附着到 headless 的 GUI 不能代替该确认。宿主崩溃后，未完成任务标记为 `interrupted`，不会重跑。默认分析不会修复、提交、评论或走单。见[证据与模型配置](docs/contracts/external-api-spec.md#jira-fix-m1)和[交互与恢复契约](docs/contracts/external-api-spec.md#jira-fix-m2)。

另有默认关闭的 **M3 受控写**：符合宿主策略的新任务可在 GUI 审阅完整补丁，或用 `jira-agent fix write-plan TASK_ID --stage repair --text` 查看同一提案。修复验证、本地提交＋记录＋评论、Jira 走单分别要求桌面宿主原生确认；不会 push。本机配置、CLI 执行命令、签名交付凭据与支持边界见[受控写操作契约](docs/contracts/jira-fix-controlled-writes.md)。

**M4 持久会话**：在任务详情打开“任务会话”，或从终端运行 `jira-agent chat create TASK_ID`。两端可按同一会话 ID 追问、查看带证据的回答和归档。默认只解释该任务的公开报告，不调用模型；聊天文字不会触发 Git 或 Jira 写入。见[会话命令与本机模型配置](docs/contracts/jira-fix-conversations.md)。

## CLI 用法

CLI 和外部 MCP 与 GUI 复用任务运行时、日志 Agent 和门禁。先打开 GUI，或在独立终端启动持久宿主；默认只读，写入权限需显式授予。GUI 的外部授权通过启动前的 `MX_AGENT_CLI_GRANTS` / `MX_AGENT_MCP_GRANTS` 设置。完整参数、自动任务策略、MCP 客户端配置及安全边界见 [外部 API 与 CLI 契约](docs/contracts/external-api-spec.md)。

GUI 可附着相同 `MX_AGENT_HOME` 的已有 headless 宿主，附着端权限由宿主的 `MX_AGENT_DESKTOP_GRANTS` 指定，默认只读。三个入口必须指向相同应用目录才能看到同一批任务与 Skill run；附着 GUI 不会解锁或降级 headless 无法访问的 OS 保护 Vault。

全流程模块化的目标设计见 [Workflow 平台架构](docs/architecture/workflow-platform-architecture.md)：统一应用命令/查询、版本化持久工作流、独立业务模块，以及三入口共享的交互/活动/产物契约。[会话设计](docs/architecture/conversation-agent-architecture.md)只定义可选对话入口与投影。上述平台重构尚未实现，不代表现有 CLI/MCP 已具备目标契约或全部失败分支的对等能力。

```bash
jira-agent host start --allow control,approve,configure,automatic
jira-agent task create MX-123
jira-agent task get TASK_ID
jira-agent task watch TASK_ID
jira-agent call config.get --params '{"scope":"user"}'
jira-agent mcp serve
```

`host start` 和 `mcp serve` 是长驻进程，分别在宿主终端与 MCP 客户端进程中运行；其他命令从独立终端调用。

```bash
jira-agent mcp list | add <json> | remove <id> | test <json>
jira-agent logs tail [--lines N] [-f]
jira-agent skill list | import <file> | export <id>
jira-agent report export --task <taskId> [--format md|html] [--name <文件名>]
```

目标兼容矩阵见 **docs/quality/performance-compatibility.md**（macOS 13+/Win10/11/Linux；工作区与 CLI 宿主 Node ≥22.5；Electron ≥37（内置 Node）；git ≥2.30）；完整平台与外部依赖矩阵尚未全部验证。`@jira/core-storage` 使用 `node:sqlite`，因此运行 app-main 或全 workspace 前应使用 Node 22.5+。

## 架构

```text
packages/
  shared-ipc        # 协议/错误码/channel/筛选契约
  shared-telemetry  # 日志/脱敏/追踪/文件轮转
  core-config       # 配置 Schema/Vault/Profile/工作区路径
  core-storage      # SQLite(node:sqlite) 迁移/DAO/审计/FTS
  mcp-client        # MCP 多服务器/9 状态连接机/路由降级
  jira-client       # Jira REST 兜底/走单闭环/JQL 编译
  source-index      # 源码索引(符号/blame/向量/git)
  llm-client        # LLM 多 Provider + 本地 CLI
  agent-runtime     # Agent SPI/路由/Tool Loop/Codex 与 Claude SDK Adapter
  task-core         # TaskFSM/门禁/流水线/沙箱/日志分析
  skill-engine      # Node Skill 三级覆盖/渲染引擎/内置 skill
  skill-runtime     # Application Skill Catalog/不可变 Snapshot/Tool Schema
  toolbox           # 16 个受限只读 Agent 工具及结果边界
  report-engine     # 报告 md/html 渲染
  duplicate-detector# 重复问题召回/判定/聚类
  data-lifecycle    # 数据保留/预算/清理与备份边界
  upgrade-manager   # 升级日志/快照/恢复协议
  app-main          # owner host/任务/Skill 执行与 Trust/GUI-CLI-MCP 装配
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

## 内置与导入 Skill

三入口共用应用的 Application Skill 服务，不依赖个人 Codex/Claude 的 Skill 目录。内置包随桌面和 CLI 分发，外部目录通过“导入完整 Skill”或 `application-skill import` 接入，保留 `SKILL.md`、scripts、references、assets 和依赖声明。

1. 配置或导入 Skill Root，查看标准等级、冲突与声明 Tool；导入默认只读，不执行脚本。
2. 若需要脚本，选择受支持 Runtime、显式解释器及信任级别，授予当前内容对应的 Trust，再准备环境。Python 使用现有离线依赖准备；Node/Shell 需要 `externalProcess`。
3. 选择“指令调用”让配置好的模型/SDK 使用 Skill，或“脚本执行”直接运行声明 Tool；后者不需要模型。SDK Profile 可在界面配置，密钥只写入 Vault。
4. 按返回的 run ID 在任一已授权入口查询状态、事件、取消或下载宿主确认的产物。关闭 CLI/MCP 连接不撤销任务；宿主重启后未完成 Skill run 标记 interrupted，不自动重放。

当前指令调用会先预检包内全部声明 Tool；有脚本声明的包，即使模型最后没有执行脚本，也需先完成对应 Trust/环境准备。纯说明包可不配置脚本 Runtime。

```bash
# 同一宿主的其他终端；先完成上面的 Runtime、Trust 和环境准备
jira-agent application-skill list
jira-agent application-skill providers
jira-agent application-skill import /absolute/path/to/team-skill
jira-agent application-skill run-tool builtin-application-skills/offline-report build-report --params '{"title":"离线报告"}'
# app-codex 是已配置且启用的应用 SDK Profile，不是自动存在的个人 CLI 登录态
jira-agent application-skill invoke builtin-application-skills/offline-report --profile app-codex --params '{"title":"Agent 报告"}'
jira-agent application-skill get RUN_ID
jira-agent application-skill events RUN_ID
jira-agent application-skill cancel RUN_ID
```

导入、Profile/Root 配置、Trust 和环境准备需要 `configure`，生产执行/取消需要 `control`，结果查询需要 `read`。CLI/MCP 默认只有读取权限；不能用执行权限自行授予 Trust。无 `skill.json` 的包可提供说明/资源，但不会凭空获得脚本执行入口。旧 `skill import` 仍用于 Node Skill manifest，不等同于完整 Application Skill 包安装。

当前支持显式 Python、Node、Shell；Node 第三方依赖安装、Windows Shell、非 Python 容器执行不支持，URL/归档安装未实现。本地 Runner 不是 OS 沙箱。完整接口和例子见[统一 Skill 契约](docs/architecture/unified-application-skills.md)，验证范围见[验收基线](docs/quality/application-skill-runtime-validation.md)。

## MCP Skill Catalog（可选只读兼容）

除应用管理的本地 Root 外，Agent 分析可配置只读 MCP Skill Catalog。该适配器通过 `list_skills` / `read_skill` 读取服务端返回的元数据和说明，不将远端返回的路径当成本地 Root，也不授予脚本执行权限；不可用时不影响本地 Root。无需为了运行应用内置或已导入的 Skill 安装额外 Loader。

1. 安装并确认 `agent-skill-loader` 命令可用；
2. 在“MCP 管理”添加一个 stdio 服务器，并将相同 ID 显式写入 `skills.catalogProviders.mcpSkillLoader.serverId`；下例使用 `agent-skill-loader`，不是硬编码的唯一 ID；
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

此配置保存到 `mcp-servers.json`；另在应用 `config.json` 中添加 `skills.catalogProviders.mcpSkillLoader.serverId`。stdio 启动仍受应用 `security.mcp.allowStdio` 和服务器工具策略约束。

Agent 的自动/固定候选先经过宿主目录和 Profile 作用域筛选，再按执行路径加载说明。MCP 兼容来源仅提供只读内容；可执行工具必须来自应用显式 Root 的有效快照和声明，不能用 MCP 元数据替代本地授权。

旧 Node Skill 文件夹导入可以保留 `.py` 源码、相对路径和哈希，但这些内容仅是上下文资产，不自动执行。需要真实脚本调用时使用上面的 Application Skill 导入和 Runtime 流程；应用不会从 Markdown 推断命令，也不在任务路径调用 `install_skill`。

如果此前把 Token 直接写在 `mcp-servers.json` 的 `headers` 里，升级后首次启动会自动把它搬进凭证库并把该字段改成 `vault://` 引用，原值不丢；“编辑”弹窗对已填过的 Token 显示“已配置”和尾部掩码（如 `****wxyz`），输入框保持为空，留空即不修改，粘贴新值则替换。
工单中心将查询分为两个区域：**MCP 查询**只显示一个自然语言输入框，原文交由 Jira MCP 的自然语言工具解释（模块/项目范围一律可选，即使 MCP 工具 Schema 把项目字段标为必填，客户端也不再本地拦截，缺省时直接省略该参数由 MCP 决定检索范围）；**Jira 条件查询**集中承载模块名称、关键字和结构化筛选条件，并生成 JQL。筛选、重复查找和增量拉取都依赖结构化条件，只在 Jira 条件查询区显示。增量拉取必须输入模块名称（内部作为 Jira 项目标识固定加入 JQL）；关键字和其他筛选条件均为可选。拉取过程中可安全停止：当前请求页会先保存到本地并持久化游标，后续点击增量拉取会从已保存进度继续。

## 任务中心：Jira Agent 分析（只读）

在工单列表或详情里选择「Jira Agent 分析（只读）」，到任务中心查看进度和报告。原有人工和自动修复入口保持不变。只读任务复用 Jira 日志目录和下载确认，分析时不会再次读取 Jira 附件正文，也不会修改源码、提交、评论或走单。

常规任务和只读任务的 N3 日志分析使用选定的 AI 连接，常规任务遵守已绑定的 Profile 快照。支持在 AI 设置中配置的 Codex OpenAI Responses 工具调用连接，以及 Claude Agent SDK 或兼容的 Claude Anthropic API 连接。选择分析日志后直接由所选连接读取本任务选定的文件，不再弹出二次授权窗口。模型端点可能收到日志内容，Workflow 只保存文件引用和分析结论，不入库原始正文。两条路径互不回退。

Codex 通过 `read_task_log` 按范围读取本次选定的 UTF-8 日志，不启动 CLI 或 shell；Claude 继续使用原生 `Read`。N3 将实际读到的有界连续首段交给仓库内 `jira-agent` 的分析入口：`inspect` → 专项分析 → `reconstruct`。识别到 ANR 时使用已固定的 `llm-anr` 适配器，无法执行所需专项时不降级为成功。报告仅包含核验通过的引用及分析范围，不会触发内核的 `repair`、`bugfix` 资料阶段或 Git/Jira 写入，也不等同于确认根因或真实设备复现。

源码构建仍打包固定版本的 `jira-agent/skills/llm-anr`。N3 的委派入口不改变独立 `jira-fix-agent` 或 `fix.start` 的配置。

关闭连接到独立宿主的窗口不会取消任务；重新连接后可查看同一任务和报告。若宿主重启且没有可核验的检查点，任务会标明中断，不自动重放下载或模型调用。

完成上述只读分析后，可在**同一任务**选择「设置修复方案」。选择已配置的本地仓库和最多 8 个仓库相对源码文件；桌面宿主先确认向绑定到 loopback 的 Jira Fix 模型提供这些文件的 **Git HEAD 快照**，然后按 `jira-bugfix` 生成最小补丁。核对基线、范围、diff 和命令，再单独批准隔离应用并验证。新的提案会使此前验证失效。第三期不写原工作区、不提交、不推送、不改 Jira。

第三期复用现有受限验证器：配置项 `workspace.validation.commands` 必须是绝对路径的原生 Node `--check 文件` 或受限 `javac`，覆盖所有实际改动文件。仅支持受控 JS/Java 文件，不启用 Gradle、自定义脚本或源码执行；通过只证明列出的隔离检查，**不等同于 Android 全量编译、设备复现或验收**。本机模型沿用 `MX_AGENT_FIX_MODEL_PROVIDER`、`MX_AGENT_FIX_MODEL_ORIGIN` 和 `vault://jira-fix-local-model` 的既有绑定；独立 headless 宿主不能替代桌面 owner 的原生确认。隔离副本存放在应用工作区的 `reviewed-repairs/<工作区 ID>/checkout`。

## GUI 自动执行

N2 日志获取现在由 `log-download-agent` 执行：模型通过 `jira.listLogAttachments` 读取当前任务已授权的附件元数据，再用 `jira.downloadLogs` 选择相关附件。主进程仍持有 Jira 凭据、下载目录和大小/二次确认门禁；模型不能提供 URL、路径或其他工单号。没有工具成功回执时，模型文本不被当成下载成功；缺少模型或下载失败会转人工，不回退为固定流程自动下载。`.log`、`.txt`、`.gz` 之外的压缩包/外链仍保留原来的人工处理路径。

工单列表和详情页保留原来的人工“开始分析”，并增加“自动执行”入口。每次启动单独选择源码仓库、新建修复分支、文件/目录范围、日志处理方式、置信度和授权有效期；commit、push、Jira 状态流转分别显式授权，默认不勾选，不复用到其他任务。

流程页显示执行模式、授权范围、到期时间和转人工原因，并提供“接管并暂停”。授权范围内的节点由现有 `TaskRunner` 自动推进；低置信度、缺失信息、额外日志确认、超范围或未授权写操作会保留人工检查点。自动任务先验证再 commit，验证失败或 diff 变化时不提交。接管、中止、重试和重启都不继承自动授权；已经发出的外部写操作不能撤回。写入节点已领取一次性许可后被接管时，会保留现场并要求人工核对后新建任务，不自动重发。

本地自动流程测试使用真实 worktree、commit 和临时裸 Git 仓库，Jira/Agent 使用测试替身；`test:automation-smoke` 验证生产 Electron GUI 的授权交互与布局。这些证据不替代真实 Jira、真实模型和真实远程仓库验收。

## 实现与验收状态

未完成需求、延期能力和最终验收规则统一维护在[实现 TODO](docs/planning/implementation-todo.md)，外部验证与延期安全项见[细化 Backlog](docs/planning/refinement-backlog.md)。历史 S0~S22 依赖与 M1~M5 映射见[开发依赖图](docs/architecture/development-dependency-diagram.md)，不再单独维护一份里程碑完成表。

仓库内测试通过不代表真实 Electron/Jira/MCP/LLM、真实远程 Git、安装包或三平台验收通过；各项结论必须附带对应环境和证据。

## 文档

- [文档总索引](docs/README.md)：全部设计、架构与流程图、契约、验收规范及模块说明。
- [主设计总纲](docs/architecture/jira-agent-client-design.md) · [平台架构](docs/architecture/workflow-platform-architecture.md) · [界面设计约定](DESIGN.md)。
- [项目功能流程](docs/architecture/project-functional-flows.md) · [统一 Application Skills](docs/architecture/unified-application-skills.md)：启动、配置、内置/导入包、三入口执行、取消和产物读取。
- [分析流程图](docs/architecture/analysis-flow-state-diagram.md) · [开发依赖图](docs/architecture/development-dependency-diagram.md)。
- [未完成需求](docs/planning/implementation-todo.md) · [待补充与外部验收](docs/planning/refinement-backlog.md)。
