# 分析流程完整状态流程图

> 版本：v2（源码核对：2026-10-29；基线 `51400f7`）
>
> 适用范围：现有 `TaskRunner` 的 16 个流程节点、门禁、人工/自动执行、暂停/恢复/中止、失败重试和断点持久化。任务自动化相关 GUI 在当前工作区仍有未提交改动，不据此声称已随安装包发布或完成验收。

这是**当前固定工单流水线**的说明，不是[平台目标架构](workflow-platform-architecture.md)的通用图引擎。Application Skill Run 有独立的队列、回执和恢复规则，不能与此处的任务相位混用；跨入口功能顺序见[项目功能流程](project-functional-flows.md)。

## 1. 状态模型

分析流程由三个正交维度组成：

| 维度                  | 状态                                                                                                                                                                                                                            | 说明                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 流程相位 `TaskPhase`  | `QUERYING`、`FETCHED`、`LOGS_DOWNLOADED`、`ANALYZING`、`ROUTING`、`LOCATING`、`PLAN_READY`、`REVIEWING`、`FIXING`、`FIXED`、`COMMITTED`、`PUSHED`、`RESOLVED_LOCAL`、`VERIFYING`、`VERIFIED`、`TRANSITIONING`、`DONE`、`FAILED` | 描述任务走到了哪个业务阶段                               |
| 控制状态 `TaskStatus` | `RUNNING`、`PAUSED`、`ABORTED`                                                                                                                                                                                                  | 描述任务是否正在执行、被用户暂停或已中止                 |
| 调度状态 `QueueState` | `QUEUED`、`RUNNING`、`PAUSED_BY_USER`、`WAITING_LOCK`                                                                                                                                                                           | 描述任务是否等待并发槽、正在运行、被用户暂停或等待仓库锁 |

门禁也是流程检查点的一部分；默认由人工决定，符合逐任务自动授权时可由自动策略批准：

- 日志决策：`LOG_DOWNLOAD_DECISION`、`LOG_DOWNLOAD_CONFIRMATION`、`LOG_DOWNLOAD`、`LOG_ANALYSIS`
- 路由决策：`ROUTE_CONFIRM`
- 源码决策：`SOURCE_CONFIG`、`SOURCE_SELECT`、`SOURCE_LOCATE_CONFIRM`
- 修复与提交：`G1`、`G2`、`G3`
- 验证与走单：`VERIFY`、`G4`

人工处理经 `task.approve` 校验当前 `approvalId` 和节点参数。部分操作重跑当前节点，部分推进到下一节点；G1 反馈会留在方案检查点。`VERIFY` 是独立验证决定，不是带 TTL 的 GateManager 凭证；其余门禁恢复时不得延长原审批有效期。等待 `pending` 不等于 `TaskStatus.PAUSED`。

**相位名不等于副作用已完成。** N10 进入 `COMMITTED` 时仍在等 G2；真正 commit 在 N11，完成后的旧相位叫 `PUSHED`。N12 进入 `RESOLVED_LOCAL` 时仍在等 G3；真正 push 在 N13。是否已经写入必须看执行回执、审计及必要的外部回查，不能仅看这些历史命名。

## 2. 完整主流程图

