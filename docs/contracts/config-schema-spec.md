# 配置 JSON Schema 契约与字段索引（P0-3）

> 描述 5 个逻辑 Schema 面（draft 2020-12）：① config.json ② config 内嵌的 llm ③ config 内嵌的 repository ④ mcp-servers.json ⑤ skillManifest。实际载体为 **2 个 JSON Schema 文件 + 1 个 Skill 内联校验器**。固定结构拒绝未知字段；显式 map 结构允许受值 Schema 约束的动态键。
>
> 文档类型：实现契约（v1）
> 实现状态：`config.json`、`mcp-servers.json` 与 Skill Manifest Schema 已落地；`budgets`、`dataLifecycle` 已进入 v1 Schema、类型、迁移和 app-main 运行时。
> 验证依据：`packages/core-config/schema/config.schema.json`、`packages/mcp-client/schema/mcp-servers.schema.json`、`packages/skill-engine/src/validate.ts`（以源码为事实源）。
> 关联：主设计 §2/§10.4/§11.1/§12.4、MCP 分册 §3、Agent 分册 §4、UI 分册 §10

---

## 1. 总则

| 约定       | 规则                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 方言       | JSON Schema draft 2020-12（ajv 实现）                                                                                                                       |
| 严格度     | 固定字段对象使用 `additionalProperties: false`；显式 map（如 `projectRepoMapping`、`logging.levels`）使用 `additionalProperties: <value schema>` 允许动态键 |
| vault 引用 | 凭证类字段 pattern: ^vault://[A-Za-z0-9][A-Za-z0-9._-]*$                                                                                                    |
| MCP 凭证   | `auth` 必须是精确 `vault://`；credential-like `env` / `headers` 也必须用 Vault，普通非敏感字面量允许。严格 load/watch 对旧明文配置 fail-closed；仅原始 user 文件的内置 header 可走受控启动迁移，`envFile` 禁止 |
| 版本       | 每文件 version: const 1；变更走 §7 迁移表                                                                                                                   |
| fail-safe  | 任一文件校验失败 → 拒绝生效并保留上次可用配置（主设计约定）                                                                                                 |
| 合并       | 用户级 ~/.mx-jira-agent/ + 项目级 <workspace>/.mx-jira-agent/，project > user 深度合并                                                                      |

---

## 2. Schema 1：config.json（主配置）

Jira 部署类型：`jira.deployment` 可选 `auto`（生产默认）、`cloud`、`server`。`auto` 使用同实例 `/rest/api/2/serverInfo` 明确识别部署类型，不根据域名或错误状态猜测。Server 当前开放有界 v2 读取，写入需另行验收；认证方式仍由 `jira.auth` 显式指定，凭据不写入该字段。

完整、可执行的 Schema 位于 `packages/core-config/schema/config.schema.json`。该文件内联定义
`$defs.llm` 与 `$defs.repository`；本文不再复制一份容易漂移的 Schema，也不再使用无效的
`$defs` 自引用写法。以下只列根级字段，字段细节以源码文件为准：

| 根级字段                                    | v1 状态                                |
| ------------------------------------------- | -------------------------------------- |
| `version`                                   | 已实现；必需字段                          |
| `jira`                                      | 已实现；可选的 REST Jira 配置           |
| `llm`、`repositories`、`projectRepoMapping` | 已实现                                 |
| `logging`、`routing`、`gate`、`taskQueue`、`workspace`、`security` | 已实现                         |
| `skills`                                    | 已实现；Application Skill Root 与发现限制 |
| `budgets`、`dataLifecycle`                  | 已实现；受 Schema 与运行时安全默认值约束 |

当前根对象设置 `additionalProperties: false`。因此未知根字段会校验失败，而不是被忽略或自动生效；`budgets` 和 `dataLifecycle` 是已声明字段，但危险形状与不合法阈值仍会拒绝。`security.mcp.allowStdio` 默认关闭；仅显式设为 `true` 才允许 MCP stdio 启动本地子进程。

`jira` 保留为可选的 REST 接入；仅使用 Jira MCP 或仅配置 Application Skill
时，`config.json` 可只包含 `version` 及相关可选域。现有包含 `jira` 的 version 1
配置无需迁移。`skills.roots` 仅持久化用户显式配置的 Application Skill Root，
不复用 Node Skill Manifest，也不表示对 Codex、Claude 或插件目录的隐式扫描。

