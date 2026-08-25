# Toolbox 只读工具设计目录（P0-2）

> 定义 Agent 可调用的全部只读工具：命名、参数 JSON Schema、返回结构、默认权限矩阵、截断与错误约定。Agent 分册 §4.1 的 ToolboxRead 即本全集；Agent 通过 descriptor.tools.allow 引用全限定名收窄。写操作（文件/git 写/走单）不在本全集内，由编排层代执行。
>
> 文档类型：目标设计（planned）
> 实现状态：仓库中尚无独立 Toolbox 注册表、统一 `ToolResult` 调度层或本表 16 个工具的完整实现；本表不得作为已交付能力清单。
> 验证依据：当前 `packages/` 源码未提供与本目录对应的 Toolbox 模块；后续落地时应以注册表与契约测试为事实源。
> 关联：Agent 分册 §4/§10、主设计 §10.3 工具白名单、日志分册 §6.4

---

## 1. 通用约定

| 约定 | 规则                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------- |
| 命名 | <域>.<动作> camelCase；域：jira / source / logs / git / memory                                  |
| 参数 | JSON Schema（仅 type/properties/required/items/enum）；未知字段拒绝（E_VALIDATION）             |
| 返回 | 统一信封 ToolResult（见下）；错误统一 ToolError                                                 |
| 截断 | 每工具返回默认 ≤ 2000 tokens（约 8KB）；分页工具一页 ≤ 50 条；超限 truncated: true + nextCursor |
| 权限 | v1 全部只读，无 requiresApproval；未来若引入写工具必须 requiresApproval（走 Gate）              |
| 审计 | 每次调用记 tool.call（工具/入参/出参脱敏/延迟/fallbackUsed），traceId 贯通                      |

```ts
interface ToolResult<T> {
  ok: boolean;
  data?: T;
  truncated: boolean;
  nextCursor?: string; // 分页
  fallbackUsed?: string[]; // 降级链路径（jira 工具）
  latencyMs: number;
  error?: ToolError;
}
interface ToolError {
  code: "NOT_FOUND" | "VALIDATION" | "TIMEOUT" | "CIRCUIT_OPEN" | "UNAVAILABLE" | "DENIED";
  message: string;
}
```

---

## 2. jira 域（5 个）

### jira.getIssue

| 项   | 定义                                                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 用途 | 获取工单详情（当前任务工单或引用单）                                                                                                       |
| 参数 | { "key": { "type": "string", "pattern": "^[A-Z]+-\\d+$" } }                                                                                |
| 返回 | TicketDetail { key, title, type, status, priority, assignee, reporter, components[], labels[], fixVersions[], descriptionMd, environment } |
| 备注 | 走 MCPBridge，服务器不可用自动降级 REST（主设计 §9.2）                                                                                     |

### jira.search

| 项   | 定义                                                                                                                                                     |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用途 | JQL 只读检索（关联单/历史同类单）                                                                                                                        |
| 参数 | { "jql": string, "maxResults": { "type": "integer", "maximum": 50, "default": 20 } }                                                                     |
| 返回 | { total, issues: TicketSummary[] }                                                                                                                       |
| 约束 | JQL 白名单字段：project / issuetype / status / priority / assignee / reporter / component / labels / fixVersion / created / updated / text；非法字段拒绝 |

### jira.listComments

| 项   | 定义                                                                                 |
| ---- | ------------------------------------------------------------------------------------ |
| 用途 | 读取评论（**修复时添加的问题原因/解决步骤**主要来源）                                |
| 参数 | { "key": string, "maxResults": { "type": "integer", "maximum": 50, "default": 20 } } |
| 返回 | { comments: { id, author, created, bodyMd }[] }                                      |

### jira.listAttachments

| 项   | 定义                                                         |
| ---- | ------------------------------------------------------------ |
| 用途 | 附件元数据（日志文件名/大小/MIME）                           |
| 参数 | { "key": string }                                            |
| 返回 | { attachments: { id, filename, size, mimeType, created }[] } |

### jira.getTransitions

| 项   | 定义                                                    |
| ---- | ------------------------------------------------------- |
| 用途 | 只读查看可达工作流流转（供报告/方案引用，不做实际走单） |
| 参数 | { "key": string }                                       |
| 返回 | { transitions: { id, name, requiredFields[] }[] }       |