```mermaid
flowchart TD
    START([开始]) --> CREATE[N0 创建任务<br/>task.create / task.queue]
    CREATE --> Q{调度状态}
    Q -->|并发槽可用| RUN[RUNNING<br/>进入 Pipeline]
    Q -->|并发槽已满| QUEUED[QUEUED<br/>FIFO 等待]
    QUEUED -->|调度器放行| RUN
    QUEUED -->|用户暂停| PAUSED[PAUSED_BY_USER / PAUSED]
    PAUSED -->|用户继续执行| QUEUED

    RUN --> N1[N1 拉取工单<br/>QUERYING → FETCHED]
    N1 --> N2[N2 下载日志<br/>当前相位 FETCHED]

    N2 --> LSCAN[扫描描述中的云盘/ZIP 链接及 Jira 附件压缩包]
    LSCAN --> LD{人工确认是否下载日志<br/>LOG_DOWNLOAD_DECISION}
    LD -->|不需要日志| N2_SKIP[记录 skip<br/>不下载日志]
    N2_SKIP --> N3[N3 日志分析或跳过<br/>LOGS_DOWNLOADED 或 FETCHED → ANALYZING]
    LD -->|下载日志并分析| AUTO_DL{能否自动下载}
    AUTO_DL -->|REST + 精确日志附件清单| INVENTORY{清单和大小仍与授权一致?}
    INVENTORY -->|变化| LD
    INVENTORY -->|一致| LARGE{需要大附件二次确认?}
    LARGE -->|需要且尚未确认| LDC[LOG_DOWNLOAD_CONFIRMATION<br/>确认精确清单或跳过]
    LDC -->|确认下载| N2_AUTO[log-download-agent<br/>先列举再按附件 ID 一次下载]
    LDC -->|跳过| N2_SKIP
    LARGE -->|不需要或已确认| N2_AUTO
    AUTO_DL -->|未配置 REST 或没有日志附件| LDM[人工处理日志下载<br/>LOG_DOWNLOAD]
    LDM -->|已手动下载，继续| CHECK_LOG{下载目录存在可分析文件?}
    CHECK_LOG -->|是| N3
    CHECK_LOG -->|否| LDM_ERR[提示未找到 .log/.txt/.gz<br/>停留当前人工节点]
    LDM_ERR --> LDM
    LDM -->|不需要日志| N3
    LDM -->|显式重试 Agent| LD
    N2_AUTO --> RECEIPT{宿主确认回执及私有日志产物?}
    RECEIPT -->|成功| N3
    RECEIPT -->|不完整或需人工| LDM
    RECEIPT -->|清单或授权变化| LD

    N3 --> HAS_LOG{存在日志文件?}
    HAS_LOG -->|否| N4[N4 路由<br/>ANALYZING → ROUTING]
    HAS_LOG -->|是| LA{人工确认是否分析日志<br/>LOG_ANALYSIS}
    LA -->|分析日志| LOG_ANALYZE[执行日志分析]
    LA -->|不分析日志| LOG_SKIP[根据测试步骤/描述推测原因]
    LOG_ANALYZE --> N4
    LOG_SKIP --> N4

    N4 --> RC{ROUTE_CONFIRM<br/>确认路由或人工改派}
    RC -->|确认有效 Agent| N5[N5 源码定位<br/>当前相位 ROUTING]
    N5 --> SRC{源码配置检查}
    SRC -->|没有可用源码| SC[SOURCE_CONFIG<br/>提示配置源码]
    SC -->|配置源码后重新检测| N5
    SRC -->|配置多个源码| SS[SOURCE_SELECT<br/>人工选择对应源码]
    SS -->|选择源码后重新定位| N5
    SRC -->|源码已定位| SCF[SOURCE_LOCATE_CONFIRM<br/>人工确认定位结果]
    SCF -->|定位合理，继续| N6[N6 生成修复方案<br/>LOCATING → PLAN_READY]

    N6 --> G1{G1 修复方案人工处理}
    G1 -->|提交反馈| G1_REV[生成下一轮方案<br/>保留多轮对话记录]
    G1_REV --> G1
    G1 -->|已处理，继续下一步| N7[N7 进入修复<br/>PLAN_READY → REVIEWING]
    G1 -->|驳回| FAILED[FAILED<br/>审批驳回或节点失败]

    N7 --> N8[N8 应用修复<br/>REVIEWING → FIXING]
    N8 --> N9[N9 修复完成<br/>FIXING → FIXED]
    N9 --> N10[N10 确认提交<br/>FIXED → COMMITTED]
    N10 --> G2{G2 确认提交人工处理}
    G2 -->|已处理，继续下一步| N11[N11 提交<br/>COMMITTED → PUSHED]
    G2 -->|驳回| FAILED

    N11 --> N12[N12 确认推送<br/>PUSHED → RESOLVED_LOCAL]
    N12 --> G3{G3 确认推送人工处理}
    G3 -->|已处理，继续下一步| N13[N13 真实 Git push<br/>RESOLVED_LOCAL → VERIFYING]
    G3 -->|驳回| FAILED

    N13 --> N14[N14 执行配置的验证命令<br/>通过后 VERIFIED 并等待 VERIFY]
    N14 -->|命令失败| FAILED
    N14 --> VERIFY{VERIFY 验证人工处理}
    VERIFY -->|验证通过| N15[N15 走单确认<br/>VERIFIED → TRANSITIONING]
    VERIFY -->|验证不通过| REANALYZE[回退到 ANALYZING<br/>重新路由/定位/生成方案]
    REANALYZE --> N4

    N15 --> G4{G4 走单人工处理}
    G4 -->|选择有效流转并继续| N16[N16 同步走单<br/>TRANSITIONING → DONE]
    G4 -->|驳回| FAILED
    N16 --> DONE([DONE 完成])

    RUN -.节点异常且无安全重试声明.-> FAILED
    FAILED -->|显式重试并通过恢复校验| RETRY[无副作用记录则回 N1<br/>已有记录则从检查点对账]
    RETRY --> Q

    RUN -.用户暂停.-> PAUSED
    RUN -.用户中止并等待在途节点结算.-> ABORTED[ABORTED<br/>不可 resume，可受控 retry]
    ABORTED -->|显式重试并通过恢复校验| RETRY

    classDef human fill:#fff3cd,stroke:#d39e00,color:#5f4500;
    classDef phase fill:#e8f1ff,stroke:#4a78c2,color:#17365d;
    classDef terminal fill:#e8f5e9,stroke:#43a047,color:#1b5e20;
    classDef failed fill:#ffebee,stroke:#d32f2f,color:#7f0000;
    class LD,LDC,LDM,LA,RC,SC,SS,SCF,G1,G2,G3,VERIFY,G4 human;
    class N1,N2,N3,N4,N5,N6,N7,N8,N9,N10,N11,N12,N13,N14,N15,N16 phase;
    class DONE terminal;
    class FAILED,ABORTED failed;
```

