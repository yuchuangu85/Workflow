# 任务队列与并发调度（P1-06）

> 更新：2026-09-14。本文区分已落地调度行为和后续资源预算；关联 `task-pause-abort-resume.md`、`implementation-todo.md`。

## 1. 运行模型

- 单个主进程的 TaskRegistry 统一管理全局任务槽，默认 **3**，配置范围 **1–5**。
- 同一 Registry 内 FIFO；手动置顶只改变等待队列，不抢占正在运行的节点。
- `QUEUED`、`RUNNING`、`WAITING_LOCK`、`PAUSED_BY_USER` 持久化于 SQLite。`ABORTED` 保留专用历史标识；DONE/FAILED 由 phase 表示。
- 任务 phase、控制 status 与 queueState 是独立维度。等待人工的任务可以保持 status=RUNNING，但 **不占任务槽**。
- 暂停/中止正在执行的节点时，不提前释放它的任务槽或仓库锁。暂停在节点边界生效；中止会发出取消信号并等待节点 settle。连续 pause/resume 不创建重叠执行。

```mermaid
stateDiagram-v2
    [*] --> QUEUED : 入队
    QUEUED --> RUNNING : 获准调度
    RUNNING --> WAITING_LOCK : 到达写节点且锁冲突
    QUEUED --> WAITING_LOCK : 恢复写检查点且锁冲突
    WAITING_LOCK --> RUNNING : 重新获得锁
    QUEUED --> PAUSED_BY_USER : 暂停排队
    WAITING_LOCK --> PAUSED_BY_USER : 暂停排队
    PAUSED_BY_USER --> QUEUED : 恢复
    RUNNING --> DONE : 完成
    RUNNING --> FAILED : 失败
    QUEUED --> ABORTED : 移出队列并保留历史
```

## 2. 持久化与恢复

`core-storage` migration v7 增加：

- `task_session.queue_order`：持久化队列顺序。
- `queued_at`：本轮入队时间。
- `waiting_resource`：等待的仓库资源键。
- `task_queue_control`：全局暂停队列状态。

普通节点 checkpoint upsert 不会覆盖队列元数据。置顶通过事务重排；暂停/移除清理排队元数据；恢复重新申请任务槽并排到队尾。

启动扫描所有非 DONE 记录，**没有最近 200 条截断**。优先使用持久化 queue_order，再按 created_at/id 排序，不按 updated_at 猜测 FIFO。

- QUEUED / WAITING_LOCK 重新进入调度。
- 新协议（`effectProtocolVersion=1`）的无 pending RUNNING 检查点自动重新排队，从保存的 nodeIndex 继续。
- 旧协议 RUNNING 检查点保留人工继续，不因本次升级猜测副作用是否已执行。
- 保存的 pause/abort 意图在重启后仍生效；FAILED/ABORTED 不自动重跑。
- 人工门禁保留原 approvalId、payload 和 nodeIndex，不重新执行门禁节点。
- G2/G3 等写区间的 pending 恢复、或暂停后恢复，必须走 **只申请锁、不执行节点** 的调度路径。等待调度/仓库锁时，后端拒绝审批。
- 新节点开始前先保存检查点；副作用仍依赖 P0-05 的 SQLite 写前许可、参数绑定、已完成结果及远端回查。未知 patch/Jira 等结果不能因自动恢复而盲目重发。

## 3. 仓库写锁

| 项 | 实现 |
| --- | --- |
| 身份 | 源仓库路径 `realpath` 后的 SHA-256；symlink 别名共享同一锁 |
| 保护范围 | **实际 N8 应用 patch 至 N13 push**，不是旧设计中的 N10 起点 |
| 人工检查点 | 正常持有 G2/G3 门禁期间保留仓库锁，但不占任务槽 |
| 释放 | 完成 push 离开写区间、终态、或已生效的暂停/中止；运行节点未 settle 时不释放 |
| 争用 | WAITING_LOCK 不推进 nodeIndex，不占任务槽；扫描可运行的其他仓库任务 |
| 公平性 | Registry 队列内按顺序竞争同一资源；手动置顶显式调整顺序 |
| 跨进程 | 应用 home 下共享锁数据库；owner 包含 host/PID/token/taskId |
| 崩溃回收 | 仅回收本机且 PID 探测明确 ESRCH 的 owner；活进程、EPERM、异机、损坏记录均拒绝接管 |
| 原子性 | SQLite 写事务串行化所有权判定与接管；release 按 token 条件删除，旧 handle 不删除新 owner |
| 释放失败 | 保留 handle 并重试，不把未确认释放当作成功 |

