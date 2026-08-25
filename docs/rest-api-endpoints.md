# 外部 REST 端点清单（P0-4 契约）

> 客户端对外部系统全部 REST/git 调用的唯一清单：Jira（/rest/api/3）、GitLab（/api/v4）、GitHub（/repos）、Gerrit（git refs/for）。每条端点含：用途、认证、关键字段、调用节点/文档引用、错误处理。与主设计 §9.2 能力矩阵一一对应，MCP 通道之外的兜底实现以此为准。
>
> 状态：实现基线 + planned 清单　关联：主设计 §8/§9.2/§12.3/§13、UI 分册 §5.2/§5.3、IPC 契约 §5.3
>
> 实现校准：`packages/jira-client/src/client.ts` 已覆盖工单详情/搜索分页/评论/附件/transition/创建/链接/createmeta；当前通用 request 仅实现 Bearer 认证、401/403→`E_AUTH`、404→`E_NOT_FOUND`、409→`E_CONFLICT`、其余非 2xx→`E_SERVER`，仅 transition 的 409 会重新拉取并重试一次。统一超时、全调用审计、流式附件与大小校验、429 Retry-After、通用重试/熔断、幂等去重均为 planned。`/project`、`/status`、`/user/search` 尚未实现；GitLab/GitHub/Gerrit 小节也是 planned 集成清单。

---

## 1. 总则

| 约定            | 规则                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 认证            | 当前 Jira client 通过 `tokenProvider` 获取 token 并发送 Bearer；vault 存储约束由上层负责。GitLab/GitHub/Gerrit 认证均 planned              |
| 分页            | 当前 Jira 搜索支持 startAt/maxResults（搜索 maxResults 限制为 ≤50），评论支持 startAt/maxResults；GitLab/GitHub 分页与跨页合并去重 planned |
| 超时（planned） | 目标：默认 requestMs=60000、附件下载 180s；当前 fetch 未设置 AbortSignal/超时                                                              |
| 审计（planned） | 目标：全部调用记录 tool.call/rest.call；当前 JiraRestClient 未统一记录每次 REST 调用审计                                                   |
| 错误            | 当前仅做基础 HTTP 状态映射，详见 §7；超时、429 和通用重试策略 planned                                                                      |
| 兜底关系        | 本清单为 MCP 通道的能力兜底（能力矩阵见主设计 §9.2），优先级由 routing.capabilities 决定                                                   |

---

## 2. Jira REST（基础路径 /rest/api/3）

### 2.1 查询与详情

| 端点                     | 方法 | 关键参数/字段                                                                                                                                                     | 用途                               | 引用                                    |
| ------------------------ | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | --------------------------------------- |
| /issue/{key}             | GET  | fields 白名单：summary,issuetype,status,priority,assignee,reporter,components,labels,fixVersions,versions,description,attachment,comment,environment(customfield) | 工单详情                           | 主设计 N2、toolbox jira.getIssue        |
| /search                  | GET  | jql, startAt, maxResults, fields                                                                                                                                  | 列表/多条件筛选/增量拉取           | UI §5.1/§5.2、toolbox jira.search       |
| /issue/{key}/comment     | GET  | startAt, maxResults                                                                                                                                               | 评论（问题原因/解决步骤来源）      | toolbox jira.listComments               |
| /issue/{key}/transitions | GET  | —                                                                                                                                                                 | 可达走单列表（含 required fields） | 主设计 N16、toolbox jira.getTransitions |

### 2.2 附件

| 端点                           | 方法 | 关键参数/字段                                                       | 用途                               | 引用                     |
| ------------------------------ | ---- | ------------------------------------------------------------------- | ---------------------------------- | ------------------------ |
| /issue/{key}?fields=attachment | GET  | attachment[]（id,filename,size,mimeType,created）                   | 附件元数据                         | 主设计 N2/N3             |
| /attachment/content/{id}       | GET  | 当前以 `arrayBuffer()` 整体读入内存；流式落盘与大小校验 **planned** | 日志下载（多数 MCP Server 未暴露） | 主设计 N4、MCP 分册 §9.2 |

### 2.3 写操作（全部走门禁）

| 端点                     | 方法 | 请求体                                                                                                                       | 用途             | 门禁                                                                                    |
| ------------------------ | ---- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------- |
| /issue/{key}/comment     | POST | { body }                                                                                                                     | 评论回写（只增） | G2 可选                                                                                 |
| /issue/{key}/transitions | POST | { transition: { id }, fields: { resolution: { name }, comment: [{ add: { body } }], fixVersions: [{ add: [{ name }] }] } }   | 走单             | G4 由上层执行；`approvalId`/`idempotencyKey` 不由 JiraRestClient 校验，幂等去重 planned |
| /issue                   | POST | { fields: { project: { key }, issuetype: { name }, summary, description, priority?, components?, versions?, environment? } } | 克隆创建新单     | G4 由上层执行；REST client 本身不校验 approvalId                                        |
| /issueLink               | POST | { type: { name: "Duplicate" }, inwardIssue: { key }, outwardIssue: { key } }                                                 | 重复问题链接     | G4 由上层执行；REST client 本身不校验 approvalId                                        |

### 2.4 元数据（筛选/表单动态枚举）

