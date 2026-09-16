# 分析流程完整状态流程图

> 版本：v1（以当前实现为准，2026-08-26）  
> 适用范围：任务中心进入“分析流程”后的任务状态、16 个流程节点、人工门禁、暂停/恢复/中止、失败重试、断点恢复与记录持久化。

## 1. 状态模型

分析流程由三个正交维度组成：

| 维度 | 状态 | 说明 |
| --- | --- | --- |
| 流程相位 `TaskPhase` | `QUERYING`、`FETCHED`、`LOGS_DOWNLOADED`、`ANALYZING`、`ROUTING`、`LOCATING`、`PLAN_READY`、`REVIEWING`、`FIXING`、`FIXED`、`COMMITTED`、`PUSHED`、`RESOLVED_LOCAL`、`VERIFYING`、`VERIFIED`、`TRANSITIONING`、`DONE`、`FAILED` | 描述任务走到了哪个业务阶段 |
| 控制状态 `TaskStatus` | `RUNNING`、`PAUSED`、`ABORTED` | 描述任务是否正在执行、被用户暂停或已中止 |
| 调度状态 `QueueState` | `QUEUED`、`RUNNING`、`PAUSED_BY_USER` | 描述任务是否等待并发槽、正在运行或被用户暂停 |

人工门禁也是流程检查点的一部分：

- 日志决策：`LOG_DOWNLOAD_DECISION`、`LOG_DOWNLOAD`、`LOG_ANALYSIS`
- 源码决策：`SOURCE_CONFIG`、`SOURCE_SELECT`、`SOURCE_LOCATE_CONFIRM`
- 修复与提交：`G1`、`G2`、`G3`
- 验证与走单：`VERIFY`、`G4`

人工处理成功后统一通过 `task.approve` 清除当前 `pending`，再从当前节点继续执行；不同节点的业务参数仍必须满足各自校验。

## 2. 完整主流程图

