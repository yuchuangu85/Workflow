# 客户端开发日志与追踪方案 — 设计方案

> 定位：客户端自身（Electron 主进程 / 渲染进程、CLI、Agent 子系统、MCP 连接、git 操作）在**开发期与运行期的问题追踪能力**。与业务审计日志（主设计 §14.3）互补：审计回答「做了什么、谁做的」，本方案回答「**哪里出错、为什么慢、如何复现**」。两者共享 traceId，可互相跳转。
>
> 版本：v1.0（设计基线）　状态：部分实现
>
> 实现校准（2026-09-15）：`@jira/shared-telemetry` 已提供 pino logger、脱敏/格式化、文件轮转、`AsyncLocalStorage` 上下文和 `withSpan`；CLI 已提供 `jira-agent logs tail [--lines N] [-f]`。主进程已接入本地 FileSink、Electron crashReporter（永久禁用上传）和 watchdog。Electron preload 为请求生成 trace/correlation 元数据，安全 IPC 将 trace/task 传播到主进程并记录 Renderer IPC 边界；Renderer 结构化日志只能经受限 `logs.ingestRenderer` 写入 `renderer.log`。`logs.query`、实时 stream、左侧“运行日志”页面、过滤、span 树、属性展开和任务审计跳转均已接入。`diag.export` 已注册到 Electron IPC、设置页 UI 和 CLI，生成包含脱敏配置、数据库计数、日志尾部、环境、崩溃清单、manifest 与缺项列表的本地 ZIP。可选密码、OTLP、MCP 子进程完整 trace 注入和 CLI 高级过滤仍为 planned。

---

## 目录

