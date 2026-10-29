# Application Skill Runtime 设计方案

> 设计状态：已确认　同步日期：2026-10-29　实现状态：统一宿主、目录导入与多脚本 Runtime 已落地；真实外部服务和完整发布矩阵仍待验收
>
> 本文定义 Workflow 如何从用户配置的本地路径发现、激活和调用 Application Skill。它不改变现有绑定 N2/N3/N8/N12/N16 的 Node Skill；领域术语见根目录 [`CONTEXT.md`](../../CONTEXT.md)。
>
> 后续实现已扩展统一 GUI/CLI/MCP 执行、完整目录导入及显式 Node/Shell Runtime；当前扩展契约见[统一 Application Skills](unified-application-skills.md)。下文 Python-first 子协议和分阶段计划保留设计背景，不能作为当前完成状态表；使用步骤见[项目功能流程](project-functional-flows.md)。

## 1. 目标与边界

### 1.1 目标

- 用户可在 Electron 应用中配置一个或多个 Skill Root，不依赖 Codex、Claude 或其他 Agent 的安装目录。
- 兼容开放 [Agent Skills Specification](https://github.com/agentskills/agentskills/blob/main/docs/specification.mdx)：`SKILL.md`、`scripts/`、`references/`、`assets/`。
- Agent 可按任务自动选择 Application Skill，也可使用用户固定的 Pinned Skill。
- Skill 内容按需披露；Python、Node、Shell 仅通过显式 Tool 声明和对应 Runtime 执行，不把 Markdown 中的任意命令直接交给 shell。
- 每次 Skill Activation 使用不可变 Snapshot，可审计、可取消、可恢复并能解释降级原因。
- macOS、Windows、Linux 均支持目录发现、只读激活和 trusted-local Python Runner。

### 1.2 与 Node Skill 的区别

| 概念              | 责任                                                                  | 所有者                        |
| ----------------- | --------------------------------------------------------------------- | ----------------------------- |
| Node Skill        | 固定流水线节点的 prompt、模板变量、规则和默认值                       | 现有 `packages/skill-engine`  |
| Application Skill | Agent Run 可发现和激活的指令、references、assets 与声明式 Script Tool | 新增 `packages/skill-runtime` |

两者不得共享同一个持久化 Manifest。Node Skill 继续使用 `SkillManifest`；Application Skill 使用标准 `SKILL.md` 和可选 `skill.json`。

### 1.3 范围与后续扩展

原 Python-first v1 不包含其他脚本 Runtime；后续统一执行已增加显式 Node/Shell，不能继续把两者整体描述为未实现。当前仍不包含 Marketplace、Git 自动同步、URL/归档安装、隐式扫描 Codex/Claude 目录或 Agent Run 内自动安装依赖。未授权网络、Secret 和子进程访问仍禁止；Node 第三方依赖、Windows Shell 与非 Python 容器执行明确不支持。规划清单见[实现 TODO](../planning/implementation-todo.md)，当前执行约束以[统一契约](unified-application-skills.md)为准。

## 2. 当前代码基线与缺口

| 当前能力 | 代码位置 | 结论 |
| --- | --- | --- |
| Local Catalog、Schema 与 Snapshot | `packages/skill-runtime` | `LocalSkillCatalog` 仅扫描显式 Root，提供 Standard/Legacy/Invalid 分类、候选冲突、稳定 Bundle Hash 和原子不可变 Snapshot。 |
| Root 配置与 Trust/环境 | `packages/core-config`、`packages/app-main/src/application-skill-runtime.ts` | `skills.roots`、Trust Grant、环境准备与失效检查由宿主装配；授权配置界面可以读写 Root/解释器，凭证与私有执行对象不交给模型。 |
| Provider Tool Loop | `packages/agent-runtime`、`packages/llm-client`、`packages/app-main/src/configured-agent-tool-loop.ts` | Provider-neutral Tool Call/Tool Result 和多轮限制已接入；loopback OpenAI-compatible Provider 覆盖真实 Python Tool 回传。 |
| Node Skill | `packages/skill-engine`、`SkillPage.tsx` | 保留固定节点模板语义，与 Application Skill 的目录、Snapshot 和 Trust 持久化分离。 |
| MCP Skill 兼容适配 | `packages/app-main/src/agent-skill-catalog.ts` | 可保留为可选 Provider；用户的显式本地 Root 是生产默认发现路径。 |
| 共享服务与独立运行 | `application-skill-services.ts`、`application-skill-execution.ts` | 不依赖普通 LLM 配置构造 Skill 服务；invoke/runTool 有持久回执、去重、事件、取消和重启中断语义。 |
| 完整包导入与内置分发 | `application-skill-import.ts`、`builtin-application-skills.ts` | 内置包随产物提供，外部目录受限复制并只读注册；导入不执行代码或授予 Trust。 |
| SDK Profile 与入口 | `application-skill-provider.ts`、`external-operations.ts`、`ApplicationSkillExecutionPanel.tsx` | GUI/CLI/MCP 同源操作、应用 Vault/配置目录、请求级 Profile 选择与宿主确认产物下载。 |

已有目录、信任、环境和执行管理 UI；Pinned/automatic 与 SDK Gateway 的作用域检查有定向测试。独立 Skill run 重启后只标记 interrupted，不承诺自动续跑；原工单 Tool Loop/SDK 的恢复各按其检查点契约处理。真实外部 Provider、完整三平台/Container 和签名发布验收仍未完成，不得因现有 loopback、真实本机脚本或策略测试被误报为完成。

## 3. 总体架构

```mermaid
flowchart LR
    UI["GUI / CLI / MCP"] --> HOST["共享 owner host / 注册操作"]
    HOST --> EXEC["Skill Execution / 独立 run"]
    HOST --> CFG[SkillRootStore]
    EXEC --> IMPORT["完整包导入 / 内置资源"]
    IMPORT --> CFG
    CFG --> CAT[LocalSkillCatalog]
    MCP[可选 MCP Catalog Provider] --> CATI[SkillCatalogProvider]
    CAT --> CATI
    CATI --> SEL[SkillCandidateSelector]
    SEL --> ACT[SkillActivationService]
    ACT --> SNAP[SnapshotStore]
    ACT --> TOOL[SkillToolRuntime]
    TOOL --> LOCAL["Trusted-local Python / Node / Shell"]
    TOOL --> BOX["Python Container Backend"]
    EXEC --> AGENT
    EXEC --> TOOL
    EXEC --> RUNS["持久回执 / 事件 / 产物读取"]
    AGENT[AgentService / ToolLoopEngine] --> SEL
    AGENT --> ACT
    AGENT --> TOOL
    AGENT --> LLM[LlmClient Tool Adapters]
    ACT --> AUDIT[AuditWriter]
    TOOL --> AUDIT
```

### 3.1 模块边界

| 模块            | 责任                                                                 | 不负责                     |
| --------------- | -------------------------------------------------------------------- | -------------------------- |
| `skill-runtime` | 标准解析、Catalog、Bundle Hash、不可变 Snapshot、Tool Schema/类型契约 | Electron IPC、进程启动、Trust 授予、UI |
| `agent-runtime` | Provider-neutral Agent Turn、Tool Loop、Skill progressive disclosure | 文件系统扫描、Python 环境  |
| `llm-client`    | OpenAI/Anthropic/CLI Tool Call 归一化                                | Tool 执行和权限判断        |
| `app-main`      | Host/入口装配、导入、执行回执、Trust/环境、Runner、进程树取消与审计 | 领域 Schema 的重复定义     |
| `app-ui`        | Skill Sources、发现结果、授权、环境准备、运行记录                    | 直接访问路径或执行脚本     |

## 4. Skill Root 配置

在 `config.json` 增加可选 `skills` 字段，保持 `version: 1` 向后兼容：

```json
{
  "version": 1,
  "skills": {
    "roots": [
      {
        "id": "team-skills",
        "path": "/absolute/path/to/skills",
        "scope": "workspace",
        "enabled": true,
        "priority": 100,
        "trustLevel": "read-only",
        "runtime": {
          "backend": "trusted-local",
          "python": "/usr/bin/python3"
        }
      }
    ],
    "limits": {
      "maxDiscoveryDepth": 4,
      "maxCandidates": 20,
      "maxAgentTurns": 8,
      "maxToolCallsPerTool": 3
    }
  }
}
```

规则：

1. 只扫描显式配置并启用的 Skill Root。
2. `scope=workspace` 高于 `scope=user`；同级使用 `priority`。
3. 同一优先级出现相同标准 Skill `name` 时标记冲突，不自动选一个。
4. `path` 持久化用户选择值；执行前使用 `realpath` 冻结实际路径。
5. Root 不可用时保留配置并显示 `unavailable`，不得回退到同名其他目录。
6. Codex、Claude、插件缓存和 PATH 环境变量均不构成隐式 Skill Root。

## 5. Skill Package 契约

### 5.1 标准目录

```text
log-analyzer/
├── SKILL.md
├── skill.json                 # Workflow 可选执行扩展
├── requirements.txt           # 可选；环境准备阶段使用
├── scripts/
│   ├── analyze.py             # 可声明为 Tool Entrypoint
│   └── helpers.py             # helper，不自动成为 Tool
├── references/
│   └── format.md
└── assets/
    └── schema.json
```

### 5.2 兼容等级

| 等级           | 条件                                           | 能力                                        |
| -------------- | ---------------------------------------------- | ------------------------------------------- |
| Standard Skill | `SKILL.md` name/description/目录名符合开放规范 | 可候选、激活、读资源；授权后可执行声明 Tool |
| Legacy Skill   | 可读取 `SKILL.md`，但缺少或违反标准身份约束    | 只读加载并显示警告；禁止 Script Tool        |
| Invalid        | 路径逃逸、重复身份、解析失败、超过硬限制       | 不进入候选集                                |

### 5.3 `skill.json`

```json
{
  "schemaVersion": 1,
  "runtime": {
    "kind": "python",
    "python": ">=3.11",
    "requirements": "requirements.txt"
  },
  "tools": [
    {
      "name": "analyze_log",
      "description": "Analyze a staged Android log",
      "entry": "scripts/analyze.py",
      "inputSchema": { "type": "object" },
      "outputSchema": { "type": "object" },
      "timeoutMs": 30000,
      "idempotent": true,
      "capabilities": {
        "read": ["evidence", "task-artifacts"],
        "write": ["task-artifacts"],
        "network": "none",
        "secrets": [],
        "subprocess": false
      }
    }
  ]
}
```

约束：

- `entry` 必须在 `scripts/` 内，拒绝绝对路径、`..`、符号链接和大小写逃逸。
- 未声明脚本只能作为 helper，不能被 Agent 直接调用。
- `allowed-tools` 仅代表 Skill 请求，实际权限取 Agent Allow-list、Trust Grant 和任务权限交集。
- Skill 不能放宽应用级文件、时长、输出和资源限制。

## 6. 发现、索引与 Snapshot

### 6.1 发现算法

1. 冻结 Root `realpath`。
2. Root 自身或最多向下 4 层查找 `SKILL.md`。
3. 跳过隐藏目录、`.git`、`.venv`、`venv`、`node_modules`、`__pycache__`。
4. 不跟随文件或目录符号链接。
5. 解析标准 metadata；只在 Catalog 保存 metadata、状态和轻量文件清单。
6. 按 `scope → priority → rootId → skillId` 确定稳定顺序并检测冲突。

Agent Run 前必须重新扫描相关 Root；文件监听只用于 UI 及时刷新，不能替代运行前校验。Linux 不依赖递归 `fs.watch` 的一致性。

### 6.2 Bundle Hash

Bundle Hash 覆盖规范化相对路径、文件类型、文件长度和原始字节。目录时间戳、绝对路径和文件遍历顺序不得影响 Hash。

### 6.3 原子 Snapshot

1. 将被激活 Skill 复制到 `task-workspace/<taskId>/skills/.staging/<activationId>`。
2. 复制前后比较文件清单；变化时重试一次。
3. 在 Snapshot 内重新校验边界并计算 Bundle Hash。
4. Hash 与候选版本一致后原子重命名为 `<activationId>`。
5. Agent、Resource Reader 和 Runner 只读取 Snapshot，不回读源目录。

## 7. Skill 选择与渐进式披露

### 7.1 候选选择

- 用户固定的 Pinned Skill 必须进入候选集。
- 自动候选依据 Agent descriptor、工单、证据、Skill name/description 做确定性评分。
- 最多向模型广告 Top 20 metadata；无正相关或冲突时不激活。
- Pinned Skill 无法激活时暂停任务；自动 Skill 失败时可换候选或无 Skill 降级。

### 7.2 Agent 可见工具

| Tool                  | 行为                                                             |
| --------------------- | ---------------------------------------------------------------- |
| `list_skills`         | 返回本次候选 metadata 和状态，不返回正文                         |
| `load_skill`          | 创建 Skill Activation 并返回 `SKILL.md` 指令与可用资源/Tool 清单 |
| `read_skill_resource` | 从已激活 Snapshot 按需读取允许的文本资源或返回 Artifact Handle   |
| `run_skill_script`    | 在 Trust/Schema/环境检查通过后执行声明的 Tool Entrypoint         |

## 8. Agent Tool Loop

### 8.1 归一化接口

```ts
interface AgentTurn {
  assistantText?: string;
  toolCalls: Array<{
    callId: string;
    toolName: string;
    arguments: unknown;
  }>;
  finishReason: "stop" | "tool-calls" | "length" | "error";
}

interface ToolResultMessage {
  callId: string;
  toolName: string;
  result: unknown;
  isError: boolean;
}
```

`LlmClient` 为 OpenAI、Anthropic 和 CLI Provider 提供适配器；`ToolLoopEngine` 负责执行工具、回填 Tool Result、限制轮数和持久化 Turn。Provider 不直接执行本地 Tool。

### 8.2 循环限制

- 每次 Agent Run 最多 8 个 Turn。
- 同一个 Tool 最多调用 3 次。
- 相同 Script Tool 的自动重试最多 1 次。
- 权限、Schema、Hash 和环境错误不重试。
- 达到上限返回部分结果及明确停止原因，不无限循环。

### 8.3 生产装配

`AgentService` 改为构造注入：

```ts
new AgentService({
  registry,
  router,
  analyzer: createToolLoopAnalyzer(llmClient, toolRuntime),
  skillCatalog,
  activationService,
  audit,
});
```

本地确定性 Analyzer 只作为未配置 LLM 时的离线降级，且必须在结果中标明没有发生真实 Tool Call。

## 9. Resource 与 Artifact

| 类型           | 默认处理                           | 默认限制      |
| -------------- | ---------------------------------- | ------------- |
| `SKILL.md`     | 激活时读取                         | 512 KiB       |
| `scripts/*`    | 仅 Runner 读取；源码不默认注入 LLM | 单文件 1 MiB  |
| `references/*` | 文本按需读取                       | 单文件 2 MiB  |
| `assets/*`     | 返回 metadata/Artifact Handle      | 单文件 50 MiB |
| Bundle         | Snapshot 总量                      | 200 MiB       |

二进制内容不进入文本 LLM。脚本输入通过 Staged Input 或 Artifact Handle 提供，输出只能写入本次任务 Artifact 目录。

## 10. Trust 与权限

### 10.1 Trust Level

| Level           | 行为                                     |
| --------------- | ---------------------------------------- |
| `read-only`     | 可加载说明和资源，不执行脚本；默认值     |
| `trusted-local` | 使用本机 Python 子进程；这不是强安全沙箱 |
| `sandboxed`     | 使用已配置 Docker/Podman Backend 强隔离  |

### 10.2 Trust Grant

Grant 绑定：`rootRealPath + skillId + bundleHash + capabilitiesHash + runtimeBackend`。任一内容、路径、权限、Interpreter 或 Backend 变化即失效。

网络、Vault Secret 和外部子进程权限必须按任务再次审批，不能由 Root 级 Grant 永久继承。

### 10.3 权限交集

```text
EffectiveCapabilities =
  AgentAllowList
  ∩ SkillRequestedCapabilities
  ∩ TrustGrant
  ∩ TaskGate
```

Skill 指令和 `allowed-tools` 不能提升权限。Tool Result、references 和 staged 外部数据作为不可信数据处理，不能覆盖系统契约和人工门禁。

## 11. Python Runtime

### 11.1 Prepared Environment

- 应用配置默认 Python Interpreter；Skill Root 可覆盖。
- 首次准备校验版本、可执行性和 `venv` 能力。
- 环境缓存键包含 Bundle Hash、Interpreter 实际路径/版本和 requirements Hash。
- v1 支持系统 Python、`venv` 和固定版本 `requirements.txt`。
- 环境准备只能由用户显式触发；Agent Run 中禁止联网安装。
- Prepared Environment 使用单写锁，失败不发布半成品。

### 11.2 JSON CLI 协议

stdin：

```json
{ "tool": "analyze_log", "input": {}, "context": { "artifacts": [] } }
```

stdout：

```json
{ "ok": true, "result": {}, "artifacts": [] }
```

要求：

- 使用参数数组 `spawn(python, [entry])`，禁止 shell。
- stdout 只接受一个 JSON Envelope；stderr 单独限长保存。
- input/output 都按声明 Schema 校验。
- 环境变量使用空白基线加允许列表，不继承完整 `process.env`。
- 默认 cwd 为本次 Tool Call 临时目录。
- 超时、取消、输出超限和非零退出码映射为稳定错误码。

### 11.3 取消与进程树

- macOS/Linux 使用独立 process group 并终止整个组。
- Windows 使用 Job Object 或等价 Runner 适配器。
- 同一 Agent Run 的 Tool Call 串行；不同任务沿用全局任务并发上限。
- 应用重启不接管孤儿进程；只有能证明归属的 Runner 才可清理。

## 12. 状态与持久化

| 文件/目录                            | 内容                                        | 备份策略           |
| ------------------------------------ | ------------------------------------------- | ------------------ |
| `config.json.skills.roots`           | 用户配置的 Root、优先级、默认 Trust/Runtime | 普通配置备份       |
| `skill-trust.json`                   | Trust Grant                                 | 默认不进入普通导出 |
| `skills-index.json`                  | 可重建 metadata 索引                        | 不备份             |
| `skill-runtime/<environmentHash>/`   | Prepared Environment                        | 不备份，可清理     |
| `task-workspace/<taskId>/skills/`    | Run Snapshot                                | 随任务保留策略     |
| `task-workspace/<taskId>/artifacts/` | Script 输出 Artifact                        | 随任务保留策略     |

所有写入使用临时文件加原子替换。Trust Store 失败时 fail closed，不回退为已授权。

## 13. 审计与错误模型

### 13.1 审计事件

| action                        | 关键字段                                               |
| ----------------------------- | ------------------------------------------------------ |
| `skill.root.changed`          | rootId、scope、realPathHash、actor                     |
| `skill.catalog.scanned`       | rootId、数量、冲突、耗时                               |
| `skill.activation.selected`   | taskId、agentId、skillId、bundleHash、selectionBasis   |
| `skill.trust.granted/revoked` | grantId、bundleHash、capabilitiesHash、backend         |
| `skill.environment.prepared`  | environmentHash、pythonVersion、requirementsHash       |
| `skill.tool.started/finished` | callId、tool、bundleHash、exit、duration、artifactRefs |
| `skill.tool.interrupted`      | callId、reason、idempotent                             |

审计不保存 Secret、完整脚本正文、完整 stdin/stdout 或绝对用户路径；大结果保存 Artifact 引用。

### 13.2 稳定错误码

- `E_SKILL_ROOT_UNAVAILABLE`
- `E_SKILL_INVALID`
- `E_SKILL_CONFLICT`
- `E_SKILL_CHANGED`
- `E_SKILL_TRUST_REQUIRED`
- `E_SKILL_ENV_UNREADY`
- `E_SKILL_TOOL_DENIED`
- `E_SKILL_TOOL_TIMEOUT`
- `E_SKILL_TOOL_OUTPUT_INVALID`
- `E_SKILL_TOOL_INTERRUPTED`

## 14. Electron IPC 与 UI

为避免与 Node Skill 的 `skill.*` 混淆，新增独立命名空间：

```text
skillRoot.list/save/delete/rescan
applicationSkill.list/get/validate
applicationSkill.pin/unpin
applicationSkill.prepareEnvironment
applicationSkill.grantTrust/revokeTrust
applicationSkill.testTool
applicationSkill.recentRuns
```

事件：

```text
applicationSkill.catalogChanged
applicationSkill.prepareProgress
applicationSkill.trustChanged
applicationSkill.toolCallChanged
```

现有 Skill 管理页增加五个区域：

1. **Skill Sources**：路径、scope、priority、状态、Interpreter。
2. **Discovered Skills**：标准等级、Hash、冲突、scripts/references/assets。
3. **Trust & Permissions**：Trust Level、capabilities、失效原因。
4. **Runtime**：环境准备、自检、最近执行。
5. **Agent Binding**：自动匹配、Pinned Skill、禁用。

Renderer 只接收 DTO，不获得任意文件读取和子进程权限。

## 15. 恢复与失败语义

下表描述工单 Agent 内部的 Skill 选择/工具失败策略；独立 `applicationSkill.invoke/runTool` 使用另一套持久 run 状态，宿主重启后为 interrupted，没有“继续执行该 Skill run”的自动恢复接口。

| 场景                  | 自动 Skill               | Pinned Skill             |
| --------------------- | ------------------------ | ------------------------ |
| Root 不可用           | 记录并无 Skill 降级      | 暂停并要求修复路径       |
| Skill 非法/冲突       | 从候选移除               | 暂停并展示校验错误       |
| Trust 缺失            | 不执行脚本，可继续只读   | 暂停等待授权或取消固定   |
| 环境未准备            | 换候选或只读降级         | 暂停并提供“准备环境”     |
| Tool 业务错误         | 返回 Agent，最多重试一次 | 返回 Agent，最多重试一次 |
| 权限/Schema/Hash 错误 | 不重试                   | 不重试并暂停             |
| 应用崩溃              | Tool 标记 interrupted    | Tool 标记 interrupted    |

恢复时从最后一个持久化 Agent Turn 继续。未声明 `idempotent: true` 的 Tool 必须人工确认后才能重跑。

## 16. 当前实验代码迁移

本节保留从旧 Node Skill 内联脚本迁向 Application Skill 的设计步骤。当前已提供完整包与 Runner，但旧 Node Skill 字段仍用于兼容，不宣称所有历史数据或旧导入入口已经自动迁移。

1. 保留 `SkillCatalogProvider` 作为 Provider SPI。
2. 新增 `LocalSkillCatalog`，生产默认使用本地配置 Root。
3. `AgentSkillLoaderMcpProvider` 改为可选兼容 Provider，不要求固定 MCP ID 才能使用本地 Skill。
4. 将通用扫描、标准校验、Hash 和 Snapshot 从 `app-main` 下沉到 `skill-runtime`。
5. 从 Node `SkillManifest` 移除内联 Python 正文；Node Skill 与 Application Skill 分开存储。
6. 从 LLM system prompt 移除完整 Python 源码，替换为 progressive disclosure Tool。
7. `AgentService` 注入真实 Tool Loop Analyzer，保留明确标注的离线 Analyzer。
8. 将现有 `skill.selection` 审计升级为 Activation 与 Tool Call 事件。

迁移前先用当前测试锁定 Node Skill 行为，避免删除实验字段时影响 N2/N3/N8/N12/N16。

## 17. 分阶段实施计划

以下阶段是原 Python-first 实施顺序，不是 2026-10-29 的未完成事项列表。当前能力见 §2，统一入口扩展见统一 Skill 契约；外部验收与延期项目仍由[实现 TODO](../planning/implementation-todo.md)和[验证基线](../quality/application-skill-runtime-validation.md)记录。

### Phase A：契约与行为锁定

- 为 Node Skill、Agent Router 和当前分析路径补齐回归测试。
- 新建 `skill-runtime` 包、Application Skill 类型和 JSON Schema。
- 更新 `core-config`、IPC、错误码和文档契约。

**门禁：** 新旧 Node Skill 测试无回归；所有新 Schema 有非法路径/未知字段测试。

### Phase B：只读 Catalog 与 Snapshot

- 实现多 Root、标准/Legacy 校验、冲突解析、Bundle Hash、原子 Snapshot。
- 实现 `list_skills`、`load_skill`、`read_skill_resource`。
- 接入 UI Sources/Discovered Skills。

**门禁：** 使用真实临时目录完成发现、热更新、冲突、符号链接和 TOCTOU 测试。

### Phase C：Trust 与 Python Runtime

- 实现 Trust Store、Prepared Environment、JSON Runner、取消和审计。
- 实现 `run_skill_script`，默认 read-only。
- 接入环境准备和授权 UI。

**门禁：** 三平台 trusted-local 测试；未授权、超时、输出超限、环境窃取和进程树取消测试通过。

### Phase D：真实 LLM Tool Loop

- 扩展 LLM Provider Tool Call 适配器。
- 实现 ToolLoopEngine、Turn 持久化、Pinned/automatic 失败语义。
- 在 app-main 生产装配真实 Analyzer。

**门禁：** mock Provider 多轮集成测试 + 至少一个真实 Provider Tool Call 验证。

### Phase E：恢复、沙箱与跨平台验收

- 实现崩溃恢复、幂等重跑、Container Runner。
- 完成 Electron UI E2E、三平台 CI 和安全用例。
- 更新威胁模型、资源预算、测试目录和发布说明。

**门禁：** Task → Agent Run → Activation → Tool Call → Artifact 全链路证据可追踪。

## 18. v1 验收清单

以下复选项保留原验收维度，不另行维护总完成率。某项本机实现或策略测试通过不能自动勾选真实 Provider、跨平台、容器或发布门禁；具体已运行的证据以验证基线为准。

- [ ] 用户配置的任意本地 Skill Root 可被应用发现，无需 Codex/Claude。
- [ ] 标准 Skill、Legacy Skill、Invalid Skill 状态准确且可解释。
- [ ] Pinned Skill 与自动候选行为符合失败矩阵。
- [ ] Skill Activation 使用不可变 Snapshot 和稳定 Bundle Hash。
- [ ] references/assets 渐进读取，不把全部 Bundle 注入 Prompt。
- [ ] 声明式 Python Tool 完成真实 JSON Tool Call 闭环。
- [ ] Trust Grant、权限交集和哈希失效 fail closed。
- [ ] macOS、Windows、Linux trusted-local 路径通过。
- [ ] Docker/Podman Backend 在 macOS/Linux 通过；Windows 缺失时 fail closed。
- [ ] 取消、崩溃恢复、非幂等确认和 Artifact 保留通过。
- [ ] 生产 `AgentService` 不再硬编码只有本地 Analyzer。
- [ ] 审计不泄漏 Secret、完整脚本正文或用户绝对路径。
