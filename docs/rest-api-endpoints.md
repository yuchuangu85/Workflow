# 外部 REST 端点清单（P0-4 契约）

> 客户端对外部系统全部 REST/git 调用的唯一清单：Jira（/rest/api/3）、GitLab（/api/v4）、GitHub（/repos）、Gerrit（git refs/for）。每条端点含：用途、认证、关键字段、调用节点/文档引用、错误处理。与主设计 §9.2 能力矩阵一一对应，MCP 通道之外的兜底实现以此为准。
>
> 状态：契约 v1　关联：主设计 §8/§9.2/§12.3/§13、UI 分册 §5.2/§5.3、IPC 契约 §5.3

---

## 1. 总则

| 约定 | 规则 |
|---|---|
| 认证 | PAT/token 只存 vault（vault:// 引用）；Jira 用 Authorization: Bearer；GitLab 用 PRIVATE-TOKEN；GitHub 用 Authorization: Bearer；Gerrit 用 SSH key 或 HTTP 密码 |
| 分页 | Jira：startAt/maxResults（≤50）；GitLab/GitHub：page/per_page（≤100）；结果合并去重 |
| 超时 | 默认 requestMs=60000；附件下载单独 180s |
| 审计 | 全部调用记 tool.call/rest.call 审计（端点/入参脱敏/耗时/fallbackUsed） |
| 错误 | 统一映射 IPC 错误码（§7） |
| 兜底关系 | 本清单为 MCP 通道的能力兜底（能力矩阵见主设计 §9.2），优先级由 routing.capabilities 决定 |

---

## 2. Jira REST（基础路径 /rest/api/3）

### 2.1 查询与详情

| 端点 | 方法 | 关键参数/字段 | 用途 | 引用 |
|---|---|---|---|---|
| /issue/{key} | GET | fields 白名单：summary,issuetype,status,priority,assignee,reporter,components,labels,fixVersions,versions,description,attachment,comment,environment(customfield) | 工单详情 | 主设计 N2、toolbox jira.getIssue |
| /search | GET | jql, startAt, maxResults, fields | 列表/多条件筛选/增量拉取 | UI §5.1/§5.2、toolbox jira.search |
| /issue/{key}/comment | GET | startAt, maxResults | 评论（问题原因/解决步骤来源） | toolbox jira.listComments |
| /issue/{key}/transitions | GET | — | 可达走单列表（含 required fields） | 主设计 N16、toolbox jira.getTransitions |

### 2.2 附件

| 端点 | 方法 | 关键参数/字段 | 用途 | 引用 |
|---|---|---|---|---|
| /issue/{key}?fields=attachment | GET | attachment[]（id,filename,size,mimeType,created） | 附件元数据 | 主设计 N2/N3 |
| /attachment/content/{id} | GET | 二进制流（流式落盘，校验大小） | 日志下载（**必须 REST**，多数 MCP Server 未暴露） | 主设计 N4、MCP 分册 §9.2 |

### 2.3 写操作（全部走门禁）

| 端点 | 方法 | 请求体 | 用途 | 门禁 |
|---|---|---|---|---|
| /issue/{key}/comment | POST | { body } | 评论回写（只增） | G2 可选 |
| /issue/{key}/transitions | POST | { transition: { id }, fields: { resolution: { name }, comment: [{ add: { body } }], fixVersions: [{ add: [{ name }] }] } } | 走单 | **G4** + approvalId + idempotencyKey |
| /issue | POST | { fields: { project: { key }, issuetype: { name }, summary, description, priority?, components?, versions?, environment? } } | 克隆创建新单 | G4 + approvalId |
| /issueLink | POST | { type: { name: "Duplicate" }, inwardIssue: { key }, outwardIssue: { key } } | 重复问题链接 | G4 + approvalId |

### 2.4 元数据（筛选/表单动态枚举）

| 端点 | 方法 | 用途 | 引用 |
|---|---|---|---|
| /project | GET | 项目枚举（多条件筛选） | UI §5.1 |
| /status | GET | 状态枚举（多状态动态增加） | UI §5.1 |
| /user/search?query= | GET | 人名/邮箱搜索回填 | UI §5.1 |
| /issue/createmeta?projectKeys=&issuetypeNames= | GET | 克隆表单动态字段（必填项/可选值） | UI §5.3 N20 |