```mermaid
flowchart TD
    START([开始]) --> CREATE[N0 创建任务\ntask.create / task.queue]
    CREATE --> Q{调度状态}
    Q -->|并发槽可用| RUN[RUNNING\n进入 Pipeline]
    Q -->|并发槽已满| QUEUED[QUEUED\nFIFO 等待]
    QUEUED -->|调度器放行| RUN
    QUEUED -->|用户暂停| PAUSED[PAUSED_BY_USER / PAUSED]
    PAUSED -->|用户继续执行| QUEUED

    RUN --> N1[N1 拉取工单\nQUERYING → FETCHED]
    N1 --> N2[N2 下载日志\n当前相位 FETCHED]

    N2 --> LSCAN[扫描描述中的云盘/ZIP 链接及 Jira 附件压缩包]
    LSCAN --> LD{人工确认是否下载日志\nLOG_DOWNLOAD_DECISION}
    LD -->|不需要日志| N2_SKIP[记录 skip\n不下载日志]
    N2_SKIP --> N3[N3 日志分析\n无日志，直接进入源码定位]
    LD -->|下载日志并分析| AUTO_DL{能否自动下载}
    AUTO_DL -->|Jira REST + 存在日志附件| N2_AUTO[自动下载日志]
    AUTO_DL -->|未配置 REST 或没有日志附件| LDM[人工处理日志下载\nLOG_DOWNLOAD]
    LDM -->|已手动下载，继续| CHECK_LOG{下载目录存在可分析文件?}
    CHECK_LOG -->|是| N3
    CHECK_LOG -->|否| LDM_ERR[提示未找到 .log/.txt/.gz\n停留当前人工节点]
    LDM_ERR --> LDM
    LDM -->|不需要日志| N3
    N2_AUTO --> N3

    N3 --> HAS_LOG{存在日志文件?}
    HAS_LOG -->|否| N4[N4 路由\nANALYZING → ROUTING]
    HAS_LOG -->|是| LA{人工确认是否分析日志\nLOG_ANALYSIS}
    LA -->|分析日志| LOG_ANALYZE[执行日志分析]
    LA -->|不分析日志| LOG_SKIP[根据测试步骤/描述推测原因]
    LOG_ANALYZE --> N4
    LOG_SKIP --> N4

    N4 --> N5[N5 源码定位\n当前相位 ROUTING]
    N5 --> SRC{源码配置检查}
    SRC -->|没有可用源码| SC[SOURCE_CONFIG\n提示配置源码]
    SC -->|配置源码后重新检测| N5
    SRC -->|配置多个源码| SS[SOURCE_SELECT\n人工选择对应源码]
    SS -->|选择源码后重新定位| N5
    SRC -->|源码已定位| SCF[SOURCE_LOCATE_CONFIRM\n人工确认定位结果]
    SCF -->|定位合理，继续| N6[N6 生成修复方案\nLOCATING → PLAN_READY]

    N6 --> G1{G1 修复方案人工处理}
    G1 -->|提交反馈| G1_REV[生成下一轮方案\n保留多轮对话记录]
    G1_REV --> G1
    G1 -->|已处理，继续下一步| N7[N7 进入修复\nPLAN_READY → REVIEWING]
    G1 -->|驳回| FAILED[FAILED\n审批驳回或节点失败]

    N7 --> N8[N8 应用修复\nREVIEWING → FIXING]
    N8 --> N9[N9 修复完成\nFIXING → FIXED]
    N9 --> N10[N10 确认提交\nFIXED → COMMITTED]
    N10 --> G2{G2 确认提交人工处理}
    G2 -->|已处理，继续下一步| N11[N11 提交\nCOMMITTED → PUSHED]
    G2 -->|驳回| FAILED

    N11 --> N12[N12 确认推送\nPUSHED → RESOLVED_LOCAL]
    N12 --> G3{G3 确认推送人工处理}
    G3 -->|已处理，继续下一步| N13[N13 标记已解决\nRESOLVED_LOCAL → VERIFYING]
    G3 -->|驳回| FAILED

    N13 --> N14[N14 人工验证\nVERIFYING → VERIFIED]
    N14 --> VERIFY{VERIFY 验证人工处理}
    VERIFY -->|验证通过| N15[N15 走单确认\nVERIFIED → TRANSITIONING]
    VERIFY -->|验证不通过| REANALYZE[回退到 ANALYZING\n重新路由/定位/生成方案]
    REANALYZE --> N4

    N15 --> G4{G4 走单人工处理}
    G4 -->|选择有效流转并继续| N16[N16 同步走单\nTRANSITIONING → DONE]
    G4 -->|驳回| FAILED
    N16 --> DONE([DONE 完成])

    RUN -.任意执行节点异常，自动重试一次仍失败.-> FAILED
    FAILED -->|用户点击重试| RETRY[重置到 QUERYING\n重新执行]
    RETRY --> Q

    RUN -.用户暂停.-> PAUSED
    RUN -.用户中止.-> ABORTED[ABORTED\n终态，不可恢复]

    classDef human fill:#fff3cd,stroke:#d39e00,color:#5f4500;
    classDef phase fill:#e8f1ff,stroke:#4a78c2,color:#17365d;
    classDef terminal fill:#e8f5e9,stroke:#43a047,color:#1b5e20;
    classDef failed fill:#ffebee,stroke:#d32f2f,color:#7f0000;
    class LD,LDM,LA,SC,SS,G1,G2,G3,VERIFY,G4 human;
    class N1,N2,N3,N4,N5,N6,N7,N8,N9,N10,N11,N12,N13,N14,N15,N16 phase;
    class DONE terminal;
    class FAILED,ABORTED failed;
```

## 3. 流程相位迁移图

下面的状态图描述 `TaskFSM` 的合法相位迁移。人工门禁发生在对应目标相位已经写入检查点之后；例如 G1 等待时相位为 `PLAN_READY`，G2 等待时相位为 `COMMITTED`。