## 3. 流程相位迁移图

下面保留 `TaskFSM` 的相位图，并区分**当前节点实际触发**与“FSM 允许但当前主链不主动使用”的回退。门禁未必推进相位：N2 的下载决策仍在 `FETCHED`，N4 等待路由确认则已是 `ROUTING`。

```mermaid
stateDiagram-v2
    [*] --> QUERYING : N0 创建并开始

    QUERYING --> FETCHED : N1 拉取工单成功
    QUERYING --> FAILED : N1 失败

    FETCHED --> LOGS_DOWNLOADED : N2 下载/跳过日志
    FETCHED --> ANALYZING : N2 人工处理后 N3 分析或跳过
    FETCHED --> FAILED : N2 失败

    LOGS_DOWNLOADED --> ANALYZING : N3 分析/跳过日志
    LOGS_DOWNLOADED --> FAILED : N3 失败

    ANALYZING --> ROUTING : N4 路由完成，等待 ROUTE_CONFIRM
    ANALYZING --> FAILED : N4 失败
    ROUTING --> LOCATING : N5 源码定位完成
    ROUTING --> FAILED : N5 失败
    LOCATING --> PLAN_READY : N6 生成方案并等待 G1
    LOCATING --> FAILED : N6 失败

    PLAN_READY --> REVIEWING : G1 批准后执行 N7
    PLAN_READY --> PLAN_READY : G1 提交反馈，重新生成方案
    PLAN_READY --> FAILED : G1 驳回
    PLAN_READY --> FAILED : N7 失败

    REVIEWING --> FIXING : N8 应用修复
    REVIEWING --> ROUTING : 仅 FSM 允许，非当前主链操作
    REVIEWING --> FAILED : N8 失败
    FIXING --> FIXED : N9 修复完成
    FIXING --> ANALYZING : 仅 FSM 允许，非当前主链操作
    FIXING --> FAILED : N9 失败

    FIXED --> COMMITTED : N10 请求 G2，尚未 commit
    FIXED --> FAILED : N10 失败
    COMMITTED --> PUSHED : G2 批准后 N11 真实 commit
    COMMITTED --> FAILED : G2 驳回或 N11 失败
    PUSHED --> RESOLVED_LOCAL : N12 请求 G3，尚未 push
    PUSHED --> FAILED : N12 失败
    RESOLVED_LOCAL --> VERIFYING : G3 批准后 N13 真实 push
    RESOLVED_LOCAL --> FAILED : G3 驳回或 N13 失败

    VERIFYING --> VERIFIED : N14 验证命令通过，等待 VERIFY
    VERIFYING --> ANALYZING : 仅 FSM 允许，非 VERIFY 驳回相位
    VERIFYING --> FAILED : N14 失败
    VERIFIED --> TRANSITIONING : N15 进入走单并等待 G4
    VERIFIED --> FAILED : N15 失败
    TRANSITIONING --> DONE : G4 确认并同步走单
    TRANSITIONING --> VERIFIED : 仅 FSM 允许，非当前主链操作
    TRANSITIONING --> FAILED : G4 驳回或 N16 失败

    FAILED --> QUERYING : 无副作用记录时显式重试
    DONE --> [*]
```

