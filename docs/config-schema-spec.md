# 配置 JSON Schema 契约与字段索引（P0-3）

> 描述 5 个逻辑 Schema 面（draft 2020-12）：① config.json ② config 内嵌的 llm ③ config 内嵌的 repository ④ mcp-servers.json ⑤ skillManifest。实际载体为 **2 个 JSON Schema 文件 + 1 个 Skill 内联校验器**。固定结构拒绝未知字段；显式 map 结构允许受值 Schema 约束的动态键。
>
> 文档类型：实现契约（v1）
> 实现状态：`config.json`、`mcp-servers.json` 与 Skill Manifest Schema 已落地；`budgets`、`dataLifecycle` 尚未进入 v1。
> 验证依据：`packages/core-config/schema/config.schema.json`、`packages/mcp-client/schema/mcp-servers.schema.json`、`packages/skill-engine/src/validate.ts`（以源码为事实源）。
> 关联：主设计 §2/§10.4/§11.1/§12.4、MCP 分册 §3、Agent 分册 §4、UI 分册 §10

---

## 1. 总则

| 约定       | 规则                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 方言       | JSON Schema draft 2020-12（ajv 实现）                                                                                                                       |
| 严格度     | 固定字段对象使用 `additionalProperties: false`；显式 map（如 `projectRepoMapping`、`logging.levels`）使用 `additionalProperties: <value schema>` 允许动态键 |
| vault 引用 | 凭证类字段 pattern: ^vault://[A-Za-z0-9][A-Za-z0-9._-]*$                                                                                                    |
| 敏感键告警 | env/headers/auth/apiKey 出现**明文**值（非 vault:// 前缀）→ Schema 校验后语义告警，UI 红标                                                                  |
| 版本       | 每文件 version: const 1；变更走 §7 迁移表                                                                                                                   |
| fail-safe  | 任一文件校验失败 → 拒绝生效并保留上次可用配置（主设计约定）                                                                                                 |
| 合并       | 用户级 ~/.mx-jira-agent/ + 项目级 <workspace>/.mx-jira-agent/，project > user 深度合并                                                                      |

---

## 2. Schema 1：config.json（主配置）

完整、可执行的 Schema 位于 `packages/core-config/schema/config.schema.json`。该文件内联定义
`$defs.llm` 与 `$defs.repository`；本文不再复制一份容易漂移的 Schema，也不再使用无效的
`$defs` 自引用写法。以下只列根级字段，字段细节以源码文件为准：

| 根级字段                                    | v1 状态                                |
| ------------------------------------------- | -------------------------------------- |
| `version`、`jira`                           | 已实现；均为必需字段                   |
| `llm`、`repositories`、`projectRepoMapping` | 已实现                                 |
| `logging`、`routing`、`gate`、`taskQueue`、`workspace`、`skills` | 已实现                         |
| `budgets`、`dataLifecycle`                  | **planned / 未实现**；不得写入当前配置 |

当前根对象设置 `additionalProperties: false`。因此向 `config.json` 写入 `budgets`、
`dataLifecycle` 或其他未声明根字段会校验失败，而不是被忽略或自动生效。

### 2.1 Application Skill Root 与可选 MCP Catalog

