# MCP 多服务器接入与手动配置 — 设计方案

> 主设计文档《Jira 故障自愈 Agent 客户端》§9「MCP 集成设计」的展开方案。目标：客户端可同时接入**多个 MCP 服务器**（stdio / Streamable HTTP / SSE 三种传输），全部支持**手动配置**、连接测试、工具白名单、命名空间路由、能力降级链、熔断自愈与全量审计。
>
> 版本：v1.0　状态：部分实现（设计基线）
>
> **当前实现状态（截至 2026-09-11）**：`@jira/mcp-client` 已实现配置存储与热加载、stdio、session-family Streamable HTTP、legacy SSE、连接代次、多服务器管理、工具注册/路由、熔断、健康探测、原生审批和配额；桌面生产装配已启动 manager health/watch，并在关闭时清理。客户端 `initialize` 提供 `2025-11-25`，接受 `2024-11-05` / `2025-03-26` / `2025-06-18` / `2025-11-25`，明确拒绝 `2026-07-28` stateless/MRTR。HTTP SSE 响应按流增量消费并用每条流自己的 `Last-Event-ID` GET resume，绝不重新 POST 结果未知的工具调用；首次 initialize 的 400/404/405 可一次性协商 legacy SSE endpoint。session 404、同 id 配置变更和目录刷新失败均通过撤销旧注册/连接后重建处理，不重放请求。主进程还向 manager 动态注册带 Schema 的 Jira REST 只读能力；这不替代 `JiraMcpTicketSource` 对已绑定 Jira MCP 工具目录的要求。上述状态来自本地源码与自动化测试，不代表真实远端服务已验收；完整管理 UI、聚合指标与远端兼容矩阵仍保留为 planned/验收边界。

---

## 目录