`VERIFY` 驳回在 `TaskRunner.applyDecision()` 中显式把 `VERIFIED` 检查点置回 `ANALYZING`、节点索引置为 3（N4），并增加 `effectAttempt`，不是一次 `TaskFSM.transition()`。存在副作用时的 `retry()` 也直接恢复原节点检查点；这两条受控路径不能由上面的线性 FSM 图推导成任意跳转权限。

## 4. 人工门禁与继续条件

| 检查点                      | 所在节点/相位                       | 继续操作                                                                         | 必填条件                                                                             | 失败/回退行为                                              |
| --------------------------- | ----------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `LOG_DOWNLOAD_DECISION`     | N2 / `FETCHED`                      | 展示描述云盘分享、ZIP 直链和附件压缩包；下载日志并分析，或不需要日志直接源码定位 | 必须明确选择 `download` 或 `skip`                                                    | 未选择不能通过；云盘/压缩包需人工下载并解压                |
| `LOG_DOWNLOAD_CONFIRMATION` | N2 / `FETCHED`                      | 确认大附件的精确清单，或跳过日志                                                 | 清单、大小及审批绑定仍一致                                                           | 超阈值不能由自动策略批准；变化后重新确认                   |
| `LOG_DOWNLOAD`              | N2 / `FETCHED`                      | 手动提供日志、确认 Agent 已下载的产物、跳过；允许时显式重试 Agent                | 手动目录有 `.log`、`.txt`、`.gz`，或私有产物校验通过                                 | Agent 重试先清理该轮私有状态并重新请求下载授权，不盲目重放 |
| `LOG_ANALYSIS`              | N3 / `LOGS_DOWNLOADED` 或 `FETCHED` | 已处理，继续下一步，或不分析日志直接源码定位                                     | 必须明确选择 `analyze` 或 `skip`                                                     | 未选择不能通过                                             |
| `ROUTE_CONFIRM`             | N4 / `ROUTING`                      | 确认路由，或 `task.overrideRoute` 后继续                                         | 当前路由代次及有效、已启用的 Agent                                                   | 不接受简单 reject；改派和批准均受当前检查点约束            |
| `SOURCE_CONFIG`             | N5 / `ROUTING`                      | 配置源码，或配置完成后重新检测                                                   | 必须存在有效源码目录                                                                 | 重新检测仍无源码时继续停留                                 |
| `SOURCE_SELECT`             | N5 / `ROUTING`                      | 选择源码后重新执行定位                                                           | 必须选择有效且存在的源码目录                                                         | 未选择或路径无效不能通过                                   |
| `SOURCE_LOCATE_CONFIRM`     | N5 / `LOCATING`                     | 检查候选文件、行号和分析依据，确认后生成修复方案                                 | 人工点击“定位合理，继续生成修复方案”                                                 | 只能暂停人工处理，不能直接进入 N6                          |
| `G1`                        | N6 / `PLAN_READY`                   | 已处理，继续下一步；也可提交反馈重新生成方案                                     | 多轮反馈必须填写非空内容                                                             | 驳回进入 `FAILED`                                          |
| `G2`                        | N10 / `COMMITTED`                   | 批准精确 diff，进入 N11 commit                                                   | 绑定任务、仓库、工作区、基线、分支、文件和 patch hash；自动模式先验证且 diff 不变    | 驳回进入 `FAILED`；审批不能代替实际 commit                 |
| `G3`                        | N12 / `RESOLVED_LOCAL`              | 批准精确目标，进入 N13 push                                                      | 真实 commit hash、持久化 remote URL、remote、branch                                  | 驳回进入 `FAILED`；审批不能代替实际 push                   |
| `VERIFY`                    | N14 / `VERIFIED`                    | 验证通过，或人工拒绝后重新分析                                                   | 配置的验证命令已经通过，再检查 diff 与运行结果                                       | 拒绝回 N4；命令失败本身进入 `FAILED`，不是自动返工         |
| `G4`                        | N15 / `TRANSITIONING`               | 批准 Jira 流转参数，进入 N16                                                     | 当前可达 `transitionId`；仅支持必填字段 resolution/comment/fixVersions；绑定精确参数 | 真实验证、commit、对应 push 缺一不可；驳回进入 `FAILED`    |

