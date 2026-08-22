# 配置 JSON Schema 全集（P0-3 契约）

> 5 份配置的完整 JSON Schema（draft 2020-12）：① config.json（含 llm.providers 与 repositories 两个 $defs，同时作为独立 schema id 引用）② mcp-servers.json ③ skillManifest。已确认决策：**保持现状落盘组织**；**additionalProperties 一律 false（严格拒绝）**。
>
> 状态：契约 v1　关联：主设计 §2/§10.4/§11.1/§12.4、MCP 分册 §3、Agent 分册 §4、UI 分册 §10

---

## 1. 总则

| 约定 | 规则 |
|---|---|
| 方言 | JSON Schema draft 2020-12（ajv 实现） |
| 严格度 | 所有对象 additionalProperties: false（已确认）；扩展字段必须升 version |
| vault 引用 | 凭证类字段 pattern: ^vault://[A-Za-z0-9][A-Za-z0-9._-]*$ |
| 敏感键告警 | env/headers/auth/apiKey 出现**明文**值（非 vault:// 前缀）→ Schema 校验后语义告警，UI 红标 |
| 版本 | 每文件 version: const 1；变更走 §7 迁移表 |
| fail-safe | 任一文件校验失败 → 拒绝生效并保留上次可用配置（主设计约定） |
| 合并 | 用户级 ~/.mx-jira-agent/ + 项目级 <workspace>/.mx-jira-agent/，project > user 深度合并 |

---

## 2. Schema 1：config.json（主配置）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://mx.example.com/schemas/config.schema.json",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "version": { "const": 1 },
    "jira": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "instanceUrl": { "type": "string", "format": "uri" },
        "defaultProject": { "type": "string" }
      },
      "required": ["instanceUrl"]
    },
    "llm": { "$ref": "#/$defs/llm" },
    "repositories": { "type": "array", "items": { "$ref": "#/$defs/repository" } },
    "projectRepoMapping": {
      "type": "object",
      "additionalProperties": { "type": "array", "items": { "type": "string" } }
    },
    "logging": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "levels": {
          "type": "object",
          "additionalProperties": { "enum": ["trace", "debug", "info", "warn", "error", "fatal"] }
        },
        "retentionDays": { "type": "integer", "minimum": 1, "default": 7 },
        "maxDirMb": { "type": "integer", "minimum": 100, "default": 500 }
      }
    },
    "routing": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "bareToolResolution": { "enum": ["priority", "strict"], "default": "priority" },
        "capabilities": {
          "type": "object",
          "additionalProperties": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "providers": {
                "type": "array",
                "items": { "type": "string", "pattern": "^(mcp|rest):[A-Za-z0-9._-]+$" }
              }
            },
            "required": ["providers"]
          }
        }
      }
    },
    "gate": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "approvalTtlSeconds": { "type": "integer", "minimum": 60, "default": 3600 }
      }
    },
    "workspace": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "root": { "type": "string", "default": "~/.mx-jira-agent" },
        "downloads": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "root": { "type": "string", "default": "~/Downloads" }
          }
        }
      }
    }
  },
  "required": ["version", "jira"],
  "$defs": { "$ref": "#/$defs" }
}
```

---

## 3. Schema 2：llm.providers（config.json 的 $defs.llm，独立 $id 可引用）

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
          { "if": { "properties": { "kind": { "const": "api" } }, "required": ["kind"] },
            "then": { "required": ["apiKey"], "anyOf": [
              { "required": ["baseUrl"] },
              { "properties": { "protocol": { "const": "anthropic" } }, "required": ["protocol"] }
            ] } },
          { "if": { "properties": { "kind": { "const": "sdk" } }, "required": ["kind"] },
            "then": { "required": ["sdk", "apiKey"] } },
          { "if": { "properties": { "kind": { "const": "cli" } }, "required": ["kind"] },
            "then": { "required": ["command"] } }
        ]
      }
    }
  },
  "required": ["default", "providers"]
}
```

- 语义校验（Schema 之外）：llm.default ∈ providers[].id；providers[].id 唯一；api 形态 protocol=anthropic 且无 baseUrl 时仅当 allowExternalApi=true 允许（合规开关，主设计 §10.4）。

---

## 4. Schema 3：repositories（config.json 的 $defs.repository，独立 $id 可引用）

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
    { "if": { "properties": { "kind": { "const": "local" } }, "required": ["kind"] },
      "then": { "required": ["path"] } },
    { "if": { "properties": { "kind": { "const": "remote" } }, "required": ["kind"] },
      "then": { "required": ["url"] } }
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
          { "if": { "properties": { "transport": { "const": "stdio" } }, "required": ["transport"] },
            "then": { "required": ["command"] } },
          { "if": { "properties": { "transport": { "const": "http" } }, "required": ["transport"] },
            "then": { "required": ["url"] } },
          { "if": { "properties": { "transport": { "const": "sse" } }, "required": ["transport"] },
            "then": { "required": ["url"] } }
        ]
      }
    }
  },
  "required": ["version", "servers"]
}
```

- 语义校验：servers[].id 唯一；http/sse 的 url 默认仅 https（http://localhost 例外需显式标记 allowInsecureHttp，v2 扩展）；status 默认 inspect（新服务器工具全禁用）。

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
    "bindTo": { "enum": ["n12.commit", "n16.transition"] },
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
- v1.1 补充：config.json 增加 budgets 段（软限/硬限两级，字段与默认值见 **docs/resource-budgets.md** §8），语义校验要求「软限 < 硬限」关系成立；workspace 段新增 downloads.root（日志下载根目录，默认 ~/Downloads，可在设置界面修改）。

---

## 7. 版本与迁移

| version | 变更 | 迁移动作 |
|---|---|---|
| 1 | 初始契约 | — |
| 未来 | 新增字段（不破坏） | 无需迁移，热加载兼容 |
| 未来 | 删除/改语义 | 提供 migrate 函数 + 用户确认 |

- 迁移由各 loader 在读取时执行（主设计 fail-safe：迁移失败回退旧配置）。

---

## 8. 验收标准

- [ ] 5 份 schema 可被 ajv 编译并通过基准样例与 10+ 反例（非法字段/缺必填/错误 kind 组合）
- [ ] additionalProperties 严格拒绝：拼写错误字段报错并定位
- [ ] 凭证明文值触发语义告警（vault 引用通过）
- [ ] 语义校验清单（id 唯一/引用完整/条件必填）全部落地
- [ ] 非法配置 fail-safe 回退旧配置

---

*契约 v1。本文由 P0-3 任务产出（已确认：保持现状组织、additionalProperties 严格拒绝），结论回填 refinement-backlog。*