统一执行扩展允许 Root 的 `runtime.node` 和 `runtime.shell` 配置显式解释器；
两者均需绝对路径、内容绑定授权及显式环境准备。Tool 的可选 `runtime`、
`args`、`inputMode`、`outputMode` 在 `skill.json` 中声明，不改变旧 Python 默认。
完整包、Profile 选择和各入口的生产执行契约见
[统一 Application Skills](../architecture/unified-application-skills.md)。

---

## 3. Schema 2：llm.providers（config.json 的 `$defs.llm`）

当前实现内嵌于 `config.schema.json`；下方独立 `$id` 形式用于阅读与未来外部复用，仓库目前没有单独的 `llm.schema.json` 文件。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://mx.example.com/schemas/llm.schema.json",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "default": { "type": "string" },
    "allowExternalApi": { "type": "boolean", "default": false },
    "fallback": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "enabled": { "type": "boolean" },
        "providerIds": { "type": "array", "items": { "type": "string" } },
        "requireExplicitApproval": { "const": true }
      },
      "required": ["enabled", "providerIds", "requireExplicitApproval"]
    },
    "providers": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "id": { "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
          "kind": { "enum": ["api", "cli"] },
          "protocol": { "enum": ["openai-compatible", "anthropic"] },
          "sdkVersion": { "type": "string" },
          "cliVersion": { "type": "string" },
          "baseUrl": { "type": "string", "format": "uri" },
          "apiKey": { "type": "string", "pattern": "^vault://[A-Za-z0-9][A-Za-z0-9._-]*$" },
          "provider": { "type": "string" },
          "command": { "type": "string" },
          "args": { "type": "array", "items": { "type": "string" } },
          "env": {
            "type": "object",
            "additionalProperties": { "type": "string" }
          },
          "model": { "type": "string" },
          "timeoutMs": { "type": "integer", "minimum": 1000, "default": 60000 },
          "maxTokens": { "type": "integer", "minimum": 256, "default": 8000 },
          "temperature": { "type": "number", "minimum": 0, "maximum": 2 }
        },
        "required": ["id", "kind"],
        "allOf": [
          {
            "if": { "properties": { "kind": { "const": "api" } }, "required": ["kind"] },
            "then": {
              "required": ["apiKey"],
              "anyOf": [
                { "required": ["baseUrl"] },
                { "properties": { "protocol": { "const": "anthropic" } }, "required": ["protocol"] }
              ]
            }
          },
          {
            "if": { "properties": { "kind": { "const": "cli" } }, "required": ["kind"] },
            "then": { "required": ["command"] }
          }
        ]
      }
    }
  },
  "required": ["default", "providers"]
}
```

- 语义校验（Schema 之外）：llm.default ∈ providers[].id；providers[].id 唯一；fallback 仅在 enabled=true 且显式列出 providerIds 时生效，并要求这些 id 存在；api 形态 protocol=anthropic 且无 baseUrl 时仅当 allowExternalApi=true 允许（合规开关，主设计 §10.4）。
- `kind` 只表示 Model Transport（`api` 或 `cli`）；Codex SDK、Claude Agent SDK 和 in-process Agent 属于独立 Agent Runtime，不得写入 `llm.providers` 的万能 `sdk` 字段。

---

## 4. Schema 3：repositories（config.json 的 `$defs.repository`）

当前实现内嵌于 `config.schema.json`；下方独立 `$id` 形式用于阅读与未来外部复用，仓库目前没有单独的 `repository.schema.json` 文件。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://mx.example.com/schemas/repository.schema.json",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "id": { "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
    "name": { "type": "string" },
    "kind": { "enum": ["local", "remote"] },
    "enabled": { "type": "boolean", "default": true },
    "path": { "type": "string" },
    "url": { "type": "string", "format": "uri" },
    "branch": { "type": "string", "default": "develop" },
    "auth": { "type": "string", "pattern": "^vault://[A-Za-z0-9][A-Za-z0-9._-]*$" },
    "clone": { "enum": ["none", "shallow"], "default": "none" },
    "sync": { "enum": ["on-task", "manual", "schedule"], "default": "on-task" },
    "scheduleIntervalMin": { "type": "integer", "minimum": 5, "default": 30 },
    "projects": { "type": "array", "items": { "type": "string" } }
  },
  "required": ["id", "kind"],
  "allOf": [
    {
      "if": { "properties": { "kind": { "const": "local" } }, "required": ["kind"] },
      "then": { "required": ["path"] }
    },
    {
      "if": { "properties": { "kind": { "const": "remote" } }, "required": ["kind"] },
      "then": { "required": ["url"] }
    }
  ]
}
```