---

## 3. source 域（3 个）

### source.locate

| 项   | 定义                                                                                                                                                                        |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用途 | 源码定位：符号精确命中或语义召回（跨仓库）                                                                                                                                  |
| 参数 | { "query": string, "kind": { "enum": ["symbol", "semantic"] }, "topK": { "type": "integer", "maximum": 20, "default": 10 }, "repos": { "type": "array", "items": string } } |
| 返回 | { suspects: { repoId, file, line, symbol?, score, hitBy: "symbol"\|"semantic"\|"blame", evidence }[] }                                                                      |
| 备注 | repos 缺省 = 当前项目映射的全部关联仓库（主设计 §11.3）                                                                                                                     |

### source.readFile

| 项   | 定义                                                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 用途 | 按行窗读取源码                                                                                                                       |
| 参数 | { "repoId": string, "path": string, "fromLine": { "type": "integer", "minimum": 1 }, "toLine": { "type": "integer", "minimum": 1 } } |
| 返回 | { lines: { no, text }[], totalLines, truncated }                                                                                     |
| 约束 | 行窗默认 200 行；路径必须在该仓库索引内（防任意文件读取）                                                                            |

### source.symbols

| 项   | 定义                                                                                                              |
| ---- | ----------------------------------------------------------------------------------------------------------------- |
| 用途 | 符号定义查询（类/方法/字段 → 定义位置）                                                                           |
| 参数 | { "repoId": string, "symbol": string, "kind": { "enum": ["class", "method", "field", "any"], "default": "any" } } |
| 返回 | { definitions: { file, line, signature }[] }                                                                      |

---

## 4. logs 域（3 个）

### logs.query

| 项   | 定义                                                                                                                                                                                                                                   |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用途 | 按证据查询结构化日志证据（堆栈/错误码/关键字/时间窗）                                                                                                                                                                                  |
| 参数 | { "taskId": string, "evidenceQuery": { "keyword"?: string[], "errorCode"?: string[], "exceptionType"?: string[], "timeRange"?: { "from": string, "to": string } }, "maxResults": { "type": "integer", "maximum": 50, "default": 20 } } |
| 返回 | { evidence: { type, ref, line, file, ts, excerpt }[], truncated, nextCursor }                                                                                                                                                          |
| 备注 | 基于 LogAnalyzer 结构化结果（主设计 §8 N5）；ref 供 evidenceRefs 引用                                                                                                                                                                  |

### logs.raw

| 项   | 定义                                                                                                                                                      |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用途 | 按行窗读原始日志行                                                                                                                                        |
| 参数 | { "taskId": string, "sourceFile": string, "offset": { "type": "integer", "minimum": 0 }, "limit": { "type": "integer", "maximum": 200, "default": 100 } } |
| 返回 | { lines: { no, text }[], totalLines, truncated }                                                                                                          |

### logs.timeline

| 项   | 定义                                                                                        |
| ---- | ------------------------------------------------------------------------------------------- |
| 用途 | 异常前后时间线事件摘要                                                                      |
| 参数 | { "taskId": string, "windowSeconds": { "type": "integer", "maximum": 600, "default": 60 } } |
| 返回 | { events: { ts, level, source, message }[] }                                                |

---

## 5. git 域（4 个）

### git.blame

| 项   | 定义                                                                              |
| ---- | --------------------------------------------------------------------------------- |
| 用途 | 行级责任追溯（回归关联，主设计 §11.3）                                            |
| 参数 | { "repoId": string, "path": string, "line": { "type": "integer", "minimum": 1 } } |
| 返回 | { commitHash, author, ts, messageSummary, ticketRefs[] }                          |

### git.log

| 项   | 定义                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------ |
| 用途 | 提交历史（关联单号/近期改动）                                                                          |
| 参数 | { "repoId": string, "path"?: string, "maxCount": { "type": "integer", "maximum": 50, "default": 20 } } |
| 返回 | { commits: { hash, author, ts, subject, ticketRefs[] }[] }                                             |

### git.show

