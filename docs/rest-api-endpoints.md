# 外部 REST 端点清单（P0-4 契约）

> 客户端对外部系统全部 REST/git 调用的唯一清单：Jira（Cloud /rest/api/3；Server 只读 /rest/api/2）、GitLab（/api/v4）、GitHub（/repos）、Gerrit（git refs/for）。每条端点含：用途、认证、关键字段、调用节点/文档引用、错误处理。与主设计 §9.2 能力矩阵一一对应，MCP 通道之外的兜底实现以此为准。
>
> 状态：实现基线 + planned 清单　关联：主设计 §8/§9.2/§12.3/§13、UI 分册 §5.2/§5.3、IPC 契约 §5.3
>
> 实现校准（2026-09-11，TODO-P1-04）：Jira Cloud v3 的本地 HTTP 契约已落地；真实 Cloud 验收需独立沙箱与凭据，不能用 mock 通过替代。Server/DC 未验收。GitLab/GitHub/Gerrit 小节仍是 planned 清单。

---

## 1. 总则

| 约定 | 规则 |
| --- | --- |
| 认证 | `JiraRestClient` 支持 Bearer 和 Basic email:API-token；配置 `jira.auth={type:"basic",email:"..."}` 可在 app-main 使用 Cloud API token，secret 仍从 vault 的 `jira-pat` 读取。默认 Bearer 保留既有集成；MCP fallback 明确为 Bearer。 |
| 分页 | Cloud `/search/jql` 使用 nextPageToken/isLast；total 仅为下界，只有 totalExact=true 才精确。兼容 startAt 有 5000 条预算，不适合深分页。项目/评论/用户使用 startAt/maxResults。 |
| 传输安全 | HTTPS 必须；仅标准 loopback（localhost、127/8、::1）允许 HTTP，且在 token 读取前校验。 |
| 超时 | 默认单请求 60s、附件流 180s；AbortSignal 覆盖 token 获取、headers、body、退避。transition 具有共享总 deadline。 |
| 审计 | 不在错误中回显远端 body、token 或请求 URL；统一逐 REST 调用审计仍 planned。业务走单审批/审计保留在上层。 |
| 写入 | 所有写请求禁止通用重试。显式 idempotencyKey 要求持久化目录，先写 pending 回执，再发送；完成结果复用，未确认/损坏回执拒绝重放。不是 Jira 服务端幂等保证。 |
| 兜底关系 | 本清单为 MCP 通道能力兜底；主流程两种 REST 构造共用 agent-home/jira-effects 持久化目录。 |

---

### Jira 部署选择与 Server 读取边界（2026-09-11）

生产 REST 构造默认 `deployment=auto`：先读取同实例 `/rest/api/2/serverInfo`，仅接受明确的 Cloud/Server/Data Center 类型；主配置可显式指定 `jira.deployment=cloud|server|auto`。独立 Jira client 包默认 Cloud，避免改变已声明的 Cloud 调用契约。

Server 读取使用 v2 工单/评论/transitions/status 与附件元数据，搜索使用 `/rest/api/2/search` 的 startAt/total，而不是 Cloud `/search/jql` 游标。附件读取 `/rest/api/2/attachment/{id}` 后，只允许同源、同实例且绑定该附件 id 的下载路径；保留字节上限、超时和取消。Server 写操作及尚未验收的 create-meta 读取明确拒绝，不发送 Cloud ADF，也不将登录页 302 当作可重试的普通失败。

本次故障的实际只读证据：目标返回 `deploymentType=Server, version=8.20.3`；相同认证访问 v2 工单接口为 200，访问 v3 为 302/login.jsp。该证据不等于其他 Server/DC 版本或写操作已验收；下文的写入表仍为 Cloud 契约。

## 2. Jira REST（基础路径 /rest/api/3）

### 2.1 查询与详情

| 端点 | 方法 | 参数/字段 | 用途 |
| --- | --- | --- | --- |
| /issue/{key} | GET | 指定 fields，status.id/name、description/environment ADF；可显式传 textareaFieldIds 读取多行 customfield_N | getIssue；同时保留可读文本与原始 ADF |
| /search/jql | GET | jql、maxResults≤50、nextPageToken、fields | 增强搜索；不再调用 deprecated /search |
| /issue/{key}/comment | GET | startAt、maxResults≤100 | listComments；body 文本和 bodyAdf |
| /issue/{key}/transitions | GET | expand=transitions.fields | 读取 target to.id、required===true 的字段 |

### 2.2 附件

| 端点 | 方法 | 约束 | 用途 |
| --- | --- | --- | --- |
| /issue/{key}?fields=attachment | GET | id/filename/size/mimeType/created | 附件元数据 |
| /attachment/content/{id}?redirect=false | GET | 全文件仅接受 200；默认最大 2 GiB，实际流字节计数、timeout/cancel；无条件跳转被拒绝 | downloadAttachmentStream，供日志落盘 |

兼容 `downloadAttachment()` 的内存缓冲 API 限制为最多 64 MiB。图片额外限制 10 MiB、同源允许路径、MIME 和魔数校验。Content-Length 不能代替实际字节限制；开始消费后不重试。调用方自行传低于默认值的预算。app-main 下载器还保留落盘/aria2 自身的大小和源校验。

### 2.3 写操作（业务门禁由上层执行）