- 语义校验：repositories[].id 唯一；projectRepoMapping 的值 ⊆ repositories[].id；clone: shallow 时 sync 不得为 none（none 无副本可同步）。

---

## 5. Schema 4：mcp-servers.json

完整 Schema 位于 `packages/mcp-client/schema/mcp-servers.schema.json`。以下示例通过当前
`validateMcpConfig` 校验，并覆盖 P1-05 新增的 routing、审批和配额字段：

```json
{
  "version": 1,
  "defaults": {
    "timeout": { "connectMs": 10000, "requestMs": 60000 },
    "retry": { "max": 3, "backoffMs": 500 },
    "healthCheck": { "enabled": true, "intervalMs": 30000 }
  },
  "routing": {
    "capabilities": {
      "jira.getIssue": {
        "providers": ["mcp:jira-prod", "rest:jira-rest"]
      }
    }
  },
  "servers": [
    {
      "id": "jira-prod",
      "enabled": true,
      "transport": "http",
      "url": "https://mcp.example.com/jira",
      "headers": { "X-Team": "workflow", "X-Token": "vault://jira-mcp-token" },
      "auth": "vault://jira-mcp-bearer",
      "namespace": "jira",
      "status": "active",
      "toolPolicy": {
        "mode": "deny",
        "list": ["delete_issue"],
        "requiresApproval": ["add_comment"]
      },
      "quota": { "qps": 10, "maxConcurrent": 4, "dailyLimit": 5000 },
      "priority": 10
    }
  ]
}
```

> `auth` 与显式 `Authorization` header 不能同时配置；示例使用不同的 `X-Token`，因此可同时展示 header vault 引用和 `auth` Bearer 注入。

### 5.1 字段与关闭策略

| 范围 | 当前契约 |
| ---- | -------- |
| 根对象 | 必需 `version: 1`、`servers`；可选 `defaults`、`removedBuiltins`、`routing.capabilities`；固定结构拒绝未知字段 |
| transport | `stdio` 必须有 `command`；`http` / `sse` 必须有 `url` |
| URL | 公网仅允许 HTTPS；HTTP 仅允许严格回环 host。URL 内嵌凭证、fragment、跨源 legacy endpoint 与重定向均被拒绝；没有 `allowInsecureHttp` 绕过字段 |
| 凭证 | `auth` 始终必须是精确 `vault://` 引用；`headers` / `env` 中名称命中 authorization、cookie、token、password、secret、credential、PAT/JWT/bearer、各类 key 等 credential-like 规则的字段也必须是精确 Vault 引用。普通 `PATH`、`HOME`、`JIRA_URL`、`X-Team` 等非敏感字面量允许。引用在建连前解析，`auth` 注入 Bearer header；resolver/条目缺失、空值、畸形引用均 fail-closed |
| `envFile` | **不受支持**。即使旧类型或旧 Schema artifact 产生该字段，当前语义校验和运行时都会拒绝；使用逐项 `env` + vault 引用 |
| 工具策略 | `toolPolicy.mode` 为 `allow` / `deny`；`list` 与 `requiresApproval` 均去重、最多 256 项。工具只接受受预算约束的安全 Schema 子集：任意层级出现 `$ref`、`pattern` 或 `patternProperties` 都拒绝，避免递归/外部引用和正则 CPU 风险；非法 Schema 不注册为可调用工具 |
| 配额 | `qps` `(0, 1000]`、`maxConcurrent` `[1, 100]`、`dailyLimit` `[1, 1000000]`；前两者进程内执行，每日额度由主进程 SQLite 原子计数，持久化 store 不可用时拒绝 |
| routing | capability provider 必须匹配 `mcp:<id>` 或 `rest:<id>`；主进程可动态注册 `rest:jira-rest` 只读目录，显式配置可覆盖默认 provider 顺序 |
| fail-safe | 重复 server id、非法结构、credential-like 明文、明文/畸形 `auth`、quota 越界、外部明文 HTTP 等阻断整个新快照；save 不写盘也不发 change，load/watch 保留上次可用配置，没有历史快照时回退为空配置。旧明文凭证文件因此不会通过普通 load/watch；受控启动迁移是独立 host-only 路径 |