调度由任务结束/入队/控制动作触发。存在锁等待或待重试释放时，以 100ms 有界轮询发现其他进程释放的锁；没有等待时不轮询。全局暂停队列只停止新派发，不中断现有节点。

**范围边界：** 全局任务槽和 FIFO 属于单主进程 Registry；Provider semaphore 属于单进程。仓库锁提供跨进程互斥，但不承诺多个独立应用进程之间的 FIFO；所有参与者必须使用同一个锁数据库，不能和旧目录锁版本混跑或在持锁期间替换数据库。PID 复用、异机 owner 或损坏的 owner 均保守阻断，不能据此宣称任意损坏均可自动恢复。

## 4. Provider 信号量

- `core-config/KeyedSemaphore`：FIFO、有界 waiter 队列（每 key 默认 10,000）、等待取消、幂等 release、无插队；空闲 key 回收。
- LLM：每 provider 默认 **4**，同一进程中跨 LlmClient 实例共享；key 包含 transport/provider/endpoint 或 CLI 身份。实际调用、响应读取、重试和 fallback 的对应 provider 尝试均受约束，finally 释放。
- MCP/REST tool dispatch：按 serverId 共享并发槽，使用 `quota.maxConcurrent`，默认 4；超限排队而不是立即拒绝。
- MCP 等待结束后重新检查 registry/policy/connection 身份；取得槽后才消费 QPS/daily quota，保持审批、Schema 和 HALF_OPEN 受控探针约束。等待取消不会派发工具。

## 5. IPC / UI / 审计

`task.queue` 接受 1–100 个输入 key，逐项返回结果，不静默跳过重复项或失败：

```ts
{
  queued: string[]; // 兼容字段：成功创建的 taskId
  results: Array<
    { key: string; ok: true; taskId: string } |
    { key: string; ok: false; error: { code: string; message: string } }
  >;
}
```

队列操作贯通 shared-ipc、主进程 handler、安全 allowlist、preload、bridge 和任务中心：

- `task.moveToFront` / `task.removeFromQueue` / `task.pauseInQueue`
- `task.pauseQueue` / `task.resumeQueue`
- `task.queueSnapshot` → `{ paused, maxConcurrentTasks, queued, waitingLock }`

`queued` 是有序等待总表，`waitingLock` 是其中的子集；不能把两者相加当总数。移除仅限等待任务，转 ABORTED 保留历史；终态不能再置顶/暂停/恢复。批量开始展示逐项错误。

`queue.changed` 通知刷新；审计记录 queue.enqueue/schedule/move/remove/pause/resume 与 lock.acquire/wait/release，原有任务控制审计保留。

## 6. 验收证据与后续范围

回归文件：

- `core-storage/test/task-scheduling.test.ts`：migration v0–v6 升级、205 条全量恢复、事务重排/重开数据库、全局暂停持久化。
- `app-main/test/task-scheduling.test.ts`：205 条队列顺序、40 个任务 FIFO/并发峰值/故障补位、pause/abort/legacy 恢复、锁等待不占槽、不同仓库并发、pending 锁恢复和释放失败重试。
- `app-main/test/repository-write-lock.test.ts`：跨进程竞争、symlink、强杀与安全接管、旧 token 释放、损坏/异机/权限错误。
- `app-main/test/task-scheduling-crash.test.ts`：实际子进程强杀后从写区间 checkpoint 恢复。
- `core-config/test/concurrency.test.ts`、`llm-client/test/concurrency.test.ts`、`mcp-client/test/router-concurrency.test.ts`：FIFO/取消/并发上限/派发前复核。
- task-center、preload、安全 IPC、TaskCenterPage/TicketListPage 测试覆盖操作与批量结果。

以下旧设计项仍为 **planned / 未实现，不属于本轮完成声明**：附件全局下载 semaphore、全局索引构建 semaphore、磁盘低水位准入、跨进程统一任务槽、任意损坏/异机锁自动修复及完整队列监控面板。
