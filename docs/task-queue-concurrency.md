# 任务队列与并发设计（P1-6）

> 定义批量任务的排队、并发上限与资源互斥：任务队列模型、调度策略、仓库互斥锁、LLM provider 信号量、与状态机/IPC 的联动。已确认决策：**并发上限 3**、**FIFO + 手动置顶**。
>
> 状态：目标契约 v1（planned，尚未完整实现）　关联：主设计 §6 状态机、development-plan S12、IPC 契约 §5.4 task.queue、UI 分册 §5 批量开始
>
> **当前实现状态（截至 2026-08-24）**：`task.queue` 已注册，但当前实现只是逐项创建并立即驱动任务；尚无全局并发槽、FIFO 队列、手动置顶/移除、仓库锁、provider 信号量或重启后队列恢复。`task_session.queue_state` 当前写入的是 `TaskStatus`（`RUNNING | PAUSED | ABORTED`），不能视为本文目标队列态已落地。以下未特别标注的内容均为目标设计。

---

## 1. 目标

- 批量入队后按策略自动调度，人工可干预（置顶/移除/暂停/中止）。
- 全局并发 ≤ 3；同一仓库写阶段互斥，防止两个任务互相污染工作副本。
- LLM 调用受 provider 级并发信号量约束，避免打爆网关。
- 所有队列事件可观测（queue.changed 事件、审计）。

---

## 2. 目标队列模型（planned）

```mermaid
stateDiagram-v2
    [*] --> QUEUED : task.queue 批量入队（去重）
    QUEUED --> RUNNING : 调度器放行（并发槽空闲 + 无锁冲突）
    QUEUED --> WAITING_LOCK : 需要仓库写锁但被占用
    WAITING_LOCK --> RUNNING : 锁释放（按申请序）
    QUEUED --> PAUSED_BY_USER : 用户暂停（占位不执行）
    PAUSED_BY_USER --> QUEUED : 用户恢复
    RUNNING --> DONE : 流程结束
    RUNNING --> FAILED : 失败（可手动重试回 QUEUED）
    RUNNING --> ABORTED : 用户中止
    QUEUED --> REMOVED : 用户移除
```

| 队列态 | 说明 | UI 展示 |
|---|---|---|
| QUEUED | 等待调度 | 队列序号（第 N 位） |
| WAITING_LOCK | 等仓库写锁 | 显示占用者 taskId |
| RUNNING | 执行中（内部状态机相位照常流转） | 运行徽标 |
| PAUSED_BY_USER | 用户暂停（不占并发槽） | 暂停徽标 |

> `QueueState` 与 `TaskStatus` 是两个正交维度：本文目标 `QueueState` 表示调度位置（如 `QUEUED/WAITING_LOCK/RUNNING/PAUSED_BY_USER`）；源码中的 `TaskStatus` 表示任务控制状态（`RUNNING/PAUSED/ABORTED`），任务相位另由 `TaskPhase` 表示。当前数据库列名 `queue_state` 实际保存 `TaskStatus`，属于待迁移的命名/模型债务，不应据此推断目标队列状态机已经实现。

---

## 3. 并发上限与排队策略（已确认）

| 项 | 值 | 说明 |
|---|---|---|
| 全局并发上限 | **3**（maxConcurrentTasks，config 可调 1~5） | 每个 RUNNING 任务占用一个并发槽 |
| 排队策略 | **FIFO + 手动置顶** | 默认按入队顺序；用户可置顶（插到队首）、移除、暂停/恢复 |
| 抢占 | 不抢占 | RUNNING 任务不被新入队任务打断（等待人工节点的任务仍占槽，见 §6） |
| 去重 | 同 key 重复入队 → 拒绝并入审计（E_CONFLICT），提示「该单已在队列/运行中」 | 防重复分析 |

---

## 4. 仓库互斥锁

