# 暂停 / 中止 / 恢复语义与清理（P1-7）

> 定义任务三种人工干预操作（pause / abort / resume）的精确语义：可暂停节点分类、中止清理清单、恢复规则，以及与状态机/队列/仓库锁的联动。
>
> 状态：核心语义已实现、资源联动部分 planned　**已确认（ADR-011 / ADR-012）：中止保留现场；ABORTED 为终态、继续须重新开始**
>
> **当前实现状态（2026-09-14，TODO-P0-05 / P1-06 / P1-07）**：TaskRunner 的 start、resume、retry 和审批续跑共用一个执行入口；Pipeline 自身也做 single-flight。暂停/中止在当前节点实际完成后生效，等待期间保留执行槽位，不启动新一代、不假装底层写操作已取消。终态拒绝 pause/resume；retry 是显式恢复路径，不是 resume。全局槽、仓库事务锁、Provider 信号量和恢复预检已落地；强制终止底层第三方进程及完整清理审计仍是 planned。

### P0-05：当前控制与副作用协议

- `pause()` 执行中只持久化 `output.controlRequest=pause`，状态暂留 RUNNING；成功节点先保存结果与下一个 nodeIndex，再进入 PAUSED。错误的非幂等节点进入 FAILED，不包装成可安全重放的暂停。
- 执行中 `resume()` 撤销尚未生效的暂停意图，但复用当前 flight；中止等待期间不允许 resume/retry。无挂起节点时才释放槽位。等待期间没有超时强行释放槽位，因此底层永不返回时任务也会继续占槽。
- `abort()` 同样在边界生效。已完成的 DONE 不会被迟到的 pause/abort 改写。进程重启后，持久化的中止意图恢复为 ABORTED，暂停/运行中的检查点保留人工确认。
- `PipelineNode.retrySafe` 默认 false；只有明确标记安全的节点才应用 retries。Jira transition POST 的 409 重发也已移除。
- SQLite `task_effect` 表以 `(task_id, attempt, kind)` 唯一约束原子领取发送许可；操作键为 `taskId:attempt:kind`，请求参数和节点检查点一起在调用前落盘。检查点更新或 retry 不删除该记录。每个任务每个修复轮次的 repair-patch（准备工作区和应用 patch）、commit、push、jira-transition 各只有一次发送许可，参数变化会拒绝复用。只有显式 VERIFY 驳回才持久化递增 `effectAttempt`，授权新一轮修复；start/resume/retry 都不换键。
- 应用备份导入合并 `task_effect`，保留已有许可和结果，不允许旧备份将 completed 降级为 pending。
- 旧检查点没有 `effectProtocolVersion=1` 时不能排除历史写入，因此进入写节点时拒绝自动发送；不会把“无新操作记录”当作“从未执行”。
- completed 记录直接返回已保存结果。pending 记录只能只读回查，不能因为“没查到”而重新发送：commit 要求准备分支/baseHead 约束内唯一的 `Workflow-Operation-Key` trailer；push 要求指定远端分支精确指向已批准 commit。
- Jira 回查只观察状态/可达 transition，当前客户端无操作级因果回执，不能由“状态已改变”推断本次操作成功；因此返回未知、阻止重发，需要人工核对。此处保证的是 **at-most-once 发送 + 未知结果保守阻断**，不是 exactly-once 或自动最终成功。
- FAILED/ABORTED retry 只查当前修复轮次：有 pending 记录则回到该副作用节点，只恢复结果或回查；否则保留当前节点检查点，不跳回上一轮已完成的 commit/push。当前轮次无副作用记录时沿用显式新执行代际重分析，但不递增修复轮次。

验证入口：`task-runner.test.ts`（并发/控制）、`p0-repair-loop.test.ts`（真实编排与故障注入）、`task-effects.test.ts`（SQLite 重开及独立 Node 发送进程退出）、`repair-runtime.test.ts`（本地 Git/bare remote 回查）、task-core Pipeline/FSM 和 Jira client 测试。验证范围是同一任务的同一逻辑操作（修复轮次 + 节点）、同一持久化数据库；repair-patch 缺乏可靠完成凭证时也保持未知而不重新执行。人为删除/回滚操作记录、创建新任务、配置外部脚本自行写远端不在此去重边界内。


### P1-07：恢复准入与人工处理（2026-09-14）