| 项   | 定义                                                                                                                   |
| ---- | ---------------------------------------------------------------------------------------------------------------------- |
| 用途 | 读历史版本文件内容（对比引入回归的改动）                                                                               |
| 参数 | { "repoId": string, "ref": string, "path": string, "maxLines": { "type": "integer", "maximum": 200, "default": 100 } } |
| 返回 | { lines: string[], truncated }                                                                                         |

### git.diff

| 项   | 定义                                                                                           |
| ---- | ---------------------------------------------------------------------------------------------- |
| 用途 | 查看当前工作副本已应用的变更（修复迭代时核对）                                                 |
| 参数 | { "repoId": string, "path"?: string }                                                          |
| 返回 | { diffText, stat: { files, insertions, deletions } }                                           |
| 约束 | **默认不对 Agent 开放**；预检失败迭代时由编排层动态授予当前 Agent（防 Agent 依赖未批准的变更） |

---

## 6. memory 域（1 个）

### memory.caseSearch

| 项   | 定义                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------ |
| 用途 | 检索历史相似案例（根因/方案摘要，脱敏）                                                          |
| 参数 | { "query": string, "topK": { "type": "integer", "maximum": 10, "default": 5 } }                  |
| 返回 | { cases: { id, evidenceSignature, rootCause, planSummary, outcome, similarity }[] }              |
| 备注 | 与 ContextManager 自动注入互补：注入 = 被动 Top-K，本工具 = Agent 主动按需查询（本次已确认纳入） |

---

## 7. 默认权限矩阵（descriptor.tools.allow 可进一步收窄）

| 工具                                           | crash                                                        | anr | memory | network | perf | business | general |
| ---------------------------------------------- | ------------------------------------------------------------ | --- | ------ | ------- | ---- | -------- | ------- |
| jira.getIssue / listComments / listAttachments | ✓                                                            | ✓   | ✓      | ✓       | ✓    | ✓        | ✓       |
| jira.search                                    | —                                                            | —   | —      | ✓       | —    | ✓        | ✓       |
| jira.getTransitions                            | —                                                            | —   | —      | —       | —    | ✓        | —       |
| source.locate / readFile / symbols             | ✓                                                            | ✓   | ✓      | ✓       | ✓    | ✓        | ✓       |
| logs.query / raw / timeline                    | ✓                                                            | ✓   | ✓      | ✓       | ✓    | ✓        | ✓       |
| git.blame / log / show                         | ✓                                                            | ✓   | ✓      | ✓       | ✓    | ✓        | ✓       |
| git.diff                                       | 目标策略：仅预检失败迭代时动态授予当前 Agent；**当前未实现** |
| memory.caseSearch                              | ✓                                                            | ✓   | ✓      | ✓       | ✓    | ✓        | ✓       |

---

## 8. 边界说明

以下均为实现边界与目标约束；除非有对应源码与测试，不表示能力已经落地。

- **动态授权状态**：`git.diff` 的“预检失败后授予”需要明确的授权主体、授权范围（task/agent/repo）、TTL、撤销时机和审计记录。当前仓库没有该授权生命周期实现，因此不得在运行时假定可动态获得权限。

- **特权工具不入 Toolbox**：符号还原（mapping）、线程状态解析器、内存图表解析、抓包摘要解析、业务日志解析等（Agent 分册 §10.2）作为各 Agent **内置解析器**实现，不占用 Toolbox 协议面。
- **写操作边界**：文件写（Sandbox）、git commit/push、Jira transition/comment/create 全部由编排层代执行（IPC 契约 §5.3/§5.4），Agent 无对应工具。
- **确定性优先**：工具实现必须确定性（同参数同结果），LLM 只在 Agent 推理环节介入；工具不得二次调用 LLM。

---

## 9. 验收标准

- [ ] 16 个工具全部按 JSON Schema 校验入参（非法字段拒绝）
- [ ] 权限矩阵执行正确（jira.search 对 crash Agent 返回 DENIED）
- [ ] 截断约定生效（超 2000 tokens 返回 truncated + nextCursor）
- [ ] 每次调用审计落库且 traceId 贯通
- [ ] jira 域工具降级链 fallbackUsed 记录正确

---

_契约 v1。本文由 P0-2 任务产出（已确认：纳入 memory.caseSearch、提供 jira.search），结论回填 refinement-backlog。_