---

## 3. GitLab REST（基础路径 /api/v4）

| 端点 | 方法 | 关键字段 | 用途 | 引用 |
|---|---|---|---|---|
| /projects/:id | GET | web_url, default_branch | 项目信息 | 主设计 §12.3 |
| /projects/:id/merge_requests | POST | source_branch, target_branch, title, description | 推送后自动建 MR | 主设计 §12.3 |
| /projects/:id/repository/compare?from=&to= | GET | commits, diffs | （可选）推送前 diff 复核 | 扩展 |

- 认证：PRIVATE-TOKEN（vault://gitlab-token）；MR 链接回写 Jira 评论（主设计 §12.3）。

---

## 4. GitHub REST（基础路径 /repos/{owner}/{repo}）

| 端点 | 方法 | 关键字段 | 用途 | 引用 |
|---|---|---|---|---|
| /pulls | POST | head（分支或 owner:branch）, base, title, body | 推送后自动建 PR | 主设计 §12.3 |
| /pulls/:number | GET | state, mergeable | （可选）PR 状态回查 | 扩展 |

- 认证：Authorization: Bearer（vault://github-token）。

---

## 5. Gerrit（无标准 REST，走 git 协议）

| 操作 | 方式 | 说明 | 引用 |
|---|---|---|---|
| 推送评审 | git push origin HEAD:refs/for/{branch} | commit 模板自动附 Change-Id（commit-msg hook） | 主设计 §12.3 |
| 变更查询 | GET /a/changes/?q=status:open+owner:self（若部署 REST） | 可选，展示评审状态 | 扩展 |

- 认证：SSH key 或 HTTP 密码（vault）；评审通过后台 merge 由 Gerrit 侧完成，客户端只负责推送。

---

## 6. 字段映射（Jira → 客户端内部结构）

| Jira 字段 | 客户端 TicketDetail 字段 | 转换 |
|---|---|---|
| key | key | 直取 |
| fields.summary | title | 直取 |
| fields.issuetype.name | type | 直取 |
| fields.status.name | status | 直取 |
| fields.priority.name | priority | 直取 |
| fields.assignee.displayName / reporter.displayName | assignee / reporter | 直取（空安全） |
| fields.components[].name / labels[] | components / labels | 数组映射 |
| fields.fixVersions[].name / versions[].name | fixVersions / affectsVersions | 数组映射 |
| fields.description（ADF） | descriptionMd | ADF → Markdown 转换（失败保留原文） |
| fields.<environment customfield> | environment | 项目配置指定字段 ID |
| fields.attachment[] | attachments[] | id/filename/size/mimeType/created |
| fields.comment.comments[] | comments[] | author.displayName/created/body（ADF→Markdown） |

---

## 7. 错误与重试策略

| 远端响应 | 映射错误码 | 处理 |
|---|---|---|
| 401 / 403 | E_AUTH | 提示 PAT 过期，引导重新授权 |
| 404 | E_NOT_FOUND | 提示刷新（单已删除/无权） |
| 409（transition 状态冲突） | E_CONFLICT | 重新拉取 transitions 后重试 |
| 429 | 退避重试 | 尊重 Retry-After，指数退避 ≤3 次 |
| 5xx / 超时 | E_SERVER / E_TIMEOUT | 熔断计数，降级链下一级（MCP 分册 §6.2） |
| 幂等 | — | 写操作带 idempotencyKey，客户端去重表 |

---

## 8. 验收标准

- [x] 端点清单覆盖主设计 §9.2 能力矩阵全部能力（查单/附件/评论/走单/克隆/链接/搜索，S14 补 createmeta/分页游标/issueLink）
- [ ] 每条端点有认证方式、分页、错误处理说明
- [ ] 写操作端点全部标注门禁与幂等键
- [ ] 字段映射可执行（ADF→Markdown、createmeta 动态字段兜底）
- [ ] 与 IPC 契约 §5.3 ticket.* 通道一一对应

---

*契约 v1。本文由 P0-4 任务产出，结论回填 refinement-backlog。*