- 持久化文件始终使用规范化的 `version: 1` / `servers` 契约。MCP 管理页导入可兼容常见 `{ "mcpServers": { ... } }`、服务器数组和单服务器对象，但写入前必须转换并通过本 Schema；兼容输入不是新的持久化 Schema。
- 同 id 的有效配置内容发生变化时，manager 会先同步撤销旧连接与工具注册，再在旧连接关闭后建立替代连接；旧注册无法穿过审批或配额等待继续派发。
- 严格加载与遗留迁移分离：`ConfigStore.migrateLegacySecrets` 只读取原始 user 文件，不读取 fail-safe fallback；先将凭证位置替换为占位值以验证旧结构中的所有非凭证字段，再只接受 credential literal → 有效 `vault://` 的替换。转换后的完整配置必须通过当前校验；写临时文件后重新逐字节确认原文件未变，才原子 rename。配置 project overlay 时拒绝该迁移。主进程启动仅用它迁移内置 preset 声明的 header；自定义 header/env/auth 需要独立显式迁移。
- `mcp.test` 草稿只要引用 Vault，就必须匹配已保存的同 id binding：`transport`、`url`、`command`、`args`、`env`、`headers`、`auth` 全部相同；测试使用 stored snapshot 的 clone，不允许 endpoint/命令重绑定。

---