- `task_session` 持久化 phase/nodeIndex、完整节点 output、workspace/source repository/branch 镜像、pending approval；`task_effect` 持久化请求、操作键、发送前 checkpoint 和完成结果。应用启动会扫描全部未完成任务，恢复队列顺序和 pending gate。
- protocol-v1 的 RUNNING checkpoint 不会立即调用 pipeline：先进入 `recovery=checking`，执行只读恢复预检；成功才重新入队或恢复原人工门禁。预检期间没有执行槽、没有仓库锁，`resume`、审批、通用 `retry` 与调度器启动都被拒绝；异步预检带 generation token，迟到回调不能覆盖终态或新一轮预检。
- 写区间 N8–N14 校验隔离 source/worktree 的持久化 realpath、共同 Git common-dir、持久化 branch、baseHead 祖先关系，以及未提交 diff SHA 或提交 HEAD SHA；携带未提交 patch 时要求 `HEAD === baseHead`，拒绝夹带额外 commit。N11/N13 还用 `Workflow-Operation-Key` trailer 和远端 branch 精确回读验证；`remote` 名称和 prepare 时持久化的 `remoteUrl` 绑定，恢复回读与真正 push 前都会再次比对，缺失或漂移一律拒绝。写节点开始前依然重新申请 SQLite 仓库锁，恢复不继承已死进程的所有权。
- N15/N16 读取 Jira 当前 issue；未确认的 Jira transition 仍需要操作级因果回执。当前 API 不能提供该回执，故未知 N16 一律转 manual-review，而不是根据相似 status 重发或完成。N8 patch 没有可信完成回执也同样转 manual-review。
- 预检失败将任务保存为 FAILED，并记录 `output.recovery={state:manual_required,reason,...}`、`recovery.blocked` 审计和可见错误；`manual_required` 不允许通用 `retry`、恢复或审批，UI 隐藏重试并提示人工核对后新建任务，恢复循环不会自动重新发送写操作。
- `task-recovery.test.ts` 覆盖预检等待、N8 effect claim 前的 worktree 准入、commit-reconcile-first、push/Jira 验证和 manual-review；`task-recovery-crash-matrix.test.ts` 使用真实独立 Node 子进程/SQLite 覆盖 N9 checkpoint、N8 fail-closed 与 N11/N13/N16 sender-at-most-once；`task-scheduling-crash.test.ts` 覆盖真实 SIGKILL N9；`task-effects.test.ts` 逐类覆盖 N8/N11/N13/N16 独立发送进程退出；`repair-runtime.test.ts` 以真实 Git worktree/bare remote 验证身份、额外 commit 与 remote URL 漂移拒绝、commit/push 回读。尚未逐节点构建 N1–N7、N10、N12、N14、N15 的完整主链 SIGKILL 矩阵。

---

## 1. 目标

- 三种操作语义精确、无歧义：暂停 = 停在安全点；中止 = 停止并清理资源；恢复 = 从断点继续。
- 任何时刻不产生「半成品写入远端」：写操作（commit/push/transition）发出后等待结果或进入未知状态，不能把请求已发送等同于远端已完成。
- 中止不丢人工可见的工作（保留现场，已确认推荐默认）。

---

## 2. 节点可暂停性分类（N0~N18）

| 类别                   | 节点                                                 | 语义                                                                 |
| ---------------------- | ---------------------------------------------------- | -------------------------------------------------------------------- |
| 原子节点（不可中断）   | N0/N1/N2/N3、N12 提交、N13 推送、N17 走单            | 毫秒~秒级或写远端，一旦开始必须完成；暂停/中止请求在该节点完成后生效 |
| 长任务（可暂停）       | N4 下载、N5 日志分析、N7 定位、N8 方案生成、N11 预检 | 在当前 LLM 调用/文件块边界停住，记录断点                             |
| 天然暂停点（等待人工） | N9 方案审批、N15 验证、N16 走单确认                  | 本就是挂起状态；暂停 = 关闭审批卡并保持等待                          |

---

## 3. 暂停（pause）语义

| 项                | 规则                                                         |
| ----------------- | ------------------------------------------------------------ |
| 生效点            | 当前原子节点完成后的**节点边界**；长任务在当前调用边界停住   |
| 状态              | 任务 → PAUSED（新增状态，入 TaskFSM）                        |
| LLM               | 不再发起新调用；进行中的单次调用等待其完成（≤60s）或超时丢弃 |
| 并发槽（planned） | 释放（P1-6）；队首任务自动补位                               |
| 仓库锁（planned） | **不释放**（写阶段 N10~N13 暂停时保留工作副本一致性）        |
| UI                | 暂停徽标 + 「恢复」按钮；可选填写暂停原因（入审计）          |

---

## 4. 中止（abort）语义

| 项   | 规则                                                                              |
| ---- | --------------------------------------------------------------------------------- |
| 生效 | 立即停止新动作；原子写操作等结果（push 已发出则等待完成并记录，**不做远端回滚**） |
| 状态 | 任务 → ABORTED（终态）                                                            |
| 继续 | **不可恢复**；只能「重新开始」创建新任务（旧任务归档可查，推荐默认）              |
| 原因 | 必填（用户输入或系统原因），入审计与复盘                                          |

### 4.1 中止清理清单（保留现场）