| 端点                                           | 方法 | 用途                                                | 引用        |
| ---------------------------------------------- | ---- | --------------------------------------------------- | ----------- |
| /project                                       | GET  | 项目枚举（多条件筛选）— **planned，当前未实现**     | UI §5.1     |
| /status                                        | GET  | 状态枚举（多状态动态增加）— **planned，当前未实现** | UI §5.1     |
| /user/search?query=                            | GET  | 人名/邮箱搜索回填 — **planned，当前未实现**         | UI §5.1     |
| /issue/createmeta?projectKeys=&issuetypeNames= | GET  | 克隆表单动态字段（必填项/可选值）                   | UI §5.3 N20 |

---

## 3. GitLab REST（planned，基础路径 /api/v4）

| 端点                                       | 方法 | 关键字段                                         | 用途                     | 引用         |
| ------------------------------------------ | ---- | ------------------------------------------------ | ------------------------ | ------------ |
| /projects/:id                              | GET  | web_url, default_branch                          | 项目信息                 | 主设计 §12.3 |
| /projects/:id/merge_requests               | POST | source_branch, target_branch, title, description | 推送后自动建 MR          | 主设计 §12.3 |
| /projects/:id/repository/compare?from=&to= | GET  | commits, diffs                                   | （可选）推送前 diff 复核 | 扩展         |

- 认证：PRIVATE-TOKEN（vault://gitlab-token）；MR 链接回写 Jira 评论（主设计 §12.3）。

---

## 4. GitHub REST（planned，基础路径 /repos/{owner}/{repo}）

| 端点           | 方法 | 关键字段                                       | 用途                | 引用         |
| -------------- | ---- | ---------------------------------------------- | ------------------- | ------------ |
| /pulls         | POST | head（分支或 owner:branch）, base, title, body | 推送后自动建 PR     | 主设计 §12.3 |
| /pulls/:number | GET  | state, mergeable                               | （可选）PR 状态回查 | 扩展         |

- 认证：Authorization: Bearer（vault://github-token）。

---

## 5. Gerrit（planned；无标准 REST，走 git 协议）

| 操作     | 方式                                                    | 说明                                           | 引用         |
| -------- | ------------------------------------------------------- | ---------------------------------------------- | ------------ |
| 推送评审 | git push origin HEAD:refs/for/{branch}                  | commit 模板自动附 Change-Id（commit-msg hook） | 主设计 §12.3 |
| 变更查询 | GET /a/changes/?q=status:open+owner:self（若部署 REST） | 可选，展示评审状态                             | 扩展         |

- 认证：SSH key 或 HTTP 密码（vault）；评审通过后台 merge 由 Gerrit 侧完成，客户端只负责推送。

---

## 6. 字段映射（Jira → 客户端内部结构）

| Jira 字段                                          | 客户端 TicketDetail 字段      | 转换                                            |
| -------------------------------------------------- | ----------------------------- | ----------------------------------------------- |
| key                                                | key                           | 直取                                            |
| fields.summary                                     | title                         | 直取                                            |
| fields.issuetype.name                              | type                          | 直取                                            |
| fields.status.name                                 | status                        | 直取                                            |
| fields.priority.name                               | priority                      | 直取                                            |
| fields.assignee.displayName / reporter.displayName | assignee / reporter           | 直取（空安全）                                  |
| fields.components[].name / labels[]                | components / labels           | 数组映射                                        |
| fields.fixVersions[].name / versions[].name        | fixVersions / affectsVersions | 数组映射                                        |
| fields.description（ADF）                          | descriptionMd                 | ADF → Markdown 转换（失败保留原文）             |
| fields.<environment customfield>                   | environment                   | 项目配置指定字段 ID                             |
| fields.attachment[]                                | attachments[]                 | id/filename/size/mimeType/created               |
| fields.comment.comments[]                          | comments[]                    | author.displayName/created/body（ADF→Markdown） |

---

## 7. 错误与重试策略

| 远端响应                   | 映射错误码        | 处理                                                                      |
| -------------------------- | ----------------- | ------------------------------------------------------------------------- |
| 401 / 403                  | E_AUTH            | 提示 PAT 过期，引导重新授权                                               |
| 404                        | E_NOT_FOUND       | 提示刷新（单已删除/无权）                                                 |
| 409（transition 状态冲突） | E_CONFLICT        | 当前仅 transition：重新拉取 transitions，仍可达时重试一次；其他请求不重试 |
| 429                        | 当前映射 E_SERVER | Retry-After + 指数退避 ≤3 次为 planned                                    |
| 5xx                        | E_SERVER          | 当前不做通用重试/熔断；降级链由更上层能力路由负责                         |
| 网络失败 / 超时            | 当前无统一映射    | AbortSignal 超时、E_TIMEOUT 与通用重试为 planned                          |
| 幂等                       | 当前未实现        | `idempotencyKey` 参数目前未用于请求或去重；客户端去重表为 planned         |

---

## 8. 验收标准

- [x] 文档清单覆盖主设计 §9.2 目标能力（不等同于全部端点已实现）
- [ ] `/project`、`/status`、`/user/search` 与 GitLab/GitHub/Gerrit planned 集成落地并测试
- [ ] 每条端点有认证方式、分页、错误处理说明
- [ ] 写操作端点全部标注门禁与幂等键
- [ ] 字段映射可执行（ADF→Markdown、createmeta 动态字段兜底）
- [ ] 与 IPC 契约 §5.3 ticket.* 通道一一对应

---

_契约 v1。本文由 P0-4 任务产出，结论回填 refinement-backlog。_