| 项 | 设计 |
|---|---|
| 锁粒度 | **repoId 级**：同一仓库同时最多 1 个任务处于「写阶段」 |
| 只读可并行 | 分析/定位/下载等只读阶段不占锁；同一仓库可多个任务并行只读（只读共享工作副本，各自独立 task 目录） |
| 写阶段定义 | 从 N10 应用修复（创建 fix 分支）起，到 N13 push 完成止，持有写锁；N14~N17 释放 |
| 等待策略 | 进入 WAITING_LOCK 队列，按申请序 FIFO；不阻塞其他仓库任务 |
| 死锁避免 | 单任务最多锁 1 个仓库（多仓库修复需跨仓库 → 视为一个锁组，按 repoId 字典序申请） |
| 泄漏防护 | 任务中止/崩溃 → 锁随任务终止自动释放；看门狗检测超过 2×预估时长的持锁并告警 |
| 锁信息 | UI 展示：锁持有者 taskId、等待队列 |

---

## 5. 资源信号量

| 信号量 | 默认值 | 说明 |
|---|---|---|
| LLM provider 并发 | 每 provider 4（全局 3 任务 × 每任务 ≤2 并发调用） | 超出排队（LLM Client 内部队列），防打爆网关 |
| 附件下载并发 | 每任务 2，全局 6 | 带宽保护 |
| 索引构建 | 全局 1（构建互斥，检索不受限） | 避免磁盘与 CPU 争用 |
| 磁盘水位 | 工作区低于 1GB 剩余 → 停止新任务入队并告警 | 保护本地磁盘 |

---

## 6. 目标调度规则（planned）

1. 每 500ms 或事件驱动（任务结束/锁释放/入队）执行一次调度轮。
2. 放行条件：并发槽有空 && 队首任务无锁冲突（WAITING_LOCK 队列单独判锁）。
3. 等待人工（waiting_human）的任务仍占并发槽（流程未结束）；用户在任务卡可「暂停占位」→ 释放槽转入 PAUSED_BY_USER。
4. FAILED 任务不进自动重试；手动「重试」回 QUEUED 队尾（置顶可用）。
5. 客户端重启：队列持久化（SQLite），重启后恢复 QUEUED/WAITING_LOCK；RUNNING 任务进入「恢复中」→ 按断点续跑（主设计 §6）自动续 RUNNING 并占槽。

---

## 7. 与状态机 / IPC 联动

| 项 | 联动 |
|---|---|
| IPC（当前已有） | `task.queue` → `{ queued: taskId[] }`；事件主题常量 `queue.changed` 已声明，但当前未形成完整队列快照推送 |
| IPC（planned） | `task.moveToFront` / `task.removeFromQueue` / `task.pauseInQueue` 尚未进入 `shared-ipc` channel 常量或主进程 handler；实现前不得作为可调用接口。后续引入时须先更新 IPC 契约、类型、handler 与契约测试 |
| 状态机 | 队列态与任务相位独立并存；进入写阶段前由编排层申请仓库锁（申请失败 → 任务挂起于 WAITING_LOCK，相位不前进） |
| 审计 | queue.enqueue / queue.schedule / queue.move / queue.remove / lock.acquire / lock.release / lock.wait 全事件 |
| 日志 | 调度轮与锁事件带 taskId/traceId 入开发日志（日志分册） |

---

## 8. 边界情况

| 场景 | 处理 |
|---|---|
| 批量 100 单入队 | 只放行 3 个，其余 QUEUED；列表展示全部与序号 |
| 同单重复入队 | E_CONFLICT 拒绝 + 提示 |
| 任务中止 | 释放并发槽与仓库锁；WAITING_LOCK 队首自动补位 |
| 锁持有任务长时间 waiting_human | 不释放写锁（保留工作副本）；提示用户其他同仓任务在等待 |
| 客户端异常退出 | 重启后锁按「任务未 RUNNING 则视为已释放」重建 |
| 磁盘低于阈值 | 停新入队 + 告警；进行中任务允许完成 |

---

## 9. 验收标准

- [ ] 3 个任务并行、第 4 个保持 QUEUED；结束后自动放行
- [ ] 同仓库两个任务进入写阶段时，后一个进入 WAITING_LOCK 且前一个完成后自动补位
- [ ] 置顶/移除/暂停/恢复全部生效且入审计
- [ ] 同 key 重复入队被拒绝
- [ ] 重启后队列与锁状态正确恢复（RUNNING 续跑占槽）
- [ ] 磁盘低于阈值时新入队被拒并告警

---

*目标契约 v1。并发上限 3、FIFO+手动置顶是已确认设计决策，不代表队列、锁和相关 IPC 已实现。*
