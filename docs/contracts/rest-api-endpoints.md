# 外部 REST 端点清单（v1 产品契约）

> 客户端 v1 对外部系统的 REST 调用只包含 Jira：Cloud `/rest/api/3`，Server/Data Center 只读 `/rest/api/2`。每条端点含用途、认证、关键字段与错误处理；MCP 通道之外的 Jira 兜底实现以此为准。普通 Git 分支推送不是 REST 能力，见主设计 §12.3。
>
> 状态：v1 实现基线　关联：主设计 §8/§9.2/§12.3/§13、UI 分册 §5.2/§5.3、IPC 契约 §5.3、ADR-018
>
> 产品范围校准（2026-09-15，TODO-P3-05）：源码只有 Jira REST 与平台无关的普通分支推送；不存在 GitLab/GitHub REST 或 Gerrit 评审提交实现。因此 v1 不再把这些平台能力列为 planned 目标，未来重新引入必须先满足 ADR-018 的产品与验收门槛。

---

## 1. 总则

| 约定     | 规则                                                                                                                                                                                                                                |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 认证     | `JiraRestClient` 支持 Bearer 和 Basic email:API-token；配置 `jira.auth={type:"basic",email:"..."}` 可在 app-main 使用 Cloud API token，secret 仍从 vault 的 `jira-pat` 读取。默认 Bearer 保留既有集成；MCP fallback 明确为 Bearer。 |
| 分页     | Cloud `/search/jql` 使用 nextPageToken/isLast；total 仅为下界，只有 totalExact=true 才精确。兼容 startAt 有 5000 条预算，不适合深分页。项目/评论/用户使用 startAt/maxResults。                                                      |
| 传输安全 | HTTPS 必须；仅标准 loopback（localhost、127/8、::1）允许 HTTP，且在 token 读取前校验。                                                                                                                                              |
| 超时     | 默认单请求 60s、附件流 180s；AbortSignal 覆盖 token 获取、headers、body、退避。transition 具有共享总 deadline。                                                                                                                     |
| 审计     | 不在错误中回显远端 body、token 或请求 URL；统一逐 REST 调用审计仍 planned。业务走单审批/审计保留在上层。                                                                                                                            |
| 写入     | 所有写请求禁止通用重试。显式 idempotencyKey 要求持久化目录，先写 pending 回执，再发送；完成结果复用，未确认/损坏回执拒绝重放。不是 Jira 服务端幂等保证。                                                                            |
| 兜底关系 | 本清单仅为 Jira MCP 通道能力兜底；主流程两种 Jira REST 构造共用 agent-home/jira-effects 持久化目录。                                                                                                                                |
| v1 范围  | 不包含 GitLab/GitHub REST、自动创建 MR/PR、Gerrit `refs/for/*` 或 Change-Id 管理；普通 `refs/heads/*` 分支推送由 Git 运行时负责。                                                                                                   |

---

### Jira 部署选择与 Server 读取边界（2026-09-11）

生产 REST 构造默认 `deployment=auto`：先读取同实例 `/rest/api/2/serverInfo`，仅接受明确的 Cloud/Server/Data Center 类型；主配置可显式指定 `jira.deployment=cloud|server|auto`。独立 Jira client 包默认 Cloud，避免改变已声明的 Cloud 调用契约。

Server 读取使用 v2 工单/评论/transitions/status 与附件元数据，搜索使用 `/rest/api/2/search` 的 startAt/total，而不是 Cloud `/search/jql` 游标。附件读取 `/rest/api/2/attachment/{id}` 后，只允许同源、同实例且绑定该附件 id 的下载路径；保留字节上限、超时和取消。Server 写操作及尚未验收的 create-meta 读取明确拒绝，不发送 Cloud ADF，也不将登录页 302 当作可重试的普通失败。

本次故障的实际只读证据：目标返回 `deploymentType=Server, version=8.20.3`；相同认证访问 v2 工单接口为 200，访问 v3 为 302/login.jsp。该证据不等于其他 Server/DC 版本或写操作已验收；下文的写入表仍为 Cloud 契约。

## 2. Jira REST（基础路径 /rest/api/3）

### 2.1 查询与详情

| 端点                     | 方法 | 参数/字段                                                                                                  | 用途                                      |
| ------------------------ | ---- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| /issue/{key}             | GET  | 指定 fields，status.id/name、description/environment ADF；可显式传 textareaFieldIds 读取多行 customfield_N | getIssue；同时保留可读文本与原始 ADF      |
| /search/jql              | GET  | jql、maxResults≤50、nextPageToken、fields                                                                  | 增强搜索；不再调用 deprecated /search     |
| /issue/{key}/comment     | GET  | startAt、maxResults≤100                                                                                    | listComments；body 文本和 bodyAdf         |
| /issue/{key}/transitions | GET  | expand=transitions.fields                                                                                  | 读取 target to.id、required===true 的字段 |