- `skills.roots[]` 是 Application Skill 的唯一可执行来源；Root 必须显式配置、启用，并在激活时复制为不可变 Snapshot。
- `skills.catalogProviders.mcpSkillLoader.serverId` 是**可选**的只读 MCP Catalog 配置。未配置时应用只使用本地 Root；该 serverId 没有隐式默认值。
- MCP Catalog 仅允许 `list_skills` 与 `read_skill`，并使用逻辑来源标识；不会读取 `source_root`、本地 `.py` 文件，也不会授予脚本执行权限。其失败不得改变本地 Root 的状态。
- Node Skill `skillManifest` 与 Application Skill 是不同契约：前者只承载固定流水线模板、变量和规则；`runtime`、`scripts`、`entry`、`tools`、`capabilities` 等旧实验字段会给出迁移错误，必须迁移到 Application Skill Root 中声明的 Tool。
- Runtime v1 的跨平台验证不增加新的产品配置字段：真实 Container Provider 仅在验收环境显式提供不可变 image digest 时运行。支持范围、真实/Mock 证据和发布门禁见 [`application-skill-runtime-validation.md`](./application-skill-runtime-validation.md)。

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
    "providers": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "id": { "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
          "kind": { "enum": ["api", "sdk", "cli"] },
          "protocol": { "enum": ["openai-compatible", "anthropic"] },
          "sdk": { "enum": ["@anthropic-ai/sdk", "@openai/codex", "openai"] },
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
            "if": { "properties": { "kind": { "const": "sdk" } }, "required": ["kind"] },
            "then": { "required": ["sdk", "apiKey"] }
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

- 语义校验（Schema 之外）：llm.default ∈ providers[].id；providers[].id 唯一；api 形态 protocol=anthropic 且无 baseUrl 时仅当 allowExternalApi=true 允许（合规开关，主设计 §10.4）。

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

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://mx.example.com/schemas/mcp-servers.schema.json",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "version": { "const": 1 },
    "defaults": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "timeout": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "connectMs": { "type": "integer", "minimum": 500, "default": 10000 },
            "requestMs": { "type": "integer", "minimum": 500, "default": 60000 }
          }
        },
        "retry": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "max": { "type": "integer", "minimum": 0, "default": 3 },
            "backoffMs": { "type": "integer", "minimum": 100, "default": 500 }
          }
        },
        "healthCheck": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "enabled": { "type": "boolean", "default": true },
            "intervalMs": { "type": "integer", "minimum": 5000, "default": 30000 }
          }
        }
      }
    },
    "servers": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "id": { "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
          "name": { "type": "string" },
          "enabled": { "type": "boolean", "default": true },
          "transport": { "enum": ["stdio", "http", "sse"] },
          "command": { "type": "string" },
          "args": { "type": "array", "items": { "type": "string" } },
          "env": { "type": "object", "additionalProperties": { "type": "string" } },
          "envFile": { "type": "string" },
          "url": { "type": "string", "format": "uri" },
          "headers": { "type": "object", "additionalProperties": { "type": "string" } },
          "auth": { "type": "string", "pattern": "^vault://[A-Za-z0-9][A-Za-z0-9._-]*$" },
          "namespace": { "type": "string", "pattern": "^[a-z][a-z0-9._-]*$" },
          "toolPolicy": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "mode": { "enum": ["allow", "deny"] },
              "list": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["mode"]
          },
          "status": { "enum": ["active", "inspect"], "default": "inspect" },
          "timeout": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "connectMs": { "type": "integer", "minimum": 500 },
              "requestMs": { "type": "integer", "minimum": 500 }
            }
          },
          "retry": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "max": { "type": "integer", "minimum": 0 },
              "backoffMs": { "type": "integer", "minimum": 100 }
            }
          },
          "healthCheck": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "enabled": { "type": "boolean" },
              "intervalMs": { "type": "integer", "minimum": 5000 }
            }
          },
          "priority": { "type": "integer", "minimum": 0, "default": 100 },
          "fallbackFor": { "type": "array", "items": { "type": "string" } },
          "tags": { "type": "array", "items": { "type": "string" } }
        },
        "required": ["id", "enabled", "transport"],
        "allOf": [
          {
            "if": {
              "properties": { "transport": { "const": "stdio" } },
              "required": ["transport"]
            },
            "then": { "required": ["command"] }
          },
          {
            "if": { "properties": { "transport": { "const": "http" } }, "required": ["transport"] },
            "then": { "required": ["url"] }
          },
          {
            "if": { "properties": { "transport": { "const": "sse" } }, "required": ["transport"] },
            "then": { "required": ["url"] }
          }
        ]
      }
    }
  },
  "required": ["version", "servers"]
}
```

- 语义校验：servers[].id 唯一；http/sse 的 url 默认仅 https（http://localhost 例外需显式标记 allowInsecureHttp，v2 扩展）；status 默认 inspect（新服务器工具全禁用）。
- 持久化文件始终使用上述规范化的 `version: 1` / `servers` 契约。MCP 管理页从本地选择 JSON 文件并只读预览；导入层可兼容常见 `{ "mcpServers": { ... } }`、服务器数组和单服务器对象，并在写入前转换到本 Schema；兼容输入不是新的持久化 Schema。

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
    "bindTo": { "enum": ["n3.log-analysis", "n8.code-fix", "n12.commit", "n16.transition"] },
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
    "requiresApproval": { "type": "boolean", "default": true }
  },
  "required": ["skillManifest", "id", "name", "version", "bindTo"]
}
```

- 语义校验：id 唯一（三级覆盖同 id 深度合并）；bindTo=n16.transition 时必须提供 defaults.targetStatus 与 commentTemplate；variables 值必须存在于变量目录（**docs/skill-variable-catalog.md**）；model.provider ∈ llm.providers[].id。
- `budgets` 与 `dataLifecycle` 仍是 planned 逻辑面，不属于当前 v1 Schema；在 Schema、类型、迁移和运行时读取逻辑一并落地前不得写入。`workspace.downloads.root` 与 `workspace.reports.root` 已属于当前 v1 Schema。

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
- [ ] 凭证明文值触发语义告警（vault 引用通过）
- [ ] 语义校验清单（id 唯一/引用完整/条件必填）全部落地
- [ ] 非法配置 fail-safe 回退旧配置

---

_契约 v1。当前载体为 5 个逻辑面、2 个 JSON Schema 文件与 1 个 Skill 内联校验器；严格度规则见 §1。_