1. [目标与非目标](#1-目标与非目标)
2. [需求场景](#2-需求场景)
3. [技术选型](#3-技术选型)
4. [总体架构](#4-总体架构)
5. [日志设计](#5-日志设计)
6. [追踪设计](#6-追踪设计)
7. [采集与存储](#7-采集与存储)
8. [开发期体验](#8-开发期体验)
9. [崩溃捕获与诊断包](#9-崩溃捕获与诊断包)
10. [安全与脱敏](#10-安全与脱敏)
11. [目录结构](#11-目录结构)
12. [节点细节描述](#12-节点细节描述)
13. [实施里程碑](#13-实施里程碑)

---

## 1. 目标与非目标

### 1.1 目标

| 编号 | 目标           | 说明                                                                              |
| ---- | -------------- | --------------------------------------------------------------------------------- |
| G1   | 结构化日志     | 全模块 JSON 结构化日志，模块/级别/任务多维过滤                                    |
| G2   | 全链路追踪     | traceId（任务级）/ spanId（节点/Agent/工具/LLM/MCP 调用），一次任务的调用树可还原 |
| G3   | 跨进程关联     | 主进程 / 渲染进程 / MCP 子进程日志同一 trace 贯通                                 |
| G4   | 快查快解       | 开发期：彩色控制台、devtools 实时流、CLI tail、日志查看器（span 树 + 过滤）       |
| G5   | 崩溃与卡死诊断 | uncaught 捕获、Electron crashReporter、慢调用 watchdog（堆栈转储）                |
| G6   | 一键诊断包     | 支持问题（support bundle）导出：日志 + 配置（脱敏）+ 版本 + 审计摘录              |
| G7   | 安全脱敏       | 凭证/token/LLM 内容先脱敏再落盘，不上传即不外泄                                   |

### 1.2 非目标

- 不替代业务审计库（审计只增不改、面向合规；开发日志可轮转清理）。
- 不做远程集中日志平台（默认本地；远程上报仅 opt-in，见 §9.3）。
- 不引入完整 OpenTelemetry 全家桶（预留 OTLP 导出钩子，默认关闭）。

---

## 2. 需求场景

| 场景   | 角色         | 典型问题                                  | 需要的追踪能力                      |
| ------ | ------------ | ----------------------------------------- | ----------------------------------- |
| 开发期 | 客户端开发者 | 流程卡在 N7、Agent 返回异常、MCP 握手失败 | debug 级日志 + span 耗时 + 堆栈     |
| 联调期 | Agent 调优者 | 路由错派、LLM 输出不合 Schema、提示词问题 | LLM 调用摘要（脱敏）+ 路由决策 span |
| 使用期 | 客户端用户   | 走单失败、推送被拒、UI 无响应             | warn/error 日志 + 一键诊断包回传    |
| 支持期 | 工具维护者   | 复现用户问题                              | support bundle 还原现场 + 审计联动  |

---

## 3. 技术选型

| 能力         | 选型                                           | 理由 / 备选                                                           |
| ------------ | ---------------------------------------------- | --------------------------------------------------------------------- |
| 日志核心     | **pino**（主进程/CLI）+ 自定义 transport       | 结构化、异步、低开销；winston 生态老、electron-log 适合纯 Electron 壳 |
| 渲染进程日志 | console 劫持 → IPC 转发主进程统一落盘          | 单一日志出口，避免双写；保留 console 语义便于 React DevTools          |
| 上下文传播   | **AsyncLocalStorage**（Node 内置）             | 无侵入的 traceId/spanId 传播；OpenTelemetry 的 Context 太重           |
| 开发期输出   | pino-pretty（彩色、单行摘要）+ devtools 实时流 | 开发体验优先                                                          |
| 崩溃收集     | Electron crashReporter（仅打包版、opt-in）     | 原生崩溃（渲染进程 OOM/C++ 层）                                       |
| 诊断包       | archiver（zip）+ 脱敏管线                      | 一键导出                                                              |
| 远程上报     | 可选 OTLP/HTTP 端点（默认关闭）                | 预留：接公司日志平台                                                  |

---

## 4. 总体架构

```mermaid
flowchart TB
    subgraph PROD["日志生产者"]
        P1["主进程模块<br/>fsm / pipeline / gate / git / sandbox"]
        P2["Agent 子系统<br/>router / agents.* / orchestrator"]
        P3["MCP 子系统<br/>manager / connection / router"]
        P4["LLM Client<br/>chat / 重试 / 用量 / Provider 注册表"]
        P5["渲染进程<br/>console 劫持 → IPC"]
        P6["MCP 子进程<br/>jira-mcp-server 等 stdout"]
    end

    subgraph PIPE["日志管道（主进程）"]
        C1["TraceContext<br/>AsyncLocalStorage: traceId/spanId/taskId/phase"]
        C2["Redactor<br/>凭证/敏感键/LLM 内容脱敏"]
        C3["Formatter<br/>JSON 序列化 + err 序列化"]
        C4["Router<br/>级别过滤 / 模块路由"]
    end

    subgraph SINK["出口"]
        T1["文件（分模块、按日轮转）"]
        T2["控制台（开发: pino-pretty 彩色）"]
        T3["IPC → 日志查看器实时流"]
        T4["（可选）OTLP 远程上报"]
    end

    PROD --> PIPE --> SINK
    C1 -. 注入 .-> PROD
```

| 模块         | 职责                                                                                                |
| ------------ | --------------------------------------------------------------------------------------------------- |
| TraceContext | AsyncLocalStorage 保存 {traceId, spanId, taskId, phase, requestId}；withSpan 创建子 span 并自动计时 |
| Redactor     | 脱敏规则管线（§10），**先脱敏再进任何出口**                                                         |
| Formatter    | 统一 JSON 结构；Error 序列化（message/stack/cause）；大对象截断                                     |
| Router       | 按 logger 模块名与级别过滤分发到各出口（文件/控制台/查看器）                                        |

---

## 5. 日志设计

### 5.1 统一结构

```json
{
  "ts": "2025-01-01T09:10:02.123Z",
  "level": 30,
  "logger": "agents.crash",
  "traceId": "task_MX-1234_20250101T0910",
  "spanId": "sp_locate_01",
  "parentSpanId": "sp_analyze_01",
  "taskId": "MX-1234",
  "phase": "N7",
  "ipcRequestId": "rq_0001",
  "msg": "source.locate hit 2 symbols",
  "data": { "hits": 2, "latencyMs": 41 },
  "err": null
}
```

### 5.2 模块命名（logger 字段）与默认级别

| logger                                               | 模块                   | 开发默认级别 | 生产默认级别             |
| ---------------------------------------------------- | ---------------------- | ------------ | ------------------------ |
| main.fsm / main.pipeline / main.gate                 | 编排层                 | debug        | info                     |
| main.git / main.sandbox / main.build                 | 能力层                 | debug        | info                     |
| mcp.manager / mcp.conn.<serverId> / mcp.router       | MCP 子系统             | debug        | info                     |
| agents.router / agents.<agentId> / agents.arbitrator | Agent 子系统           | debug        | info                     |
| llm.client                                           | LLM 调用               | trace        | info（只记耗时与 token） |
| renderer.ui / renderer.ipc                           | 渲染进程               | debug        | warn                     |
| ext.<serverId>                                       | MCP 子进程 stdout 转发 | debug        | warn                     |

- 级别：trace(10) < debug(20) < info(30) < warn(40) < error(50) < fatal(60)。
- 级别配置：config.json 的 logging 段按模块覆盖；支持运行期在日志查看器临时调级（不落盘、仅会话有效）。

---

## 6. 追踪设计

### 6.1 trace / span 模型

```mermaid
flowchart TD
    R["traceId = 调用方提供的任务关联 ID<br/>根 span: N0 启动"] --> S1["span: N1~N18 各节点"]
    S1 --> S2["span: agent.crash.analyze"]
    S2 --> S3["span: llm.chat × n（含重试）"]
    S2 --> S4["span: tool.source.locate"]
    S4 --> S5["span: mcp.jira.get_issue（含 REST 降级路径）"]
    S1 --> S6["span: gate.G1 人工审批<br/>（人工环节挂起，恢复后计时继续）"]
```

| 概念      | 取值                                                                                           | 生成时机                                                     |
| --------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| traceId   | 调用方提供的 opaque 关联 ID；建议格式 `task_<ticketKey>_<startTs>`，但当前库不强制也不自动生成 | 任务入口调用 `runWithTrace` 时传入                           |
| spanId    | sp_<节点/调用>_<序号>                                                                          | 节点开始、Agent 调用、工具调用、LLM 调用、MCP 调用、人工门禁 |
| span 属性 | name / startTs / endTs / durationMs / status(ok                                                | failed                                                       | timeout | waiting_human) / attributes | 结束时写入 |

### 6.2 上下文传播（AsyncLocalStorage）

```ts
// 任务入口：建立 trace 根
runWithTrace({ traceId, taskId, phase: "N0" }, async () => {
  await pipeline.run(task); // 内部所有日志自动携带 trace 字段
});

// 任意位置创建子 span（自动计时 + 失败标记）
const result = await withSpan("tool.source.locate", async (span) => {
  span.setAttribute("query", query);
  return await sourceIndex.locate(query);
});
```

- Agent/LLM/MCP/git 等能力层**不感知** trace 实现：入口处包一层即可，日志自动继承。
- 人工门禁 span：审批弹窗打开即挂起（waiting_human），用户操作后闭合并记录等待时长（是排查「流程为什么慢」的关键数据）。

### 6.3 跨进程关联

| 边界                | 关联手段                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------- |
| 主进程 ↔ 渲染进程   | IPC 消息信封携带 requestId + taskId；渲染日志经 IPC 转发时自动补 traceId                 |
| 主进程 ↔ MCP 子进程 | JSON-RPC id 携带 traceId；子进程 stdout 按行解析，以 serverId 为 logger 转发并打 traceId |
| 开发日志 ↔ 业务审计 | 审计事件写入 traceId/spanId 字段；查看器「该 span 的审计事件」一键互跳                   |

### 6.4 关键调用专项追踪

| 调用         | 记录内容                                                                        |
| ------------ | ------------------------------------------------------------------------------- |
| LLM chat     | 模型、请求/响应摘要（脱敏+截断 500 字符）、token 用量、首字节与总耗时、重试次数 |
| MCP callTool | serverId、工具名、入参/出参（脱敏）、降级链路径 fallbackUsed、熔断状态          |
| git 操作     | 命令、分支、耗时、exit code                                                     |
| 预检         | 命令、stdout/stderr 摘要、exit code                                             |

---

## 7. 采集与存储

| 项   | 设计                                                                                                            |
| ---- | --------------------------------------------------------------------------------------------------------------- |
| 路径 | ~/.mx-jira-agent/logs/ 下按模块分文件：main.log、agents.log、mcp.log、llm.log、renderer.log、ext/<serverId>.log |
| 轮转 | 按日轮转 + 单文件 20MB 上限；保留 7 天；总目录上限 500MB（超限删最旧）                                          |
| 格式 | 每行一条 JSON（含 spans 行：type=span 记录）                                                                    |
| 查询 | `logs.query` 在固定文件数/字节/结果上限内读取 JSONL 并再次脱敏；UI 支持多维过滤和 span 树；trace JSON 导出仍 planned |
| 清理 | 设置页可手动清理；诊断包导出前自动轮转                                                                          |

---

## 8. 开发期体验

### 8.1 开发者入口

| 入口                  | 说明                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 彩色控制台            | pnpm dev 时 pino-pretty：按级别着色、单行摘要、错误自动展开堆栈                                                               |
| CLI（基础版已实现）   | 当前：`jira-agent logs tail [--lines N] [-f]`，读取日志目录内全部 `.log`；planned：`--module/--level/--task/--since` 高级过滤 |
| 日志查看器（已实现） | 左侧“运行日志”入口支持历史查询、实时流、级别/logger/trace/task/文本/类型过滤、span 树、属性展开与任务审计跳转 |
| 环境变量              | MX_AGENT_LOG_LEVEL=debug 一键全模块降级                                                                                       |

### 8.2 span 树视图

```text
▼ task_MX-1234_0910 (2m41s)
  ▼ N7 源码定位 (12.3s)
    ▼ agent.crash.analyze (11.8s)
      ├─ llm.chat #1 (3.1s, 2.1k tokens)
      ├─ tool.source.locate (41ms)  ✔ 命中 2
      ├─ llm.chat #2 (8.4s, 3.6k tokens) ← 耗时最高
      └─ tool.logs.query (12ms)
    └─ gate.G1 审批 (43m22s, waiting_human) ← 人工等待
```

- 一眼定位：AI 慢 or 人工等待 or 工具慢；点击任一 span 看其日志与审计。

---

## 9. 崩溃捕获与诊断包

### 9.1 崩溃与异常（planned）

| 事件                                   | 处理                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| uncaughtException / unhandledRejection | fatal 日志 + 堆栈 + 现场 trace 上下文 → 提示用户 → 尝试优雅退出                                        |
| 渲染进程崩溃                           | Electron crashReporter（opt-in）记录 minidump；主进程捕获 render-process-gone 并写日志                 |
| 慢调用 watchdog                        | Agent/LLM/MCP 调用超时（如 3×预算）→ 打点当前异步堆栈（dumpAsyncStack）→ error 日志，便于定位死锁/挂起 |
| 启动失败                               | 启动期日志独立文件 bootstrap.log，首屏引导页可直接导出                                                 |

### 9.2 诊断包（本地脱敏 ZIP 已实现）

| 内容     | 说明                                                                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 日志     | helper 当前收集每个 `.log` 最多 200 行尾部；近 24h 全模块/轮转文件收集 planned                                                                                          |
| spans    | 最近 N 个任务的 trace JSON 树（planned）                                                                                                                                |
| 配置     | helper 当前读取 `config.json` 并脱敏；合并 mcp-servers 的完整视图 planned                                                                                               |
| 版本     | helper 当前记录客户端固定版本及 Node/系统信息；MCP Server/Electron 版本 planned                                                                                         |
| 审计摘录 | helper 当前仅记录 DB 表计数；关联任务审计事件导出 planned                                                                                                               |
| 生成方式 | `createDiagHandlers` 由 Electron `diag.export`、设置页“高级”入口与 CLI `jira-agent diag export` 共用；使用内置 ZIP32 store writer 输出 0600 本地 ZIP，包含 `manifest.json` 与机器可读缺项列表，不执行 shell、不远程上传 |

### 9.3 远程上报（opt-in，planned）

- 仅在用户明确开启时，把**脱敏后的**诊断包上传到配置的内网端点（默认关闭）；上传记录入审计。

---

## 10. 安全与脱敏

| 规则       | 处理                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------- |
| 凭证键     | Authorization / x-api-key / PAT / token / password / cookie / JIRA_PAT 等 → 值替换为 [REDACTED] |
| vault 条目 | vault:// 引用原文保留，但解析出的真实值绝不入日志                                               |
| LLM 内容   | 请求/响应只存摘要（截断 500 字符）；prompt 全文仅 trace 级且本地                                |
| 用户数据   | 日志中出现的手机号/邮箱做部分掩码                                                               |
| 落盘前     | Redactor 在 Formatter **之前**执行，保证文件/控制台/查看器/上报全部是脱敏版本                   |
| 访问       | 日志目录 0600 权限；诊断包 zip 可加密码（可选）                                                 |

---

## 11. 目录结构

```text
src/shared/telemetry/
├── logger.ts              # pino 实例工厂：按模块取 logger、级别解析
├── trace.ts               # TraceContext / runWithTrace / withSpan
├── redactor.ts            # 脱敏规则管线
├── serializer.ts          # err / 大对象序列化与截断
└── types.ts               # LogRecord / SpanRecord 类型

src/main/telemetry/
├── transports.ts          # 文件/控制台/查看器/OTLP 出口路由
├── rotation.ts            # 轮转与保留清理
├── watchdog.ts            # 慢调用堆栈转储
├── crash.ts               # uncaught / crashReporter 接入
├── ipc-bridge.ts          # 渲染日志转发 + 实时流订阅
└── diag-bundle.ts         # 诊断包组装（脱敏 + zip）

src/renderer/pages/devtools/
├── LogViewer.tsx          # 实时流 + 过滤
├── SpanTreeView.tsx       # span 树视图
└── DiagExport.tsx         # 诊断包导出页

cli/
├── logs.ts                # jira-agent logs tail --module --level --task
└── diag.ts                # jira-agent diag export
```

---

## 12. 节点细节描述

### N1 日志发射与级别路由

| 项   | 内容                                                                               |
| ---- | ---------------------------------------------------------------------------------- |
| 输入 | 各模块调用 logger.debug/info/warn/error(...)                                       |
| 处理 | 按 logger 名解析级别（配置 + 会话临时调级）→ 低于阈值丢弃 → 附加 TraceContext 字段 |
| 输出 | 结构化 LogRecord                                                                   |
| 异常 | 日志框架自身异常 → 降级写 stderr 原始输出，绝不抛回业务                            |

### N2 上下文传播

| 项   | 内容                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------- |
| 输入 | 任务/节点/Agent/工具/LLM/MCP/门禁执行上下文                                                         |
| 处理 | runWithTrace 建立 trace 根；withSpan 创建子 span（自动计时、失败标记、等待人工挂起）                |
| 输出 | 日志字段携带 traceId/spanId/phase；SpanRecord 落盘                                                  |
| 异常 | 跨 AsyncLocalStorage 边界丢失（如手写 Promise 池）→ span 树出现断层，查看器标「上下文断层」提示开发 |

### N3 脱敏与序列化

| 项   | 内容                                                                                |
| ---- | ----------------------------------------------------------------------------------- |
| 输入 | LogRecord 原文                                                                      |
| 处理 | Redactor 规则管线（§10）→ err 序列化（message/stack/cause）→ 大对象截断（默认 8KB） |
| 输出 | 脱敏后 JSON                                                                         |
| 异常 | 序列化失败 → 保留 msg 与原始类型名，丢弃 data 并告警                                |

### N4 传输落盘与轮转

| 项   | 内容                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------- |
| 输入 | 脱敏 JSON 行                                                                                    |
| 处理 | 按 logger 路由到模块文件（main/agents/mcp/llm/renderer/ext）；按日 + 20MB 轮转；7 天/500MB 清理 |
| 输出 | 日志文件                                                                                        |
| 异常 | 磁盘满 → 停止落盘 + toast 告警，内存保留最近 1000 条                                            |

### N5 跨进程关联

| 项   | 内容                                                                                                                              |
| ---- | --------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 渲染 IPC 日志 / MCP 子进程 stdout                                                                                                 |
| 处理 | 渲染：console 劫持 → 信封加 requestId/taskId → 主进程补 trace 落盘；子进程：按行解析 JSON-RPC，以 ext.<serverId> 转发并打 traceId |
| 输出 | 同一 trace 的跨进程日志贯通                                                                                                       |
| 异常 | 子进程非 JSON 行（如启动横幅）→ 归入 ext.<serverId>.raw                                                                           |

### N6 LLM / MCP 调用专项追踪

| 项   | 内容                                                                                                                 |
| ---- | -------------------------------------------------------------------------------------------------------------------- |
| 输入 | LLM chat / MCP callTool 调用                                                                                         |
| 处理 | LLM：模型、摘要（脱敏截断）、token、首字节/总耗时、重试；MCP：serverId、工具、入出参（脱敏）、fallbackUsed、熔断状态 |
| 输出 | span + 专项日志                                                                                                      |
| 异常 | 超时 → watchdog 转储异步堆栈                                                                                         |

### N7 日志查看器（planned）

| 项   | 内容                                                                            |
| ---- | ------------------------------------------------------------------------------- |
| 输入 | 实时流（IPC 订阅）+ 历史文件                                                    |
| 处理 | 过滤（模块/级别/任务/关键字/时间范围）、虚拟滚动、span 树视图、「跳转审计」互链 |
| 输出 | 查看器界面                                                                      |
| 异常 | 历史量大 → 流式解析分页                                                         |

### N8 CLI 日志命令（基础版已实现，高级过滤 planned）

| 项   | 内容                                                                                        |
| ---- | ------------------------------------------------------------------------------------------- |
| 输入 | 当前：`jira-agent logs tail [--lines N] [-f]`；目标再支持 `--module/--level/--task/--since` |
| 处理 | 当前读取目录内全部 `.log` 的末尾 N 行并可轮询 follow；多维过滤 planned                      |
| 输出 | 终端日志流                                                                                  |
| 异常 | 当前无日志文件时提示目录；按模块提示可用列表随高级过滤一并 planned                          |

### N9 崩溃捕获与 watchdog（本地实现）

| 项   | 内容                                                                      |
| ---- | ------------------------------------------------------------------------- |
| 输入 | uncaughtException / render-process-gone / 慢调用信号                      |
| 处理 | fatal 日志 + 堆栈 + trace 现场；watchdog 在调用超过预算 3× 时转储异步堆栈 |
| 输出 | 崩溃日志 + minidump（opt-in）                                             |
| 异常 | 崩溃写日志本身失败 → 尽力写 bootstrap.log                                 |

### N10 诊断包导出（IPC/UI/CLI 本地 ZIP 已实现）

| 项   | 内容                                                                                                                                     |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | Electron `diag.export`、设置页“导出诊断包”或 CLI `jira-agent diag export`                                                                  |
| 处理 | 收集脱敏配置、DB 表计数、每文件最多 200 行日志尾部、环境与崩溃清单，生成 manifest/缺项列表和 ZIP；24h 全量日志、spans、审计摘录及可选密码 planned |
| 输出 | 权限 0600 的本地 `.zip`，返回 path/format/manifestEntry/missing；远程上传永久关闭                                                           |
| 异常 | 配置/DB/日志/崩溃目录缺失时继续导出，并在 manifest 和返回值记录机器可读缺项；归档超限、符号链接或路径越界时 fail closed                     |

---

## 13. 实施里程碑

| 阶段              | 范围                                                                                        | 验收标准                          |
| ----------------- | ------------------------------------------------------------------------------------------- | --------------------------------- |
| M1                | pino 接入 + 模块命名 + 文件/控制台出口 + 轮转                                               | 开发期彩色日志可用，级别可配      |
| M2                | TraceContext/withSpan + LLM/MCP 专项 span + 渲染日志转发                                    | 一次任务可还原 span 树            |
| M3（部分实现）    | 已有基础 CLI tail；高级过滤、日志查看器（流+过滤+span 树）与跳转审计 planned                | 定位一个真实 bug 全程靠查看器完成 |
| M4（部分实现）    | crashReporter/watchdog 与本地 ZIP 诊断包 IPC/UI/CLI 已完成；可选密码、OTLP 和更完整 support bundle 仍 planned | 用户可一键导出本地脱敏证据        |

---

_文档结束。待评审项：生产默认级别（renderer 是否升 info）、日志保留期与容量上限默认值、远程上报端点规范、LLM 摘要长度默认值。_