暂停可以保留人工处理现场，但暂停期间不能审批续跑：先 `task.resume` 恢复可处理状态，再决定当前 `pending`。恢复不代替审批。CLI/MCP 的任务控制需要 `control`，人工审批需要独立 `approve`；自动创建还需要 `automatic` 和逐任务策略，不能通过入口参数自封授权。

N2 的 `log-download-agent` 只可调用 `jira.listLogAttachments`、`jira.downloadLogs`，先列举再按允许的附件 ID 下载一次。宿主在实际 I/O 前复核下载决定、当前任务代次、取消/暂停状态、附件清单和大小、二次确认及预算；模型文字“已下载”不构成完成。它不是 Application Skill `jira-log-downloader`：后者通过独立 Skill activation 和宿主原生下载路由执行，不会替代 N2 的门禁。

## 5. 暂停、恢复、中止与重试

```mermaid
stateDiagram-v2
    [*] --> QUEUED : 创建/批量入队
    QUEUED --> RUNNING : 并发槽可用，调度器放行
    RUNNING --> QUEUED : 进入队列或审批后等待调度
    RUNNING --> WAITING_LOCK : N8 至 N13 等待仓库锁
    WAITING_LOCK --> RUNNING : 获得锁与并发槽
    RUNNING --> PAUSED_BY_USER : 暂停请求在节点边界结算
    PAUSED_BY_USER --> QUEUED : 用户点击继续执行
    RUNNING --> FAILED : 节点失败
    FAILED --> QUEUED : 显式重试，按副作用记录选检查点
    RUNNING --> ABORTED : 中止请求和在途执行结算
    PAUSED_BY_USER --> ABORTED : 用户中止
    ABORTED --> QUEUED : 显式重试，通过恢复校验
    DONE --> [*]
```

说明：

此图为了展示控制路径合并了相位与调度状态，不是一套可替代三个正交维度的新枚举。

