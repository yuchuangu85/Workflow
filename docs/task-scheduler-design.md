# 定时任务调度设计（P1-8）

> 统一调度框架：单实例（主进程内）Scheduler，承载全部周期性任务——MCP 健康检查、Jira 状态刷新、增量拉取、仓库同步、索引增量、日志轮转清理、磁盘水位等。任务不重叠、失败可重试、错峰执行、睡眠唤醒补偿。
>
> 状态：目标设计 v1（planned，统一 Scheduler 尚未实现）　关联：MCP 分册 §4.3、UI 分册 §5.2/§8.2、主设计 §11.1/§11.2、日志分册 §7、P1-6 §5
>
> **当前实现状态（截至 2026-08-24）**：仓库中没有统一 `Scheduler`/`JobRegistry`。`McpManager.startHealth()` 提供独立 30s timer 方法，但当前应用装配未启动它；增量拉取游标已持久化。下表所列 9 个 job、互斥/重试/catch-up、睡眠唤醒补偿、设置页控制和 watchdog 尚未由统一框架承载。以下均为目标行为。

---

## 1. 目标调度框架（planned）

| 项 | 设计 |
|---|---|
| 实例 | 主进程内单一 Scheduler（CLI 形态同） |
| 实现 | 轻量 timer 队列（毫秒精度 + 每 500ms 单次扫描），不引入重型 cron 库 |
| 注册 | JobRegistry：{ jobId, intervalMs, jitterMs, enabled, lastRunAt, lastDurationMs, failures, catchUp } |
| 时钟 | 本地时钟；系统时间跳变（>5min）→ 全量重算下次触发时刻 |
| jitter | 每个任务 ±10% 随机抖动，避免多个任务同刻扎堆 |
| 配置 | config.json scheduler 段：enabled + 各任务周期覆盖表（下表默认值均可覆盖） |

---

## 2. 目标定时任务清单（默认周期与执行条件）

| jobId | 默认周期 | 执行条件 | 来源 |
|---|---|---|---|
| mcp.health | 30s | 仅对 READY 状态服务器心跳（`McpManager` 已有 timer 方法但应用尚未启动；待完成装配并纳入统一 Scheduler） | MCP 分册 §4.3 |
| jira.statusRefresh | 5min | 仅刷新当前打开页关联的工单 key（≤20 个） | UI 分册 §8.2 |
| ticket.pullIncremental | 30min（默认关） | 收藏筛选器开启「定时增量拉取」后，按游标增量拉取 | UI 分册 §5.2 |
| repo.sync | 30min | 仅 sync=schedule 的在线仓库 fetch | 主设计 §11.1 |
| index.incremental | 10min | 检测本地仓库 git 变更（HEAD 哈希/未提交改动），变更文件重解析 | 主设计 §11.2 |
| logs.rotation | 每日 00:00 + 20MB 触发 | 轮转 + 7 天/500MB 清理 | 日志分册 §7 |
| disk.watermark | 5min | 工作区剩余 <1GB → 告警并停新任务入队 | P1-6 §5 |
| queue.tick | 500ms | 调度轮（放行/补位判定） | P1-6 §6 |
| scheduler.watchdog | 30s | 检查各任务 lastDurationMs 超 3× 预算 → 转储堆栈告警 | 日志分册 §9.1 |

- 非定时（事件驱动，不进本框架）：case.distill（任务 DONE 时蒸馏）、index.build（手动/仓库导入时）。

---

## 3. 执行规则

| 规则 | 说明 |
|---|---|
| 不重叠 | 每个 job 持 job 级互斥锁：上一轮未完成 → 本轮跳过并计数 skip |
| 失败重试 | ≤3 次指数退避（500ms 起）；仍失败 → 记录 failures + 日志告警（不阻塞其他任务） |
| catch-up | 周期 ≥5min 的任务：错过触发（如睡眠）→ 唤醒后立即补跑一次；周期 <5min 的（心跳/调度轮）→ 直接跳过 |
| 挂起检测 | scheduler.watchdog 对超预算任务转储异步堆栈（复用日志分册 watchdog） |
| 人工控制 | 设置页可查看各任务状态并**临时禁用/恢复**单个任务（会话级，不落盘） |

---

## 4. 与用户任务的关系（降级策略）

| 场景 | 策略 |
|---|---|
| 用户任务 RUNNING 期间 | index.incremental / repo.sync 延后到任务节点边界执行（避免与定位/修复抢 IO） |
| 批量队列满载（3/3） | ticket.pullIncremental / repo.sync 降频为 2× 周期 |
| LLM provider 并发占满 | 依赖 LLM 的定时任务（无）——设计上定时任务不调用 LLM |
| 磁盘水位告警 | 停 ticket.pullIncremental（增量拉取占盘最大） |

---

## 5. 睡眠与唤醒

- 系统休眠/合盖：powerMonitor（Electron）或进程信号 → Scheduler 暂停计时，保留各任务 nextRunAt。
- 唤醒：按 §3 catch-up 规则补跑；时钟跳变 >5min → 重算 nextRunAt。
- 客户端退出：定时任务状态不持久化（下次启动按周期重新计时）；**增量拉取游标**持久化（UI §5.2），恢复后从游标继续。

---

## 6. 可观测与审计

| 项 | 设计 |
|---|---|
| 日志 | 每轮执行记 scheduler.run（jobId/traceId=scheduler:<jobId>/durationMs/result），级别 debug |
| 指标 | lastRunAt / lastDurationMs / failures / skipCount，设置页展示 |
| 审计 | 仅「人工禁用/恢复任务」入业务审计；常规轮次只进开发日志（避免审计噪音） |
| 告警 | 连续失败 3 次 → toast；watchdog 命中 → 错误日志 + 诊断包入口 |

---

## 7. 验收标准

- [ ] 9 个定时任务按默认周期触发且互不重叠
- [ ] 任务超时未完成 → 本轮跳过并计数；连续失败告警
- [ ] 睡眠唤醒后：低频任务补跑一次、高频任务跳过、时钟跳变重算
- [ ] RUNNING 任务期间 index.incremental 延后至节点边界
- [ ] 设置页可禁用/恢复单个任务并生效
- [ ] 增量拉取游标跨重启持久化

---

*目标设计 v1。本文定义统一调度框架的验收目标；清单存在不代表对应 job 已实现。*