```mermaid
stateDiagram-v2
    [*] --> QUERYING : N0 创建并开始

    QUERYING --> FETCHED : N1 拉取工单成功
    QUERYING --> FAILED : N1 失败（重试耗尽）

    FETCHED --> LOGS_DOWNLOADED : N2 下载/跳过日志
    FETCHED --> ANALYZING : N2 直接进入分析路径
    FETCHED --> FAILED : N2 失败

    LOGS_DOWNLOADED --> ANALYZING : N3 分析/跳过日志
    LOGS_DOWNLOADED --> FAILED : N3 失败

    ANALYZING --> ROUTING : N4 路由完成
    ANALYZING --> FAILED : N4 失败
    ROUTING --> LOCATING : N5 源码定位完成
    ROUTING --> FAILED : N5 失败
    LOCATING --> PLAN_READY : N6 生成方案并等待 G1
    LOCATING --> FAILED : N6 失败

    PLAN_READY --> REVIEWING : G1 确认
    PLAN_READY --> PLAN_READY : G1 提交反馈，重新生成方案
    PLAN_READY --> FAILED : G1 驳回
    PLAN_READY --> FAILED : N7 失败

    REVIEWING --> FIXING : N8 应用修复
    REVIEWING --> ROUTING : 人工要求重新分析
    REVIEWING --> FAILED : N8 失败
    FIXING --> FIXED : N9 修复完成
    FIXING --> ANALYZING : 人工要求重新分析
    FIXING --> FAILED : N9 失败

    FIXED --> COMMITTED : G2 确认提交
    FIXED --> FAILED : G2 驳回或 N10 失败
    COMMITTED --> PUSHED : N11 提交完成
    COMMITTED --> FAILED : N11 失败
    PUSHED --> RESOLVED_LOCAL : G3 确认推送
    PUSHED --> FAILED : G3 驳回或 N12 失败
    RESOLVED_LOCAL --> VERIFYING : N13 标记已解决
    RESOLVED_LOCAL --> FAILED : N13 失败

    VERIFYING --> VERIFIED : VERIFY 通过
    VERIFYING --> ANALYZING : VERIFY 不通过
    VERIFYING --> FAILED : N14 失败
    VERIFIED --> TRANSITIONING : N15 进入走单并等待 G4
    VERIFIED --> FAILED : N15 失败
    TRANSITIONING --> DONE : G4 确认并同步走单
    TRANSITIONING --> VERIFIED : 走单前回退到验证
    TRANSITIONING --> FAILED : G4 驳回或 N16 失败

    FAILED --> QUERYING : 用户重试
    DONE --> [*]
```

## 4. 人工门禁与继续条件

| 检查点 | 所在节点/相位 | 继续操作 | 必填条件 | 失败/回退行为 |
| --- | --- | --- | --- | --- |
| `LOG_DOWNLOAD_DECISION` | N2 / `FETCHED` | 展示描述云盘分享、ZIP 直链和附件压缩包；下载日志并分析，或不需要日志直接源码定位 | 必须明确选择 `download` 或 `skip` | 未选择不能通过；云盘/压缩包需人工下载并解压 |
| `LOG_DOWNLOAD` | N2 / `FETCHED` | 已手动下载，继续，或不需要日志 | 继续时下载目录必须存在 `.log`、`.txt`、`.gz` 文件 | 无文件时停留当前节点并提示 |
| `LOG_ANALYSIS` | N3 / `LOGS_DOWNLOADED` | 已处理，继续下一步，或不分析日志直接源码定位 | 必须明确选择 `analyze` 或 `skip` | 未选择不能通过 |
| `SOURCE_CONFIG` | N5 / `ROUTING` | 配置源码，或配置完成后重新检测 | 必须存在有效源码目录 | 重新检测仍无源码时继续停留 |
| `SOURCE_SELECT` | N5 / `ROUTING` | 选择源码后重新执行定位 | 必须选择有效且存在的源码目录 | 未选择或路径无效不能通过 |
| `SOURCE_LOCATE_CONFIRM` | N5 / `LOCATING` | 检查候选文件、行号和分析依据，确认后生成修复方案 | 人工点击“定位合理，继续生成修复方案” | 只能暂停人工处理，不能直接进入 N6 |
| `G1` | N6 / `PLAN_READY` | 已处理，继续下一步；也可提交反馈重新生成方案 | 多轮反馈必须填写非空内容 | 驳回进入 `FAILED` |
| `G2` | N10 / `COMMITTED` | 已处理，继续下一步 | 无额外表单 | 驳回进入 `FAILED` |
| `G3` | N12 / `RESOLVED_LOCAL` | 已处理，继续下一步 | 无额外表单 | 驳回进入 `FAILED` |
| `VERIFY` | N14 / `VERIFIED` | 验证通过，或验证不通过重新分析 | 按检查清单完成人工验证 | 不通过回 `ANALYZING` |
| `G4` | N15 / `TRANSITIONING` | 已处理，继续下一步 | 必须选择有效 `transitionId`，可填写 resolution/comment | 驳回进入 `FAILED` |