| 端点 | 方法 | 请求体 | 去重/结果 |
| --- | --- | --- | --- |
| /issue/{key}/comment | POST | `{body: ADF}` | addComment 返回 commentId；支持显式幂等键 |
| /issue/{key}/comment/{id} | PUT | `{body: ADF}` | updateComment 校验返回 ID |
| /issue/{key} | PUT | `{fields:{description,environment,customfield_N}}` | 多行值转 ADF，可 null 清空 |
| /issue/{key}/transitions | POST | `{transition:{id},fields:{resolution:{name},fixVersions:[{name}]},update:{comment:[{add:{body:ADF}}]}}` | 单次 POST 后轮询精确 target status.id；耗尽返回 E_TIMEOUT/未确认 |
| /issue | POST | `{fields:{project:{key},issuetype:{name},summary,description,environment,...}}` | createIssue；description/environment/textareaFields 转 ADF，单行仍是字符串 |
| /issueLink | POST | `{type:{name},inwardIssue:{key},outwardIssue:{key}}` | linkIssue；不盲重试 |

- `approvalId` 的授权由 JiraWorkflowService/任务层负责，REST client 不是独立审批边界。
- 审批前拒绝未知必填字段；目前只支持 resolution/comment/fixVersions，缺少已知必填值同样拒绝，不消耗 G4 凭证。
- 任务 abort 向 N16 传递 AbortSignal；POST 后取消保留未知副作用回执，不把取消吞成 DONE。pause 仍采用当前节点完成后暂停的语义。
- transition 缺少目标状态 ID、当前状态未知或同状态流转时拒绝写入。204 只表示 POST 接受，不表示已到达目标状态。
- 响应丢失不因“当前状态看似匹配”而自动认定本次写入成功；pending 回执阻止重复发送，需独立可归因的远端凭据或人工核验。不能用本地 key 宣称服务端 exactly-once。
- 底层 client 未传 key 时不按 body 自动去重，避免吞掉用户有意重复的评论；生产 workflow/独立写 IPC 必须传稳定 key（走单可从审批 ID 派生）。DuplicatePanel 为未确认意图持久化 key，失败/重启后复用，确认成功才清除；不允许每次调用随机换 key。持久化目录必须保留，删除回执或更换 key 不在至多一次保障内。

### 2.4 元数据

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| /project/search | GET | listProjects；使用替代端点，不调用 deprecated /project |
| /project/{idOrKey} | GET | getProject |
| /status | GET | listStatuses，返回数组，无分页 |
| /user/search?query= | GET | searchUsers；只搜索首 1000 用户范围，非全组织导出 |
| /issue/createmeta/{project}/issuetypes | GET | 项目可创建类型，分页 |
| /issue/createmeta/{project}/issuetypes/{issueTypeId} | GET | 类型字段 required/allowedValues，分页；替代旧 aggregate createmeta |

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
| fields.description（ADF）                          | descriptionMd                 | ADF → 可读文本，同时保留结构；非法 ADF 拒绝             |
| fields.environment / customfield_N                   | environment                   | environment 或显式 textareaFieldIds 读取                             |
| fields.attachment[]                                | attachments[]                 | id/filename/size/mimeType/created               |
| fields.comment.comments[]                          | comments[]                    | author.displayName/created/body（ADF→Markdown） |

---

## 7. 错误与重试策略

| 响应 | 映射 | 策略 |
| --- | --- | --- |
| 401/403 或 HTML 登录页 | E_AUTH | 不重试，不回显远端内容 |
| 404 | E_NOT_FOUND | 不重试 |
| 409 | E_CONFLICT | 不重试写入，也不重新发送 transition |
| 429 | E_SERVER，retryAfterMs | 仅 GET 可重试；尊重秒数或 HTTP 日期 Retry-After 下限，若超出总 deadline 直接超时而非提前发送 |
| 502/503/504；带 Retry-After 的其他 5xx | E_SERVER | 仅 GET 在总 deadline 内有限退避，默认最多重试 3 次 |
| 网络失败 | E_SERVER | 仅未开始消费的 GET 可重试；写入结果可能未知 |
| 超时/用户取消 | E_TIMEOUT / E_ABORTED | 取消 token 等待、网络读取、退避；无写入重放 |
| 幂等回执冲突/损坏/pending | E_CONFLICT | 阻断写入，保留不确定状态 |

JiraHttpError 继承 TypedError，带 retryable/status/retryAfterMs/ambiguous 元数据；写入不使用未获官方保证的 Idempotency-Key header。

---

## 8. 验收边界

- 本地 HTTP server 测试覆盖 ADF、精确状态轮询、取消、超时、429、附件实际字节和持久化幂等回执。
- 真正远端验证入口：`packages/jira-client/test/cloud-live.test.ts`；说明见 `packages/jira-client/CLOUD-CONTRACT.md`。默认跳过，写测试还需单独授权。
- **真实 Jira Cloud：未执行**（当前未配置凭据/专用沙箱）；Server/DC 必须按目标版本单独验收，不能套用 Cloud v3/ADF 的结果。
- GitLab/GitHub/Gerrit 集成、全部工具的审批/audit 覆盖、全量 IPC 能力矩阵不属于本次已验证项。

_契约更新：2026-09-11，TODO-P1-04。_