[M3 受控写](jira-fix-controlled-writes.md)只访问策略固定的 Cloud 站点，不走 MCP 兜底。预检用独立的 `jira-fix-write-token` 调用 `GET /myself` 核对 `accountId`，以及 `GET /mypermissions?issueKey=…&permissions=…` 核对该工单的评论或流转权限。评论通过 `GET /issue/{key}/comment/{id}` 核对 ID、作者和原始 ADF；如 POST 响应丢失，先在完整的有界评论列表中定位唯一匹配。以上读取均不会重发 POST。

### 2.2 附件

| 端点                                    | 方法 | 约束                                                                               | 用途                                 |
| --------------------------------------- | ---- | ---------------------------------------------------------------------------------- | ------------------------------------ |
| /issue/{key}?fields=attachment          | GET  | id/filename/size/mimeType/created                                                  | 附件元数据                           |
| /attachment/content/{id}?redirect=false | GET  | 全文件仅接受 200；默认最大 2 GiB，实际流字节计数、timeout/cancel；无条件跳转被拒绝 | downloadAttachmentStream，供日志落盘 |

兼容 `downloadAttachment()` 的内存缓冲 API 限制为最多 64 MiB。图片额外限制 10 MiB、同源允许路径、MIME 和魔数校验。Content-Length 不能代替实际字节限制；开始消费后不重试。调用方自行传低于默认值的预算。app-main 下载器还保留落盘/aria2 自身的大小和源校验。

### 2.3 写操作（业务门禁由上层执行）

| 端点                      | 方法 | 请求体                                                                                                  | 去重/结果                                                                  |
| ------------------------- | ---- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| /issue/{key}/comment      | POST | `{body: ADF}`                                                                                           | addComment 返回 commentId；支持显式幂等键                                  |
| /issue/{key}/comment/{id} | PUT  | `{body: ADF}`                                                                                           | updateComment 校验返回 ID                                                  |
| /issue/{key}              | PUT  | `{fields:{description,environment,customfield_N}}`                                                      | 多行值转 ADF，可 null 清空                                                 |
| /issue/{key}/transitions  | POST | `{transition:{id},fields:{resolution:{name},fixVersions:[{name}]},update:{comment:[{add:{body:ADF}}]}}` | 单次 POST 后轮询精确 target status.id；耗尽返回 E_TIMEOUT/未确认           |
| /issue                    | POST | `{fields:{project:{key},issuetype:{name},summary,description,environment,...}}`                         | createIssue；description/environment/textareaFields 转 ADF，单行仍是字符串 |
| /issueLink                | POST | `{type:{name},inwardIssue:{key},outwardIssue:{key}}`                                                    | linkIssue；不盲重试                                                        |

- `approvalId` 的授权由 JiraWorkflowService/任务层负责，REST client 不是独立审批边界。
- 审批前拒绝未知必填字段；目前只支持 resolution/comment/fixVersions，缺少已知必填值同样拒绝，不消耗 G4 凭证。
- 任务 abort 向 N16 传递 AbortSignal；POST 后取消保留未知副作用回执，不把取消吞成 DONE。pause 仍采用当前节点完成后暂停的语义。
- transition 缺少目标状态 ID、当前状态未知或同状态流转时拒绝写入。204 只表示 POST 接受，不表示已到达目标状态。
- 响应丢失不因“当前状态看似匹配”而自动认定本次写入成功；pending 回执阻止重复发送，需独立可归因的远端凭据或人工核验。不能用本地 key 宣称服务端 exactly-once。
- 底层 client 未传 key 时不按 body 自动去重，避免吞掉用户有意重复的评论；生产 workflow/独立写 IPC 必须传稳定 key（走单可从审批 ID 派生）。DuplicatePanel 为未确认意图持久化 key，失败/重启后复用，确认成功才清除；不允许每次调用随机换 key。持久化目录必须保留，删除回执或更换 key 不在至多一次保障内。

### 2.4 元数据

| 端点                                                 | 方法 | 用途                                                               |
| ---------------------------------------------------- | ---- | ------------------------------------------------------------------ |
| /project/search                                      | GET  | listProjects；使用替代端点，不调用 deprecated /project             |
| /project/{idOrKey}                                   | GET  | getProject                                                         |
| /status                                              | GET  | listStatuses，返回数组，无分页                                     |
| /user/search?query=                                  | GET  | searchUsers；只搜索首 1000 用户范围，非全组织导出                  |
| /issue/createmeta/{project}/issuetypes               | GET  | 项目可创建类型，分页                                               |
| /issue/createmeta/{project}/issuetypes/{issueTypeId} | GET  | 类型字段 required/allowedValues，分页；替代旧 aggregate createmeta |

---

## 3. v1 不包含代码托管平台 API

2026-09-15 的源码审计结果：

- `packages/jira-client/src/client.ts` 与 `transport.ts` 是仓库中唯一的外部 REST 客户端实现。
- `packages/app-main/src/repair-runtime.ts` 只执行平台无关的 `git push <remote> HEAD:refs/heads/<branch>`，并通过 `git ls-remote --heads` 回读同一 commit。
- 源码中没有 GitLab `/api/v4`、GitHub Pull Requests API、Gerrit `refs/for/*`、Change-Id 注入或对应客户端/测试。