## 6. Schema 5：skillManifest（skills/<id>/manifest.json）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://mx.example.com/schemas/skill-manifest.schema.json",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "skillManifest": { "const": 1 },
    "id": { "type": "string", "pattern": "^[a-z][a-z0-9._-]*$" },
    "name": { "type": "string" },
    "version": { "type": "string", "pattern": "^\\d+\\.\\d+\\.\\d+$" },
    "bindTo": { "enum": ["n2.log-download", "n3.log-analysis", "n8.code-fix", "n12.commit", "n16.transition"] },
    "prompt": { "type": "string" },
    "variables": {
      "type": "object",
      "additionalProperties": { "type": "string", "pattern": "^\\$[A-Za-z][A-Za-z0-9.]*$" }
    },
    "rules": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "field": { "type": "string" },
          "pattern": { "type": "string" },
          "required": { "type": "boolean", "default": false },
          "in": { "type": "array", "items": { "type": "string" } },
          "maxLen": { "type": "integer", "minimum": 1 },
          "error": { "type": "string" }
        },
        "required": ["field"]
      }
    },
    "defaults": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "targetStatus": { "type": "string" },
        "resolution": { "type": "string" },
        "fixVersionSource": { "enum": ["ticket", "fixed", "none"], "default": "ticket" }
      }
    },
    "commentTemplate": { "type": "string" },
    "model": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "temperature": { "type": "number", "minimum": 0, "maximum": 2 },
        "maxTokens": { "type": "integer", "minimum": 256 },
        "provider": { "type": "string" }
      }
    },
    "scripts": {
      "type": "array",
      "maxItems": 32,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "path": { "type": "string", "pattern": "^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$)).+\\.py$" },
          "language": { "const": "python" },
          "content": { "type": "string", "maxLength": 262144 },
          "sha256": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
          "size": { "type": "integer", "minimum": 0, "maximum": 262144 }
        },
        "required": ["path", "language", "content", "sha256", "size"]
      }
    },
    "requiresApproval": { "type": "boolean", "default": true }
  },
  "required": ["skillManifest", "id", "name", "version", "bindTo"]
}
```

- 语义校验：id 唯一（三级覆盖同 id 深度合并）；bindTo=n16.transition 时必须提供 defaults.targetStatus 与 commentTemplate；variables 值必须存在于变量目录（**docs/contracts/skill-variable-catalog.md**）；model.provider ∈ llm.providers[].id。文件夹导入可把 Skill 根目录或子目录内的 `.py` 规范化为 `scripts`；最多 32 个、单文件 256 KiB、总计 1 MiB，拒绝符号链接和越界路径。脚本只作为 Agent 上下文资产，不自动执行。
- 当前 `skillManifest.scripts` 是文件夹导入实验字段，只表示内联只读源码，不构成 Script Tool 授权。目标 Application Skill Runtime 将使用标准 Skill Package + `skill.json` + Snapshot，并在迁移后从 Node Skill Manifest 删除该实验字段；见 [`application-skill-runtime-design.md`](../architecture/application-skill-runtime-design.md)。
- `budgets` 与 `dataLifecycle` 已属于当前 v1 Schema，并由类型、兼容迁移和 app-main 安全默认值共同约束；`dataLifecycle.rules` 可按 12 类生命周期对象覆盖 mode、retentionDays、maxBytes、keepLatest、recovery 等规则；不合法阈值或危险形状会拒绝生效。`workspace.downloads.root`、`workspace.reports.root`、`workspace.reports.format`（`md` 或 `html`，未设置时默认 HTML）与 `workspace.validation.commands` 也属于当前 v1 Schema；验证命令使用固定 argv，不经 shell 拼接。

---

## 7. 版本与迁移

| version | 变更                   | 迁移动作                                           |
| ------- | ---------------------- | -------------------------------------------------- |
| 1       | 初始契约               | —                                                  |
| 未来    | 新增可选字段（不破坏） | 升级 Schema/类型；是否迁移取决于是否需要写入默认值 |
| 未来    | 删除/改语义            | 提供 migrate 函数 + 用户确认                       |

- 迁移由各 loader 在读取时执行（主设计 fail-safe：迁移失败回退旧配置）。

---

## 8. 验收标准

- [ ] 2 个 JSON Schema 文件与 1 个 Skill 内联校验器可编译，并通过基准样例与反例
- [ ] 固定结构拒绝未知字段；显式 map 接受合法动态键并校验其值
- [x] `auth` 与 credential-like env/header 明文值阻断配置生效；精确 vault 引用通过，普通非敏感字面量允许
- [ ] 语义校验清单（id 唯一/引用完整/条件必填）全部落地
- [ ] 非法配置 fail-safe 回退旧配置

---

_契约 v1。当前载体为 5 个逻辑面、2 个 JSON Schema 文件与 1 个 Skill 内联校验器；严格度规则见 §1。_

### P1-02 CLI 外发与输出适配补充（2026-09-11）

`llm` 增加以下可选字段，Schema 与运行时语义校验均生效：

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `allowedCliCommands` | `string[]` | 显式信任的绝对可执行路径；不会从 providers 自动生成 |
| `allowedExternalOrigins` | `string[]` | 可选、规范化 HTTP(S) 公网 origin；配置后精确匹配，不支持通配符 |
| `pricingUsdPerMillionTokens` | model → `{prompt, completion}` | 有限、非负的每百万 token USD 单价；不配置则不生成本地成本估算 |

每个 CLI provider 可选 `cliInputFormat: text | messages-json`、`cliOutputFormat: auto | text | json | claude-json | codex-jsonl`、`cliPromptArgument: boolean`。默认 stdin + text 角色消息；promptArgument 只追加一个 argv 参数，不经过 shell。

Tool Loop 的 stdin 保持 `mx.tool-loop.v1` 请求对象；仅 `claude-json` 模式额外提供明确的响应格式说明，通用脚本的输入字段保持不变。CLI 仅生成待宿主校验、执行的工具意图，不自行执行下载或命令。`claude-json` 从原生 `type: result` 外层的 `structured_output` 或严格 JSON `result` 字符串读取协议对象，不将原生外层元数据误当作工具响应；原生失败状态仍拒绝，token 用量采用外层真实计量而非模型生成值。此模式限制 Claude 内置工具及额外 MCP 配置；通用脚本保留原有严格协议，不接受自然语言成功声明、损坏 JSON 或伪造下载回执。

迁移旧 CLI 配置时需**另行显式**加入 `allowedCliCommands` 并启用 `allowExternalApi`，否则拒绝执行。命令 allow-list 不代表限制了其网络能力；CLI 无法证明满足 `allowedExternalOrigins`，因此设置 origin 限制时禁止 CLI。API 的公网外发仍需 `allowExternalApi: true`；缺少 origins 列表表示允许显式配置的公网端点，而非自动尝试任意 Provider。