所有人工处理节点都可以先点击“暂停流程，人工处理”保留上下文；完成线下处理后，再回到流程页点击对应的继续操作。

## 5. 暂停、恢复、中止与重试

```mermaid
stateDiagram-v2
    [*] --> QUEUED : 创建/批量入队
    QUEUED --> RUNNING : 并发槽可用，调度器放行
    RUNNING --> QUEUED : 进入队列或审批后等待调度
    RUNNING --> PAUSED_BY_USER : 用户暂停
    PAUSED_BY_USER --> QUEUED : 用户点击继续执行
    QUEUED --> RUNNING : 调度器再次放行

    RUNNING --> FAILED : 节点失败且自动重试耗尽
    FAILED --> QUEUED : 用户点击重试，回到 QUERYING
    RUNNING --> ABORTED : 用户中止
    PAUSED_BY_USER --> ABORTED : 用户中止
    ABORTED --> [*]
    DONE --> [*]
```

说明：

1. 自动节点默认失败后重试一次；仍失败进入 `FAILED`。
2. `FAILED` 任务点击“重试”后从 `QUERYING` 重新执行，而不是从失败节点直接跳过。
3. `ABORTED` 是终态，不允许恢复、审批或重试。
4. 等待人工审批时优先完成当前人工节点；`task.resume` 不能绕过未处理的 `pending`。
5. 并发槽由任务进入运行态占用，暂停、终止或进入终态后释放，并按 FIFO 调度后续任务。

## 6. 断点保存、重启恢复与记录流

```mermaid
flowchart LR
    EVENT[节点/状态/人工操作事件] --> AUDIT[audit_event\n只增不改审计表]
    CHECKPOINT[流程检查点] --> SESSION[task_session\nphase/status/queue_state/node_index]
    CHECKPOINT --> OUTPUT[output_json\n中间结果]
    CHECKPOINT --> PENDING[pending_json\n人工门禁与 payload]

    RESTART([主进程重启]) --> RESTORE[读取 task_session]
    RESTORE --> HAS_PENDING{存在可恢复人工检查点?}
    HAS_PENDING -->|是| LIVE[恢复 runner\n流程页可继续人工处理]
    HAS_PENDING -->|否，未结束| RESUMABLE[恢复为可继续/排队检查点]
    HAS_PENDING -->|否，已结束| READONLY[只读历史任务]

    ENTER([进入分析流程页]) --> GET[task.get\n读取当前状态]
    ENTER --> RECORDS[task.records\n读取审计记录]
    AUDIT --> RECORDS
    RECORDS --> STREAM[恢复记录流并继续接收实时事件]
```

持久化字段：

- `task_session.phase`：当前流程相位。
- `task_session.queue_state`：队列/控制状态。
- `task_session.node_index`：下一个待执行节点索引。
- `task_session.output_json`：工单、日志证据、源码、Agent、修复方案、提交和走单结果。
- `task_session.pending_json`：当前人工门禁、审批凭证和表单 payload。
- `audit_event`：节点开始/完成、状态变化、等待人工、人工审批、日志决策、源码选择等不可变记录。

流程页的记录流通过 `task.records { taskId }` 从审计表恢复；实时事件到达后追加到页面，并与已保存记录合并，保证重新进入或主进程重启后仍能查看历史过程。

## 7. 终态定义

| 终态 | 含义 | 后续操作 |
| --- | --- | --- |
| `DONE` | N16 已完成 Jira 走单同步 | 进入历史归档，只读 |
| `FAILED` | 节点失败、审批驳回或其他不可继续错误 | 可点击“重试”，从 `QUERYING` 重新执行；归档任务不可直接控制 |
| `ABORTED` | 用户主动中止 | 不可恢复、不可重试 |