因此以下能力从 v1 产品目标中移除，而不是以文档清单、空适配器或 mock 伪装为已规划实现：

- GitLab 项目查询、比较、自动创建 Merge Request。
- GitHub 自动创建或查询 Pull Request。
- Gerrit 评审推送、Change-Id 管理与变更查询。

v1 只承诺 Jira REST 和经 G3 审批的普通 Git 分支推送。远端可以由任意兼容 Git 的服务托管，但 Workflow 不识别平台类型，也不调用平台专属 API。决策见 [ADR-018](../adr/0018-v1-code-hosting-integration-scope.md)。

### 3.1 未来重新引入门槛

任何代码托管平台集成都必须作为新的显式产品增量立项，并同时满足以下门槛；缺一项不得加入端点清单或里程碑：

| 门槛     | 必须明确并验证的内容                                                                                                                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 认证     | 为目标平台选择最小权限的正式认证方式与 scope；凭据只经 Vault 获取，日志、错误、审计和诊断包均验证脱敏；权限撤销、过期与组织策略拒绝有明确错误语义。Gerrit 还必须定义 SSH/HTTP 凭据和 Change-Id hook 的可信来源。 |
| 分页     | 按目标平台当时的官方 API 定义实现游标、链接或偏移分页；覆盖多页、空页、并发变更、速率限制和取消，不把首屏结果当全集。                                                                                            |
| 幂等     | MR/PR 创建必须有持久化 operation key、请求前后按 head/base 查询与未知结果对账，禁止对写请求做通用重试；Gerrit 必须以唯一 Change-Id 和远端回读证明不会重复创建评审。                                              |
| 真实测试 | 每个平台使用隔离沙箱和真实凭据执行认证、至少两页数据、创建、未知结果恢复、重复调用、权限不足、限流及清理测试；mock/本地 HTTP 契约只能作为补充，不能替代真实平台验收。                                            |
| 产品契约 | 先补充配置 Schema、审批/审计、UI 状态、错误模型、支持矩阵和回滚策略，并用新的 accepted ADR 更新 v1 之后的里程碑。                                                                                                |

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
| fields.description（ADF）                          | descriptionMd                 | ADF → 可读文本，同时保留结构；非法 ADF 拒绝     |
| fields.environment / customfield_N                 | environment                   | environment 或显式 textareaFieldIds 读取        |
| fields.attachment[]                                | attachments[]                 | id/filename/size/mimeType/created               |
| fields.comment.comments[]                          | comments[]                    | author.displayName/created/body（ADF→Markdown） |

---

## 7. 错误与重试策略

| 响应                                   | 映射                   | 策略                                                                                         |
| -------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------- |
| 401/403 或 HTML 登录页                 | E_AUTH                 | 不重试，不回显远端内容                                                                       |
| 404                                    | E_NOT_FOUND            | 不重试                                                                                       |
| 409                                    | E_CONFLICT             | 不重试写入，也不重新发送 transition                                                          |
| 429                                    | E_SERVER，retryAfterMs | 仅 GET 可重试；尊重秒数或 HTTP 日期 Retry-After 下限，若超出总 deadline 直接超时而非提前发送 |
| 502/503/504；带 Retry-After 的其他 5xx | E_SERVER               | 仅 GET 在总 deadline 内有限退避，默认最多重试 3 次                                           |
| 网络失败                               | E_SERVER               | 仅未开始消费的 GET 可重试；写入结果可能未知                                                  |
| 超时/用户取消                          | E_TIMEOUT / E_ABORTED  | 取消 token 等待、网络读取、退避；无写入重放                                                  |
| 幂等回执冲突/损坏/pending              | E_CONFLICT             | 阻断写入，保留不确定状态                                                                     |

JiraHttpError 继承 TypedError，带 retryable/status/retryAfterMs/ambiguous 元数据；写入不使用未获官方保证的 Idempotency-Key header。

---

## 8. 验收边界

- 本地 HTTP server 测试覆盖 ADF、精确状态轮询、取消、超时、429、附件实际字节和持久化幂等回执。
- 真正远端验证入口：`packages/jira-client/test/cloud-live.test.ts`；说明见 `packages/jira-client/CLOUD-CONTRACT.md`。默认跳过，写测试还需单独授权。
- **真实 Jira Cloud：未执行**（当前未配置凭据/专用沙箱）；Server/DC 必须按目标版本单独验收，不能套用 Cloud v3/ADF 的结果。
- GitLab/GitHub/Gerrit 平台集成已按 ADR-018 移出 v1，不属于待验证目标；全部工具的审批/audit 覆盖与全量 IPC 能力矩阵仍不属于本次已验证项。

_契约更新：2026-09-15，TODO-P3-05；Jira 实现基线沿用 2026-09-11 的 TODO-P1-04 校准。_