1. [目标与非目标](#1-目标与非目标)
2. [总体架构](#2-总体架构)
3. [配置设计](#3-配置设计)
4. [连接生命周期](#4-连接生命周期)
5. [工具注册与命名空间](#5-工具注册与命名空间)
6. [调用路由与降级链](#6-调用路由与降级链)
7. [安全设计](#7-安全设计)
8. [可观测与审计](#8-可观测与审计)
9. [对上层统一接口](#9-对上层统一接口mcpbridge)
10. [UI 设计](#10-ui-设计管理页)
11. [目录结构](#11-目录结构)
12. [节点细节描述](#12-节点细节描述)
13. [实施里程碑](#13-实施里程碑)

---

## 1. 目标与非目标

### 1.1 目标

| 编号 | 目标             | 说明                                                                                                                                                                                                |
| ---- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1   | 多服务器并发接入 | 同时维护 N 个 MCP 连接，单个服务器故障不影响其他服务器                                                                                                                                              |
| G2   | 三种传输         | 已实现 stdio、session-family Streamable HTTP 与 legacy SSE；支持增量 SSE、每流 resume、会话撤销和 initialize legacy 协商。明确不支持 2026-07-28 stateless/MRTR |
| G3   | 手动配置         | UI 表单 / CLI / 直接编辑 JSON 三渠道同源，保存即热加载                                                                                                                                              |
| G4   | 统一工具命名空间 | 跨服务器工具目录、命名空间隔离、冲突检测                                                                                                                                                            |
| G5   | 智能路由与降级   | 全限定调用、裸名解析、能力 fallback 链（MCP → REST）                                                                                                                                                |
| G6   | 连接自愈         | 健康检查、崩溃自动重启、熔断与半开探测                                                                                                                                                              |
| G7   | 安全             | vault 凭证引用、inspect 模式、工具白名单、日志脱敏                                                                                                                                                  |
| G8   | 可观测审计       | 状态/延迟/错误率指标 + 全事件审计                                                                                                                                                                   |

### 1.2 非目标

- 不实现 MCP Server 本体（本方案只做客户端）。
- 不做服务器自动发现 / 市场下载（保持显式配置，安全可控）。
- 不代管第三方云 MCP 服务。

---

## 2. 总体架构

```mermaid
flowchart TB
    subgraph UI["表现层"]
        U1["MCP 管理页<br/>列表 / 表单 / 工具浏览 / 日志"]
        U2["Agent / 编排层工具调用<br/>（无感走 MCPBridge）"]
    end

    subgraph CORE["MCP 子系统 · 主进程"]
        M0["MCPConfigStore<br/>配置读写 / Schema 校验 / 迁移 / 热加载"]
        M1["ConnectionManager<br/>多连接编排与生命周期"]
        M2["MCPConnection × N<br/>单服务器状态机"]
        M3["Transport 适配器<br/>stdio / http / sse"]
        M4["ToolRegistry<br/>工具注册表 / 命名空间 / 冲突检测"]
        M5["ToolRouter<br/>调用路由 / 歧义解析 / 降级链"]
        M6["HealthMonitor<br/>健康检查 / 自动重启 / 熔断"]
        M7["PolicyEngine<br/>白名单 / 脱敏 / 配额 / requiresApproval"]
        M8["MCPBridge<br/>对上层统一 API"]
    end

    subgraph EXT["外部 MCP 服务器"]
        E1["jira-mcp-server<br/>(stdio 子进程)"]
        E2["gitlab-mcp<br/>(session-family Streamable HTTP)"]
        E3["公司统一 MCP 网关<br/>(HTTP)"]
        E4["任意自定义 MCP<br/>(stdio / SSE)"]
    end

    U1 --> M0
    M0 --> M1
    M1 --> M2
    M2 --> M3
    M3 --> E1 & E2 & E3 & E4
    M2 --> M4
    M4 --> M5
    M5 --> M8
    M8 --> U2
    M6 -. 健康/熔断反馈 .-> M1
    M7 -. 过滤/脱敏 .-> M5
```

| 模块              | 职责                                                    | 关键约束                                                                          |
| ----------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------- |
| MCPConfigStore    | 配置唯一事实源，读写/校验/合并，变更广播热加载事件      | 三渠道（UI/CLI/文件）全部落此；严格 load fail-closed，host-only 迁移只处理原始 user 文件的凭证替换                                                     |
| ConnectionManager | 服务器集合的增删启停、连接编排、状态汇总                | 一个服务器一个连接对象                                                            |
| MCPConnection     | 单服务器状态机（§4），initialize 与请求管理             | session-family HTTP 增量流/恢复已实现；不支持 2026-07-28 stateless/MRTR，完整状态指标仍 planned |
| Transport 适配器  | stdio / http / sse 三种传输的编解码与握手               | 差异封装在适配器内；`http` 与 `sse` 是不同配置值，前者不是 SSE 的别名             |
| ToolRegistry      | list_tools 结果缓存、命名空间、冲突检测                 | 工具目录是路由与 Agent 提示词的唯一来源                                           |
| ToolRouter        | 全限定/裸名解析、优先级、歧义处理、降级链               | 每笔调用记录实际命中的服务器                                                      |
| HealthMonitor     | 心跳、自动重启、熔断半开                                | 不干扰业务调用路径                                                                |
| PolicyEngine      | 白名单过滤、敏感信息脱敏、配额、高危工具标记            | 所有出站调用前执行                                                                |
| MCPBridge         | 对编排层/Agent 暴露统一只读 API                         | 上层不感知服务器拓扑                                                              |

---

## 3. 配置设计

### 3.1 配置存储与合并

| 层级        | 路径                                | 作用域 | 说明                                                          |
| ----------- | ----------------------------------- | ------ | ------------------------------------------------------------- |
| 用户级      | ~/.mx-jira-agent/mcp-servers.json   | 全局   | 个人常用服务器（Jira、GitLab、公司网关）                      |
| Jira 工单源 | ~/.mx-jira-agent/jira-mcp.json      | 全局   | 工单中心必填绑定：仅保存 serverId；工具与参数在运行时自动发现 |
| 项目级      | <workspace>/.mx-jira-agent/mcp.json | 单项目 | 项目专属服务器，可与团队成员共享（仓库内）                    |

- 合并规则：**project > user**；同 id 的服务器以项目级配置覆盖（深度合并，toolPolicy 整体替换）。
- 加载流程：读取 → JSON Schema 校验 → 语义校验 → 版本迁移 → 广播热加载。任一层失败都**拒绝生效**并保留上一次可用配置（fail-safe）。

### 3.2 服务器配置模型

| 字段        | 必填 | 适用     | 说明                                                       |
| ----------- | ---- | -------- | ---------------------------------------------------------- |
| id          | 是   | 全部     | 唯一标识（字母/数字/-/_），缺省时作为命名空间              |
| name        | 否   | 全部     | 显示名                                                     |
| enabled     | 是   | 全部     | 是否加载并建立连接                                         |
| transport   | 是   | 全部     | stdio / http / sse                                         |
| command     | 是   | stdio    | 可执行程序（npx/node/python 等）                           |
| args        | 否   | stdio    | 参数数组；**spawn 数组化执行，不走 shell**                 |
| env         | 否   | stdio    | 环境变量；值支持 vault:// 引用                             |
| envFile     | 否   | stdio    | 本地 .env 文件路径（不影响全局环境）                       |
| url         | 是   | http/sse | 端点；默认仅允许 https，localhost 例外可配                 |
| headers     | 否   | http/sse | 自定义头；值支持 vault:// 引用                             |
| auth        | 否   | http/sse | 凭证引用，自动放入 Authorization: Bearer                   |
| namespace   | 否   | 全部     | 工具命名空间前缀（默认取 id）                              |
| toolPolicy  | 否   | 全部     | { mode: allow/deny, list: [] } 工具白名单/黑名单           |
| status      | 否   | 全部     | active / inspect；**新服务器默认 inspect**（工具全部禁用） |
| timeout     | 否   | 全部     | { connectMs: 10000, requestMs: 60000 }                     |
| retry       | 否   | 全部     | { max: 3, backoffMs: 500 }                                 |
| healthCheck | 否   | 全部     | { enabled: true, intervalMs: 30000 }                       |
| priority    | 否   | 全部     | 裸名解析优先级（数字，小者优先）                           |
| fallbackFor | 否   | 全部     | 声明可承接的能力组（如 ["jira"]），参与降级链              |
| tags        | 否   | 全部     | 分组标签（prod/staging/internal，用于 UI 过滤）            |

### 3.3 完整示例

```json
{
  "$schema": "./mcp-config.schema.json",
  "version": 1,
  "defaults": {
    "timeout": { "connectMs": 10000, "requestMs": 60000 },
    "retry": { "max": 3, "backoffMs": 500 },
    "healthCheck": { "enabled": true, "intervalMs": 30000 }
  },
  "servers": [
    {
      "id": "jira-prod",
      "name": "Jira 生产环境",
      "enabled": true,
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "jira-mcp-server@1.2.0"],
      "env": {
        "JIRA_URL": "https://jira.example.com",
        "JIRA_PAT": "vault://jira-prod-pat"
      },
      "namespace": "jira",
      "status": "active",
      "toolPolicy": {
        "mode": "allow",
        "list": ["get_issue", "search_issues", "add_comment"],
        "requiresApproval": ["add_comment"]
      },
      "quota": { "qps": 10, "maxConcurrent": 4, "dailyLimit": 5000 },
      "priority": 10,
      "fallbackFor": ["jira"],
      "tags": ["prod"]
    },
    {
      "id": "gitlab-mcp",
      "name": "GitLab",
      "enabled": true,
      "transport": "http",
      "url": "https://mcp-gw.example.com/gitlab",
      "auth": "vault://gitlab-token",
      "namespace": "git",
      "status": "inspect",
      "toolPolicy": { "mode": "deny", "list": ["create_repo", "delete_branch"] },
      "priority": 20
    },
    {
      "id": "company-gw",
      "name": "公司统一 MCP 网关",
      "enabled": true,
      "transport": "http",
      "url": "https://mcp.example.com",
      "headers": { "X-Team": "mx-client" },
      "namespace": "gw",
      "status": "active",
      "priority": 30,
      "fallbackFor": ["jira", "git"]
    }
  ]
}
```

### 3.4 凭证引用（vault://）

- `env` / `headers` / `auth` 中的秘密写为 **`vault://<条目名>`**；建连前由应用 Vault 解析到临时配置，原配置不会被明文回写或记录。`auth` 解析后注入 `Authorization: Bearer ...`，且不得与显式 Authorization header 并存。
- `env` / `headers` 中名称被识别为 credential-like 的字段必须是精确 `vault://` 引用；普通非敏感键可保存字面量。`auth` 始终必须是精确 Vault 引用。普通 load/watch 对旧明文凭证严格 fail-closed。host-only `migrateLegacySecrets` 直接读取原始 user 文件而非 fallback，用凭证占位清洗后验证其余结构，只允许现有凭证字面量替换成有效 Vault 引用；转换结果需通过完整校验，并在提交前比对原始字节后原子 rename。project overlay 被拒绝；启动装配只用该通道迁移内置服务器声明的 header，自定义 `env` / `auth` 仍需显式迁移。`envFile` 没有受控加载器，Schema/运行时均 fail-closed，必须改为逐项 `env` vault 引用。
- Vault resolver 缺失、条目缺失/为空或引用格式非法时连接失败；错误经过脱敏，不泄露 resolver 原始异常中的秘密。

### 3.5 手动配置三渠道（同源）

```mermaid
flowchart LR
    A["UI 表单<br/>（管理页向导 + 高级字段）"] --> S["MCPConfigStore<br/>（唯一事实源）"]
    B["CLI<br/>jira-agent mcp add/edit/remove/..."] --> S
    C["直接编辑 JSON<br/>（编辑器或导入导出）"] --> S
    S --> H["热加载事件<br/>→ ConnectionManager"]
```

| 渠道     | 命令 / 入口                                                                           | 适用场景                                                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI       | 管理页「添加服务器」向导                                                              | 日常使用、可视化测试连接                                                                                                                                                                                               |
| UI 编辑  | 管理页服务器列表「编辑」                                                              | 可视化编辑单个服务器：名称、url/command、启用开关、工具默认策略、请求头增删，以及内置模板服务器的 Token 填写；Token 只写入 vault，`headers` 里保持 `vault://` 引用                                                     |
| 内置模板 | 管理页「内置模板」区（`mcp-confluence` / `mcp-jira`）                                 | 模板只提供请求头与凭证结构，**不含任何服务地址**；用户手填 MCP 服务端地址与站点地址后「按模板添加」，再在「编辑」里填 Token。地址缺失时 `mcp.add` 以 `E_VALIDATION` 点名缺哪几项；删除后不会在下次启动复活（不做播种） |
| UI JSON  | 管理页「JSON 配置」与「导出配置」                                                     | 从本地选择 JSON 文件、只读预览后批量导入并添加；支持通用 `mcpServers`、以服务器名为顶层 key 的对象与本项目 `version/servers` 格式；导出当前规范 v1 JSON                                                                |
| UI 重连  | 管理页服务器列表                                                                      | `FAILED` 状态显示「重连」操作；手动重置失败连接并重新执行 initialize / tools/list，其他状态不允许重复重连                                                                                                              |
| CLI      | jira-agent mcp add / list / edit / remove / enable / disable / test / import / export | 脚本化、批量导入、CI 预置                                                                                                                                                                                              |
| 文件     | 直接编辑 mcp-servers.json（含 import/export）                                         | 团队共享配置、版本化管理                                                                                                                                                                                               |

- UI JSON 导入还接受服务器数组和单服务器对象；缺省 `transport` 时根据 `command`/`url` 推断，`disabled` 会转换为 `enabled`。导入在完整 Schema 校验后一次写入：同 id 更新，其余现有服务器保留，任一条非法则整批不生效。
- UI 导出使用 macOS/系统原生保存对话框选择目标文件，并在按钮旁即时展示进度、取消或成功结果；成功后同时将内容载入 JSON 编辑器，便于检查或再次导入。配置处于 fail-safe 回退状态时拒绝导出，避免把失效配置作为有效备份。
- 内置 JSON 示例使用占位地址且默认禁用，避免未修改路径就启动服务器；导入后若连接失败，列表状态会显示脱敏后的 stdio stderr、HTTP/TLS 或协议错误原因。
- 导出内容保留 `vault://` 凭证引用，不解析或写出钥匙串中的秘密；`env`/`headers` 中仍不应保存敏感明文。
- 不内置服务地址：仓库、构建产物与安装包都不含任何站点或 MCP 服务端地址。`BUILTIN_SERVER_PRESETS` 只声明请求头结构、凭证位（`secrets`）与待填地址位（`endpoints`：`kind: "url"` 是 MCP 服务端地址本身，`kind: "header"` 是写进请求头的站点地址）。因此模板不能在启动时播种（http 缺 `url` 过不了 Schema 4），必须由用户在 UI 填好地址后经 `mcp.add` 落盘；`mcp.add` 与 `mcp.update` 都用 `missingEndpoints` 校验，缺失或被清空时报 `E_VALIDATION` 并点名字段，避免存下连不上的空地址。
- 请求头凭证：`headers` 的值写成 `vault://<条目名>` 时，由 `secrets.resolveServerSecrets` 在每次建连前解析成真实值，配置文件与 IPC 响应始终只出现引用。内置模板的 Token 位（`X-JIRA-TOKEN` / `X-Confluence-TOKEN`）固定为引用形态，`mcp.update` 会把试图覆盖它们的明文改回引用，Token 只能经 `mcp.setSecret` 写入 vault。改完 Token 立即重连引用该条目的服务器，无需重启应用；条目缺失时该服务器停在 `FAILED`，状态列显示「vault 条目未配置」而不泄漏值。
- 遗留明文迁移：普通 `load()` / watch 不接受旧明文凭证，仍按 fail-safe 回退。启动装配的 `migrateBuiltinHeaderSecrets` 例外使用 host-only `ConfigStore.migrateLegacySecrets`：读取原始 user 文件（不读取 fallback），先把凭证位置清洗为占位值以验证非凭证结构，再仅允许内置 preset 声明的 header 从字面量替换为 `vault://`；转换结果需通过完整 Schema/安全校验。提交前重新读取并逐字节比对原文件，再以临时文件原子 rename，外部并发编辑时关闭失败。project overlay 直接拒绝，自定义服务器或 `env` / `auth` 不在自动范围，必须显式迁移。Vault 已有同名条目时不覆盖其值；迁移失败由启动状态报告，严格加载仍不会启用旧明文配置。
- 三渠道全部落 MCPConfigStore 同一写入路径：任何渠道修改 → 校验 → 持久化 → 广播热加载 → 按 diff 增量生效（新增服务器建连接、删除服务器断开、修改服务器重建连接）。
- 热加载失败（如新配置非法）→ 回滚保持旧配置并弹错误定位（文件+行号/字段）。

---

## 4. 连接生命周期

### 4.1 单服务器状态机

```mermaid
stateDiagram-v2
    [*] --> DISABLED : enabled=false 或手动停用
    DISABLED --> IDLE : 启用
    IDLE --> SPAWNING : 首次连接（stdio 启动子进程）
    IDLE --> CONNECTING : 首次连接（http/sse 拨测）
    SPAWNING --> INITIALIZING : 子进程就绪
    CONNECTING --> INITIALIZING : 握手成功
    INITIALIZING --> READY : initialize + 能力协商完成
    READY --> DEGRADED : 健康检查连续失败 / 请求超时率超阈值
    DEGRADED --> RECONNECTING : 指数退避重连
    RECONNECTING --> READY : 恢复
    RECONNECTING --> FAILED : 超过 retry.max
    READY --> FAILED : 协议错误 / stdio 崩溃且重启失败
    FAILED --> IDLE : 手动重试
    READY --> DISABLED : 用户停用 / 配置热更新
```

| 状态                    | 含义               | UI 展示              |
| ----------------------- | ------------------ | -------------------- |
| DISABLED                | 已停用，不建立连接 | 灰灯                 |
| IDLE                    | 等待首次连接       | 灰灯（闪烁）         |
| SPAWNING / CONNECTING   | 建立传输中         | 黄灯                 |
| INITIALIZING            | 协议握手与能力协商 | 黄灯                 |
| READY                   | 可用               | 绿灯 + 工具数 + 延迟 |
| DEGRADED / RECONNECTING | 异常，正在自愈     | 橙灯                 |
| FAILED                  | 不可用，需人工介入 | 红灯 + 最近错误      |

### 4.2 添加与测试连接时序

```mermaid
sequenceDiagram
    participant U as 用户
    participant UI as 管理页
    participant ST as MCPConfigStore
    participant CM as ConnectionManager
    participant CN as MCPConnection（临时）
    participant SV as MCP 服务器
    U->>UI: 填写表单（transport / 命令 / URL / 凭证引用）
    UI->>ST: Schema + 语义校验
    ST-->>UI: 通过 / 错误定位到字段
    U->>UI: 点击「测试连接」
    UI->>CM: testConnection(draftConfig)
    CM->>CN: 创建临时连接（不注册工具、不落库）
    CN->>SV: initialize + list_tools
    SV-->>CN: 协议版本 / 能力 / 工具清单
    CN-->>UI: 结果（版本、工具数、平均延迟）
    U->>UI: 保存
    UI->>ST: 持久化 + 广播热加载
    ST->>CM: diff 生效：新建正式连接
    CM->>CN: 建连 + 注册工具（inspect 模式默认禁用）
    CM-->>UI: 状态 READY + 工具目录更新
```

### 4.3 健康检查与自愈

- **心跳**：优先用服务器自带的 ping 工具；无 ping 时用低开销探测（重新 list_tools，结果比对缓存）。
- **自动重启**：stdio 子进程崩溃 → 指数退避重启（500ms 起，上限 30s），重启成功自动 initialize 恢复 READY。
- **熔断**：连续失败 N 次 → OPEN（拒绝路由，直接走降级链）→ 冷却 30s → HALF_OPEN 探测一次 → 成功 CLOSED，失败回到 OPEN。
- **隔离**：所有自愈只作用于本连接，绝不广播影响其他服务器。

---

## 5. 工具注册与命名空间

### 5.1 命名规则

- 全限定工具名：**<namespace>.<toolName>**（如 jira.get_issue、git.create_mr）。
- namespace 取配置字段，缺省 = 服务器 id；id 冲突由配置校验兜底。
- 冲突检测矩阵：

| 冲突类型                                  | 处理                                       |
| ----------------------------------------- | ------------------------------------------ |
| 同 namespace 内重名工具                   | 加载报错，提示修改 namespace 或 toolPolicy |
| 跨 namespace 同名工具                     | 允许共存，路由按 §6 解析                   |
| 与内置 REST 能力重名（如 jira.get_issue） | 默认 MCP 优先，可配置颠倒                  |

### 5.2 工具目录（ToolRegistry）

- 每个连接 READY 后拉取 list_tools，缓存：工具名、inputSchema、描述、所属服务器、来源（MCP/REST 内置）。
- 用途：① 路由候选集计算；② 调用前参数 Schema 校验；③ 生成 Agent 的可用工具提示词；④ UI 工具浏览页。
- 工具级运行态开关：用户可在浏览页启用/禁用单个工具（叠加在 toolPolicy 之上），并给高危工具打 **requiresApproval** 标记 → 调用时走主流程 Gate 确认。

---

## 6. 调用路由与降级链

### 6.1 路由决策

```mermaid
flowchart TD
    A["上层调用 mcp.call({serverId?, tool, args})"] --> B{"指定 serverId?"}
    B -->|是| C["按 id 直连<br/>（校验该服务器确实暴露此工具）"]
    B -->|否| D["裸名解析<br/>候选 = 启用 + READY + 暴露该工具的服务器"]
    D --> E{"候选数量?"}
    E -->|0| F["进入能力降级链<br/>MCP → REST → 报错"]
    E -->|1| G["直连执行"]
    E -->|>1| H{"priority 唯一最小?"}
    H -->|是| G
    H -->|否| I["歧义：抛 AmbiguousToolError<br/>UI / LLM 显式选择并记忆偏好"]
    G & C --> J["PolicyEngine：白名单 + 参数 Schema 校验 + 脱敏"]
    J --> K{"执行成功?"}
    K -->|是| L["返回 { ok, result, serverId, latencyMs, fallbackUsed }"]
    K -->|否| M{"错误分类?"}
    M -->|能力缺失 NotFound| F
    M -->|服务器错误 / 超时 / 熔断| N["记录失败计数<br/>降级到下一个候选或 REST"]
```

### 6.2 能力降级链（capability fallback）

- 能力矩阵沿用主设计 §9.2（MCP 工具 vs REST 兜底），升级为**可配置的多级链**：

```json
{
  "routing": {
    "bareToolResolution": "priority",
    "capabilities": {
      "jira.transition": { "providers": ["mcp:jira-prod", "rest:jira-rest-client"] },
      "jira.attachment.download": { "providers": ["rest:jira-rest-client", "mcp:company-gw"] },
      "git.create_mr": { "providers": ["mcp:gitlab-mcp"] }
    }
  }
}
```

- 链上逐级尝试：NotFound（该级无此能力）→ 下一级；AuthError/超时 → 记录熔断计数并尝试下一级；全部失败 → 返回聚合错误。
- 结果一致性：涉及状态变更的能力（如 jira.transition）以 REST 回查为准（沿用主设计 §9.3）。

---

## 7. 安全设计

| 层面     | 措施                                                                                                                                |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 进程执行 | stdio 用 spawn + args 数组（**不走 shell**），杜绝命令注入；配置界面明示「该服务器将以其配置在本机启动子进程」                      |
| 网络     | http/sse 端点必须是 HTTPS；仅严格回环地址允许 HTTP。公网明文 HTTP、URL 内嵌凭证、片段、跨源 legacy endpoint 和重定向均 fail-closed |
| 凭证     | `auth` 与 credential-like env/header 必须是精确 vault 引用；普通非敏感字面量允许。严格 load/watch fail-closed；仅原始 user 文件中的内置声明 header 可走 host-only、凭证替换限定、字节比对的原子启动迁移，project overlay 与自定义 env/auth 不自动迁移 |
| 首次信任 | **新服务器默认 inspect 模式**：普通能力由用户在工具浏览页逐个启用；被明确选为 Jira MCP 数据源后，应用只自动启用识别出的工单读取工具 |
| 工具管控 | toolPolicy allow/deny + 工具级开关；`requiresApproval` 通过 Electron 原生确认框与载荷哈希绑定的 Gate 一次性批准，renderer 不能直接提交“已确认”布尔值 |
| 参数校验 | 工具 `inputSchema` 非法、包含任意 `$ref` / `pattern` / `patternProperties` 或编译失败时默认禁用；调用前再次按受限 JSON 预算和 Schema 校验，失败不派发 |
| 脱敏     | 审计与日志中过滤 Authorization/headers 敏感键、PAT/token 正则、vault 条目名                                                         |
| 配额     | 每服务器 QPS/最大并发由进程内控制器先预留；每日额度由 SQLite 按服务器和 UTC 日期原子计数，持久化 store 缺失/失败时拒绝调用 |

---

## 8. 可观测与审计

### 8.1 指标

| 指标                | 维度              | 用途           |
| ------------------- | ----------------- | -------------- |
| 连接状态            | 每服务器          | UI 状态灯      |
| 调用延迟 P50/P95    | 每服务器 × 每工具 | 慢工具排查     |
| 错误率 / 超时率     | 每服务器          | 触发降级与熔断 |
| 重连次数 / 熔断状态 | 每服务器          | 自愈效果评估   |
| 每日调用量          | 每服务器 × 工具   | 配额与用量     |

### 8.2 审计事件

| 事件                             | 载荷                                                |
| -------------------------------- | --------------------------------------------------- |
| config.added / updated / removed | 配置 diff（脱敏）                                   |
| conn.state_change                | 状态机迁移（from → to + 原因）                      |
| conn.test                        | 测试连接结果                                        |
| tool.call                        | 服务器、工具、入参/出参（脱敏）、延迟、fallbackUsed |
| policy.denied                    | 被白名单/配额拒绝的调用                             |
| health.auto_restart              | 自动重启动作与结果                                  |

- 当前主进程已记录原生审批 Gate 审计，manager 保留有界的脱敏工具试用消息流。完整事件覆盖、P50/P95/错误率聚合和管理页完整日志抽屉仍是 planned 边界，不以现有日志冒充指标验收。

---

## 9. 对上层统一接口（MCPBridge）

```ts
// 编排层 / Agent 只看到统一 API，不感知服务器拓扑
interface MCPBridge {
  listServers(): Promise<ServerStatus[]>; // 状态 + 指标
  listTools(filter?: { serverId?; namespace?; enabledOnly? }): Promise<ToolInfo[]>;
  call(req: { serverId?: string; tool: string; args: unknown }): Promise<ToolResult>;
  resolveAmbiguity(choice: { serverId: string }): Promise<void>; // 记忆偏好
}
interface ToolResult {
  ok: boolean;
  result?: unknown;
  serverId?: string; // 实际命中的服务器
  latencyMs: number;
  fallbackUsed?: string[]; // 降级链路径
  error?: {
    code: "NotFound" | "Ambiguous" | "Auth" | "Timeout" | "CircuitOpen" | "Policy";
    message: string;
  };
}
```

- 主进程将 `jira-rest` 作为带 inputSchema 的动态 **只读** provider 注册到同一 manager；每次派发重新获取当前 Jira REST client，只开放登记的读取能力，未配置、Schema 不匹配或写操作均 fail-closed。
- `JiraMcpTicketSource` 的搜索、增量拉取、按单号导入和状态刷新仍固定读取用户显式绑定服务器的当前 MCP 工具目录，并按 `inputSchema` 识别查询能力；manager 中存在 Jira REST provider 不满足这一 catalog 前置条件，也不会让该 ticket source 静默改走 REST。Jira transition、评论、附件等写入仍由 Jira REST/工作流门禁负责。

---

## 10. UI 设计（管理页）

| 区域          | 内容                                                                                                                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 服务器列表    | 状态灯（§4.1 七色）、名称、transport 图标、工具数、P95 延迟、启用开关、编辑/测试/删除                                                                                                           |
| 添加/编辑表单 | transport 切换显示不同字段（stdio：命令/参数/env；http/sse：URL/headers/auth）；高级折叠区（timeout/retry/healthCheck/priority/toolPolicy）；凭证字段只接受 vault:// 引用，附「存入钥匙串」按钮 |
| 测试连接      | 一键 initialize + list_tools，展示协议版本、能力列表、工具数、延迟；草稿含 Vault 引用时必须与已保存的 transport/url/command/args/env/headers/auth 快照完全绑定，禁止 endpoint/命令重绑定                                                                                                              |
| Jira MCP 设置 | MCP 管理页中的独立必填配置区；只选择服务器，运行时通过 `list_tools` 与 `inputSchema` 自动识别查询能力，保存后可执行一条工单拨测                                                                         |
| 工具浏览      | 按服务器分组；每工具：名称、描述、inputSchema 预览、启用开关、requiresApproval 标记                                                                                                             |
| 日志抽屉      | 该服务器最近审计事件与原始错误流                                                                                                                                                                |

---

## 11. 目录结构

> 下列为逻辑结构。当前仓库的实际实现位于 `packages/mcp-client/src/{config-store,connection,manager,registry,router,transport}/`，管理页位于 `packages/app-ui/src/pages/McpPage.tsx`，CLI 宿主位于 `packages/app-main/src/cli.ts`；不要按旧的单包 `src/main/services/mcp` 路径查找源码。

```text
src/main/services/mcp/
├── config/
│   ├── schema.json          # 配置 JSON Schema；credential-like 明文由阻断式安全校验补充
│   ├── types.ts             # ServerConfig / ToolPolicy / CapabilityChain 等类型
│   ├── loader.ts            # 读取 / 合并（project>user）/ fail-safe 校验
│   └── store.ts             # 唯一事实源：写入 / diff / 热加载事件广播
├── core/
│   ├── manager.ts           # ConnectionManager：集合编排
│   ├── connection.ts        # MCPConnection：单服务器状态机
│   ├── transport/
│   │   ├── stdio.ts         # spawn 子进程 + JSON-RPC 编解码
│   │   ├── http.ts          # session-family HTTP：增量 SSE、每流 resume、会话撤销、legacy initialize 协商
│   │   └── sse.ts           # legacy SSE endpoint 握手、GET 重连与 POST
│   ├── registry.ts          # ToolRegistry：工具目录 + 冲突检测
│   ├── router.ts            # ToolRouter：裸名解析 / 歧义 / 降级链
│   └── health.ts            # HealthMonitor：心跳 / 重启 / 熔断半开
├── policy/
│   ├── tool-policy.ts       # allow/deny + 工具级开关 + requiresApproval
│   ├── redaction.ts         # 审计与日志脱敏
│   └── quota.ts             # QPS / 每日配额
└── bridge.ts                # MCPBridge：对上层统一 API

src/renderer/pages/mcp/       # 管理页 UI
├── ServerList.tsx
├── ServerForm.tsx           # transport 动态表单
├── ToolBrowser.tsx
└── ServerLogs.tsx

cli/
└── mcp.ts                   # jira-agent mcp add/list/edit/remove/enable/disable/test/import/export
```

---

## 12. 节点细节描述

### N1 配置加载与校验

| 项       | 内容                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 输入     | 用户级 mcp-servers.json + 项目级 mcp.json                                                                                              |
| 处理     | 读取两文件 → 深度合并（project>user）→ JSON Schema 校验 → 语义校验（id 唯一、transport 与字段匹配、URL 格式、priority 数值）→ 版本迁移 |
| 输出     | 规范化 ServerConfig[] + 告警列表                                                                                                       |
| 异常     | 任一服务器配置非法 → 该服务器单独 FAILED 并标注错误位置，**不影响其他服务器加载**；文件级语法错误 → 整体回退上次可用配置               |
| 人机交互 | 错误在管理页列表逐项红标，可点击直达字段                                                                                               |

### N2 表单校验与测试连接

| 项       | 内容                                                                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入     | 表单草稿配置                                                                                                                                 |
| 处理     | 先做与 N1 相同的本地校验；测试连接创建**临时连接**：initialize → list_tools。草稿引用 Vault 时，id 必须存在且 transport/url/command/args/env/headers/auth 与已保存快照完全相同，实际测试使用该已保存快照的 clone；不允许借测试把 Vault 凭证重绑定到新 endpoint/命令 |
| 输出     | 测试报告：协议版本、服务器能力、工具清单预览、延迟、告警                                                                                     |
| 异常     | 连接失败分类展示：命令不存在 / 端口不通 / 401 / 协议版本不兼容，并给出修复建议                                                               |
| 人机交互 | 「测试连接」按钮；测试过程不落库、不注册工具                                                                                                 |

### N3 保存与热加载

| 项   | 内容                                                                                                           |
| ---- | -------------------------------------------------------------------------------------------------------------- |
| 输入 | 校验通过的配置变更                                                                                             |
| 处理 | store 持久化 → diff（新增/修改/删除/启停）→ 广播事件；新增=建连接、修改=重建连接、删除=优雅断开、启停=状态迁移 |
| 输出 | 各服务器按 diff 增量生效                                                                                       |
| 异常 | 持久化失败 → 变更不生效并回滚 UI 状态                                                                          |
| 备注 | 修改凭证引用类字段（env/auth）等同重建连接                                                                     |

### N4 连接建立（传输差异）

| 项   | stdio                                                         | http / sse                                                                                                                                                                                                                                     |
| ---- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 处理 | spawn(command, args, {env})，子进程 stdout 走 JSON-RPC 行协议 | `http`：POST JSON-RPC、会话/协议头、JSON 或增量 SSE；每个请求流用自己的 cursor GET resume，未知结果不 rePOST。首次 initialize 的 400/404/405 可一次协商 legacy SSE。`sse`：GET 等待同源 endpoint、向 endpoint POST、按 Last-Event-ID 重连 |
| 超时 | connectMs 内未就绪 → 重试                                     | 同左                                                                                                                                                                                                                                           |
| 异常 | 命令不存在 / 退出码非 0 / stdout 非 JSON-RPC                  | DNS/TLS/404/401/协议不支持                                                                                                                                                                                                                     |
| 清理 | kill 子进程并回收                                             | 中止活动流；session-family HTTP 有 session id 时 best-effort DELETE，会话 404 会立即撤销并通知上层重建                                                                                                                                        |

### N5 initialize 与能力协商

| 项   | 内容                                                                                        |
| ---- | ------------------------------------------------------------------------------------------- |
| 输入 | 传输层就绪                                                                                  |
| 处理 | 提供 `2025-11-25` → 接受 `2024-11-05` / `2025-03-26` / `2025-06-18` / `2025-11-25` → **等待** `notifications/initialized` send 完成 → 分页 `tools/list` → READY |
| 输出 | 会话建立，进入 READY                                                                        |
| 异常 | `2026-07-28` stateless/MRTR 或其他版本不兼容、initialized 发送失败、目录非法 → 关闭本代 transport，不进入 READY |

### N6 list_tools 注册与冲突检测

| 项   | 内容                                                                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 会话 READY                                                                                                                                          |
| 处理 | 拉取 list_tools → 应用 toolPolicy 过滤 → 命名空间拼装 → 写入 ToolRegistry；同 namespace 重名 → 冲突报告；新服务器 inspect 模式 → 工具注册但默认禁用 |
| 输出 | 工具目录增量更新，广播给 UI 与 Agent 提示词生成器                                                                                                   |
| 异常 | list_tools 超时 → 标记 DEGRADED，重试后仍失败 → FAILED                                                                                              |

### N7 工具调用路由与歧义处理

| 项   | 内容                                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | mcp.call({serverId?, tool, args})                                                                                               |
| 处理 | 全限定 → 直连；裸名 → 候选集（启用+READY+暴露该工具）；候选唯一或 priority 唯一最小 → 直连；多候选同优先级 → AmbiguousToolError |
| 输出 | ToolResult（含实际 serverId）                                                                                                   |
| 异常 | 歧义：UI 弹候选列表让用户选择，选择结果记忆为偏好（后续同工具直连）；Agent 调用时歧义同样回传给 Agent 决策                      |

### N8 降级链与熔断

| 项   | 内容                                                                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 调用失败或候选为空                                                                                                                                  |
| 处理 | 按 routing.capabilities 的 providers 顺序逐级尝试（mcp:xxx / rest:xxx）；NotFound → 下一级；服务器错误 → 记熔断计数后下一级；熔断 OPEN 的服务器跳过 |
| 输出 | 最终结果 + fallbackUsed 路径                                                                                                                        |
| 异常 | 链耗尽 → 聚合错误返回，含每级失败原因                                                                                                               |

### N9 健康检查与自愈

| 项   | 内容                                                                                                                                           |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 定时器 + 调用失败信号                                                                                                                          |
| 处理 | 心跳探测（ping / list_tools）；连续失败 → DEGRADED → 指数退避 RECONNECTING；stdio 崩溃自动重启；熔断 OPEN → 30s → HALF_OPEN 探测 → CLOSED/OPEN |
| 输出 | 状态迁移事件 + 指标                                                                                                                            |
| 异常 | 超 retry.max → FAILED，UI 红灯并提示手动重试                                                                                                   |

### N10 审计与脱敏

| 项   | 内容                                                                                           |
| ---- | ---------------------------------------------------------------------------------------------- |
| 输入 | 所有上述节点事件                                                                               |
| 处理 | 组装审计事件（§8.2）→ redaction（headers/env 敏感键、PAT/token 正则、vault 条目名）→ 落 SQLite |
| 输出 | 可回放审计流 + 管理页日志抽屉                                                                  |
| 异常 | 审计写入失败 → 降级写本地文件并告警，不阻塞业务                                                |

---

## 13. 实施里程碑

| 阶段             | 范围                                                                                                                          | 验收标准                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| M1（已实现基线） | ConfigStore + 单服务器 stdio + 连接状态机 + 管理页列表/表单/测试连接                                                          | 手动添加 jira-mcp-server 并成功 list_tools |
| M2（已实现，本地验证） | session-family HTTP/SSE 增量流、每流 resume、404 会话撤销、legacy initialize 协商、多服务器和 ToolRegistry 已落地；2026-07-28 stateless/MRTR 明确不在范围 | 真实异构远端矩阵仍待验收 |
| M3（部分实现）   | ToolRouter 路由/歧义 + 能力降级链 + 熔断与自动重启已具备代码与单测；真实断网演练仍需验收                                      | 断网演练：自动降级 REST、恢复后自动回切    |
| M4（已实现，本地验证） | inspect/白名单、安全 Schema 子集关闭（拒绝 `$ref`/正则关键字）、credential-like 明文配置关闭、Vault env/header/auth 注入、原生 Gate 审批、HTTP 安全边界与进程/SQLite 配额已落地 | 安全评审与真实凭证环境仍待验收 |
| M5（部分实现）   | CLI/项目级覆盖、生产 health/watch 和有界工具试用日志已有；完整工具浏览、聚合指标和日志抽屉仍 planned | 团队配置可版本化共享，日常全 UI 化操作 |

---

_文档结束。已决策：默认 toolPolicy 为 inspect、bareToolResolution 为 priority（ADR-013）；协议实现限定 session-family，不包含 2026-07-28 stateless/MRTR。待验收/实现项：真实远端协议矩阵、legacy SSE 后续下线策略、完整管理 UI、聚合指标和日志抽屉。_