1. `Pipeline` 只有节点显式声明 `retrySafe` 才可自动重试；当前 N1-N16 没有该声明，N11/N13/N16 还显式设置 `retries: 0`。不是“所有自动节点失败后重试一次”。
2. `FAILED` 或 `ABORTED` 可显式 `task.retry`，但在途节点必须先结算、恢复预检必须通过。无本轮副作用记录时才重新从 `QUERYING`/N1 开始，并清除旧 runtime thread、旧审批和路由代次状态；自动执行授权不会继承。
3. 已存在本轮副作用记录时，重试恢复 `pending` effect 或节点检查点。`repair-patch`、`commit`、`push`、`jira-transition` 通过 `TaskEffects` 先持久化一次发送许可；已完成返回原回执，未完成只允许回查。参数变化、结果未知或无可信回查结果均阻止重发，不能用 retry/resume/重新审批绕过。
4. `ABORTED` 不可直接 resume 或审批；受控 retry 与继续中止前节点不是同一语义。`DONE` 不接受控制。恢复被标为 `manual_required` 时不再接受续跑或重试，需人工核对保留现场后新建任务；新任务不代表已经回滚或可以重复外部写入。
5. 暂停请求不是即时停止：在途节点未结算前仍占槽；中止会发出取消信号并等待执行结算，不能撤回已完成的 commit、push 或 Jira 写入。
6. 等待门禁且节点已结算时不占执行槽，但 N8-N13 的仓库锁可跨 G2/G3 等待保留。队列按持久化顺序调度，并结合并发限制、同仓库写锁和显式队列调整；暂停/终止等释放锁也要等在途执行结束。

## 6. 断点保存、重启恢复与记录流

```mermaid
flowchart LR
    EVENT[节点/状态/人工操作事件] --> AUDIT[audit_event<br/>只增不改审计表]
    CHECKPOINT[流程检查点] --> SESSION[task_session<br/>phase/status/queue_state/node_index]
    CHECKPOINT --> OUTPUT[output_json<br/>中间结果]
    CHECKPOINT --> PENDING[pending_json<br/>门禁、绑定与原有效期]
    WRITE[外部写入前] --> EFFECT[task_effect<br/>发送许可、精确请求、回执]

    RESTART([主进程重启]) --> RESTORE[读取 task_session]
    RESTORE --> AUTH[撤销跨重启自动授权<br/>原自动任务转人工暂停]
    AUTH --> PREFLIGHT{检查点与现场预检}
    PREFLIGHT -->|通过且有 pending| LIVE[恢复原门禁<br/>有效期不延长]
    PREFLIGHT -->|通过且未结束| RESUMABLE[恢复可继续或排队检查点<br/>不是无条件重放节点]
    PREFLIGHT -->|结果未知或身份不一致| BLOCKED[manual_required<br/>保留现场并阻止续跑]
    AUTH -->|DONE 历史| READONLY[只读历史任务]
    AUTH -->|FAILED 或 ABORTED| RETRYABLE[保留终态<br/>仅允许受控显式重试]

    ENTER([进入分析流程页]) --> GET[task.get<br/>读取当前状态]
    ENTER --> RECORDS[task.records<br/>读取审计记录]
    AUDIT --> RECORDS
    RECORDS --> STREAM[恢复记录流并继续接收实时事件]
```

持久化字段：

- `task_session.phase`：当前流程相位。
- `task_session.queue_state`：队列/控制状态；中止保存为 `ABORTED`，避免恢复成普通暂停。
- `task_session.node_index`：下一个待执行节点索引。
- `task_session.output_json`：工单、日志证据、源码、Agent、修复方案、提交和走单结果。
- `task_session.pending_json`：当前门禁、审批绑定、原创建/到期时间和表单 payload。
- `task_effect`：按任务、修复轮次和动作保存的发送许可、请求、检查点及结果；不是一次失败后重新发送的许可。
- `audit_event`：节点开始/完成、状态变化、等待人工、人工审批、日志决策、源码选择等不可变记录。

恢复预检是只读核对，包括源码/隔离工作区身份、diff/HEAD、remote、commit/push 回查和需要时的 Jira 状态；不能确认则阻止续跑。N2 私有日志产物还需单独校验，未完成的日志 Agent 不会因恢复而盲目重下载。旧任务缺少副作用协议时不能被当成新协议安全续跑。

流程页通过 `task.get`、`task.records` 恢复当前状态与历史。owner GUI 可追加实时事件；附着 GUI、CLI/MCP 应以可查询状态/记录为准，不假设已经实现跨进程 push 广播。恢复审计记录不代表在途业务已经成功恢复。