| 资源               | 动作                                       | 说明                                                                        |
| ------------------ | ------------------------------------------ | --------------------------------------------------------------------------- |
| fix 分支           | 保留                                       | 不删除，供人工查看；如需继续须由新任务显式复用现场，而不是恢复 ABORTED 任务 |
| 工作副本改动       | **保留**（不自动 reset baseSha，推荐默认） | UI 提供「清理回 baseSha」手动按钮                                           |
| 未推送 commit      | 保留在本地分支                             | 标记 unpushed，人工决定                                                     |
| 日志/证据/报告草稿 | 保留 + 标记 aborted                        | 复盘可查                                                                    |
| 并发槽             | 释放                                       | WAITING_LOCK 队首自动补位                                                   |
| 仓库写锁           | 释放                                       | 看门狗复核无泄漏                                                            |
| 审批卡（等待中）   | 关闭并标记 aborted                         | 不写任何 APPROVAL 记录                                                      |
| LLM 会话           | 终止                                       | token 用量记录归档                                                          |
| 队列占位           | 移除                                       | 事件 queue.changed                                                          |

---

## 5. 恢复（resume）语义（仅适用于 PAUSED）

| 项                | 规则                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| 从哪恢复          | PAUSED 前最后完成的节点边界（断点续跑，主设计 §6）；客户端重启后的 RUNNING 任务同样按此恢复         |
| 并发槽（planned） | 重新申请；无空闲 → 回 QUEUED（保持原队列序）                                                        |
| 仓库锁（planned） | 同一进程内暂停若仍持锁，恢复时先校验所有权；重启或锁已失效时重新申请（若被他人占用 → WAITING_LOCK） |
| 数据校验          | 恢复前校验断点数据完整（证据/黑板/方案）；校验失败 → 提示重新开始                                   |
| 与中止区别        | ABORTED 不提供恢复；FAILED 提供「重试」（回 QUEUED，P1-6）                                          |

---

## 6. 状态机补充（TaskStatus 已实现）

```mermaid
stateDiagram-v2
    [*] --> RUNNING
    RUNNING --> PAUSED : pause（节点边界生效）
    PAUSED --> RUNNING : resume
    RUNNING --> ABORTED : abort（终态）
    PAUSED --> ABORTED : abort（暂停中也可中止）
    ABORTED --> [*] : 归档
```

- `FAILED` 是 `TaskPhase`，`PAUSED/ABORTED` 是独立的 `TaskStatus`；二者不可混为同一枚举。PAUSED/ABORTED 的状态徽标颜色规范见 UI 分册 §8.1（PAUSED 灰蓝、ABORTED 深红）。
- `resume` 只接受 `PAUSED`；`ABORTED` 是终态，不存在 `ABORTED → RUNNING` 路径。用户继续处理同一工单时必须创建新任务。

---

## 7. 与 IPC / 队列 / 审计联动

| 项               | 联动                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| IPC              | task.pause / task.resume / task.abort { reason } 已有通道；事件 task.state_changed（from/to/by）                   |
| 队列（planned）  | 暂停释放槽、中止移除占位并补位、恢复重新排队（P1-6 §6）                                                            |
| 审计（部分实现） | 基础任务状态可持久化；`task.paused / task.resumed / task.aborted { reason, cleanup[] }` 与清理动作逐条审计仍待补齐 |
| 日志             | pause/abort/resume 事件带 traceId；中止时的资源释放顺序入开发日志                                                  |

---

## 8. 边界情况

| 场景                  | 处理                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| push 进行中用户点中止 | 等 push 结果返回（不做远端回滚），完成后进 ABORTED；提示「远端已存在提交」                                           |
| transition 进行中中止 | 同上：等结果；成功则提示「Jira 已走单」，失败则正常中止                                                              |
| 等待审批时暂停        | 关闭审批卡保持 waiting_human；恢复后审批卡按原 approvalId 重新弹出（未过期且未消费则有效；写操作前单次消费）                                   |
| 暂停时 LLM 调用挂起   | 单次调用最长等 60s；超时丢弃该调用结果，断点回退到调用前                                                             |
| 批量中止              | 队列「全部中止」按钮：逐个走中止流程，逐项审计                                                                       |
| 中止后同单重新开始    | 创建新的 taskId；检测旧 ABORTED 任务的工作副本未清理 → 提示先查看/清理或由新任务显式复用现场，旧任务状态保持 ABORTED |

---

## 9. 验收标准

- [ ] 原子节点（N12/N13/N17）进行中不被拦断，暂停/中止在节点边界生效
- [ ] 暂停释放并发槽但不释放仓库锁；恢复重新占槽
- [ ] 中止执行完整清理清单且逐条入审计；未提交改动保留现场
- [ ] ABORTED 后「重新开始」创建新任务，旧任务可查
- [ ] 恢复前断点校验失败给出明确提示
- [ ] 批量中止逐项完成并全部审计

---

_契约 v1（中止保留现场、ABORTED 不可恢复已确认：ADR-011 / ADR-012）。本文由 P1-7 任务产出，结论回填 refinement-backlog。_