## 7. 终态定义

| 终态      | 含义                               | 后续操作                                                           |
| --------- | ---------------------------------- | ------------------------------------------------------------------ |
| `DONE`    | N16 已完成 Jira 走单同步           | 进入历史归档，只读                                                 |
| `FAILED`  | 节点失败、G1-G4 驳回或其他执行错误 | 可受控重试；起点取决于副作用记录及恢复预检，不保证回 N1            |
| `ABORTED` | 用户中止请求已结算                 | 不可 resume/审批；可受控显式 retry，不继承自动授权或重复发送未知写 |

## 8. 人工与自动模式

默认 `task.create` 为人工模式；`task.queue` 的批量载荷不携带逐任务自动策略。自动任务在创建时固定仓库 ID、真实路径及设备/inode、基线 HEAD、新 `fix/` 分支、1-100 项允许文件或目录、日志 download/skip、置信度阈值、1-240 分钟有效期，以及是否允许 commit、push、指定 Jira 走单参数。创建前必须有配置的验证命令；push 需要 commit 授权及精确 `origin` 地址，不允许不同 pushurl/多目标绕过绑定。

- 可由策略批准：按日志策略处理 `LOG_DOWNLOAD_DECISION`，分析已有日志，达到阈值的路由与源码确认，范围内且含 patch 的 G1，以及满足条件的 G2/G3/VERIFY/G4。自动批准仍调用同一门禁逻辑，宿主写前再次核对权限，不是移除门禁。
- 转人工：大附件二次确认、下载 Agent 需人工处理、配置/选择源码、置信度不足、越界或无 patch、未授权提交/推送/走单、当前 transition 不可达或必填字段不满足。验证命令失败是节点失败，不等同于自动无限返工。
- N10 自动模式在 commit 前执行捕获的验证命令，并确认 diff hash 未被验证命令改变；N14 在 push 后再次验证。只授权修复而未授权后续外部写时，会在相应门禁交还人工，不会伪装整条任务完成。
- `task.takeOver` 撤销自动授权并请求暂停；通过 `task.approve` 的人工处理也会转为人工。`task.overrideRoute` 是另一路由确认操作，当前没有相同的显式授权撤销步骤，不能把改派等同接管。到期、仓库身份变化在检查点阻止自动继续，写入口再次检查；重启、重试和中止不继承原自动授权。不是跨重启自动常驻授权，也不是允许任意命令的全局开关。

## 9. 源码与验证边界

- [TaskRunner/TaskRegistry](../../packages/app-main/src/task-runner.ts)：N1-N16、门禁、调度、自动决定及恢复装配。
- [自动授权解析与仓库绑定](../../packages/app-main/src/task-automation.ts)、[执行 DTO](../../packages/shared-ipc/src/task-execution.ts)。
- [Pipeline](../../packages/task-core/src/pipeline.ts)、[TaskFSM](../../packages/task-core/src/fsm.ts)：安全重试、节点边界与相位枚举。
- [TaskEffects](../../packages/app-main/src/task-effects.ts)、[恢复预检](../../packages/app-main/src/task-recovery.ts)：已知/未知副作用与禁止重发边界。
- [日志下载 Agent](../../packages/app-main/src/log-acquisition-agent.ts)、[AgentService](../../packages/app-main/src/agent-service.ts)：日志工具与 Provider 分支。
- [外部操作权限](../../packages/app-main/src/external-operations.ts)、[任务控制设计](../design/task-pause-abort-resume.md)、[队列设计](../design/task-queue-concurrency.md)。旧设计的终态/重试表述与源码不一致时，以本次核对的实现为准，不将目标恢复协议倒写为已实现。

本图基于源码核对，不是本次重新运行真实 Jira、模型账号、Git 远端或安装包的验收记录。模型协议 fixture、受控 Provider 和本机脚本测试只能证明各自覆盖的路径，不证明真实账号、跨平台、容器或发布签名验收。
