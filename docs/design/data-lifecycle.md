# 数据生命周期与清理策略（P3-18）

> 定义全部本地数据的保留期与清理机制。原则：**用户数据（报告/审计/案例）默认不自动删；技术数据（日志/临时工作区）自动清理**；删除需确认；提供一键彻底清除。
>
> 文档类型：目标设计与当前安全实现边界。
> 实现状态（2026-09-17）：`dataLifecycle` 配置、调度接线、工作区待清理计划和设置页的 aggregate-only 存储用量视图已实现；计划必须经用户对 exact inventory 确认后才删除。全对象生命周期 adapter 与逐类清理入口尚未完成，目标表中的其余保留期不是当前运行时保证。
> 验证依据：`packages/core-config/schema/config.schema.json`、`packages/app-main/src/data-lifecycle-runtime.ts` 与其集成测试。
> 关联：日志分册 §7、P2-12 案例治理、P3-16 升级备份、P1-8 调度器

---

## 1. 数据对象 × 生命周期总表

| 数据对象                       | 保留期（默认）                                  | 清理机制                             | 删除方式                                                                                     |
| ------------------------------ | ----------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------- |
| 开发日志                       | 7 天 / 500MB                                    | 自动（logs.rotation 定时）           | 手动可提前                                                                                   |
| 业务审计（SQLite）             | 永久                                            | 手动                                 | 按任务归档导出后清理（90 天未活跃提示，不自动删）                                            |
| 工单数据（TICKET 库）          | 永久                                            | 手动                                 | 按筛选范围删除 + 确认                                                                        |
| 任务工作区（workspaces/<key>） | 任务终态后 **30 天**                            | 自动（workspace.cleanup 每日）+ 手动 | 到期提示后清理；可设为立即                                                                   |
| 应用托管仓库 clone 缓存        | 随应用缓存                                      | 手动                                 | 仅 `<app-root>/repository-clones`；opaque handle + exact inventory 确认，绝不删除用户配置源码目录 |
| 报告（reports/）               | 永久                                            | 手动                                 | 用户产出，永不自动删                                                                         |
| 案例库                         | 仅 stale `needs_review` / `excluded` 可手动清理 | 手动                                 | 完整数据备份后创建 exact inventory plan；确认 digest 后删除，`builtin` / active 永不进入候选 |
| 升级备份（backups/）           | 最近 3 版                                       | 自动（超出版本数删最旧）             | 手动                                                                                         |
| 诊断包                         | 手动                                            | 手动                                 | 仅 `<app-root>/diagnostics`；opaque handle + exact inventory 确认，导出内容仍可能含敏感信息    |
| 筛选器/偏好                    | 永久                                            | 手动                                 | 删除确认（Skill 有回收站；筛选器直接删除）                                                   |

---

## 2. 清理机制细节

### 2.1 自动清理（定时任务）

| job               | 周期             | 当前动作                                                                                                                              |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| logs.rotation     | 每日 + 20MB 触发 | 日志生命周期读取 `logging.retentionDays` / `logging.maxDirMb`；仅托管 `.log` 普通文件进入自动清理，目录、符号链接和非日志文件受保护。 |
| workspace.cleanup | 每日             | 对超保留期的终态工作区创建 durable、幂等的 pending-cleanup plan/inventory；不会直接删除。                                             |

每个 pending plan 记录 exact ID、路径、fingerprint、计划时间、取消/失败/supersession、确认尝试和 journal identity。确认 API 会重新校验当前 exact plan、完整待清理集合、任务不在运行态、托管归属和路径边界；失败会基于同一 journal 恢复，而不会重复成功步骤。

### 2.2 手动清理

- 已实现：workspace 的 pending-cleanup plan，以及案例的“完整数据备份 → exact inventory plan → 显式确认/取消”流程。
- 已实现：设置页「本地存储用量」按类别显示项目数、总量、保留/保护与自动可回收估算；IPC 只返回聚合数据，不含资源 ID、文件名或路径。总量、自动可回收、保留/保护分别携带 byte-estimate basis：filesystem bytes、cases / tickets / audit canonical JSON 的 serialized logical bytes 或 unknown；preferences 使用受管配置文件的 filesystem bytes；空子集显示确定的 `0 B`，mixed 汇总不伪装成统一磁盘占用。
- 已实现：应用托管的 diagnostics、repository-clones 与默认 reports root 可通过 opaque handle、绑定 generation fingerprint / root identity 的 exact-inventory digest、主机原生显式确认和备份进行选择性清理；Renderer 的 `confirmed` 不能授权删除，主进程会从 fresh preview 重建无路径 aggregate 后请求主机确认。inventory 会排除符号链接根/树，确认时重新验证根目录、路径边界与 generation。不会列出或删除 `AppConfig.repositories[].path`、用户配置的外部 reports root 或非托管对象。
- 已实现：source-index 已作为 `source-index` 可重建资源接入通用 lifecycle inventory、opaque manual cleanup、durable claim/journal 与主机确认；清理由共享 `SourceIndexService.clear()` 在串行临界区执行 expected generation CAS，并在同一原子 snapshot 中持久化 operation tombstone；只移除该仓库的 symbols / vectors / fingerprint，不备份，也不会删除源码、仓库配置或 clone 缓存。直接 `index.clear { repoId }` 兼容入口仍保留。
- 已实现：audit 已接入 high-watermark JSONL archive 与 transactional receipt destructive bridge；tickets 已接入 retention-aware exact inventory 与 transactional receipt destructive bridge；preferences 已接入完整备份、allowlist generation 复验与多文件 rollback destructive bridge；数据库数据以 512 行批次异步汇总并按写入 revision 缓存 logical bytes / generation digest，写入期间漂移会重算；preferences 仅统计 allowlist 内的普通文件，以 no-follow 文件句柄流式哈希内容，并在读取前后复验 root/file identity，拒绝 symlink root/file。自动 N2 attachments 已迁入应用根目录下的 0700 私有 artifact root，并完成 filesystem-byte inventory 与 orphan destructive bridge；仍被持久化任务引用的目录保持 protected，用户手动下载目录继续排除。planned：其余 attachments 生命周期入口，以及这些对象的逐类清理按钮与可释放空间 exact-inventory 预览。
- planned：审计归档（导出该任务审计 JSON → 标记已归档 → 删除原行，归档文件保留）。

### 2.3 彻底清除（合规）

- 「抹除所有数据」：删除工作区/日志/库/案例/报告（不含用户源码与远端），需输入确认短语；执行前强制导出一次备份；全程审计（外部记录在导出包中）。

---

## 3. 删除与保护规则

| 规则       | 说明                                       |
| ---------- | ------------------------------------------ |
| 确认       | 所有删除需二次确认；批量删除展示清单       |
| 软删除优先 | Skill 已有回收站；工作区清理先入待清理清单 |
| 永不自动删 | 报告/审计/案例/工单库                      |
| 运行中保护 | 任务 RUNNING/WAITING_LOCK 的工作区永不清理 |
| 审计自身   | 清理动作全部入审计（清理对象/体积/结果）   |

---

## 4. 配置归属

- 根级 config Schema 已提供 `dataLifecycle`：`autoCleanup`、`workspaceRetentionDays`、`backupsKeep` 与 `eraseConfirmationPhrase`；类型、默认值和危险形状校验已接入。日志由同一运行时读取 `logging.retentionDays` / `logging.maxDirMb`。
- 运行时会为 logs、workspace、backups 和 tickets 构造当前 policy；`autoCleanup` 不是绕过 workspace/case 显式确认的删除开关。
- logs 已接入托管文件 retention，workspace 与 cases 各自有确认式清理流程；cases 通用 adapter 当前仅提供 inventory aggregate、稳定 generation digest 与 serialized logical-byte estimate，不提供 erase。generic selected erasure 只要选择任一 cases aggregate（包括 preview 会排除的 protected 分组），以及 generic erase-all 只要完整 inventory 中存在任一 cases resource，都会在 plan、journal、backup、audit、erase 之前 fail closed；删除仍由 `case.cleanup` 独占。设置页已有 aggregate-only 容量视图，以及 diagnostics / repository-clones / 默认 reports root / source-index 的主机原生确认式手动清理。source-index 明确为可重建免备份且大小未知；tickets、audit、preferences 已完成 inventory-only adapter，任何包含 inventory-only owner 的 selected/all generic erasure 都在 plan 和副作用前整体拒绝。attachments 已完成应用自有私有 artifact inventory 与 orphan exact cleanup；仍缺 task-referenced attachments 的终态协调，以及 tickets / audit / preferences 的 destructive bridge 与逐类清理入口。

---

## 5. 验收状态

- [ ] 总表 11 类对象保留期全部配置化并生效。
- [x] logs lifecycle 以 `logging.retentionDays` / `logging.maxDirMb` 清理托管 `.log` 普通文件；目录、符号链接和非日志文件不会自动删除。
- [x] `workspace.cleanup` 创建 durable 待清理计划；设置页展示 exact inventory，并经显式确认才删除。
- [x] 案例清理先完成完整数据备份，再创建 exact inventory plan；确认时重验 digest，`builtin` / active 案例受保护。
- [x] 运行中任务工作区受保护，路径/托管归属也会在确认时重验。
- [x] 「抹除所有数据」已有预览、主进程确认短语、审计、持久化 journal 和失败恢复；未把本地测试当作生产恢复演练。
- [x] 存储管理页提供不泄露资源身份或路径的聚合体积视图。
- [x] 应用托管 diagnostics / repository-clones / 默认 reports root 提供 opaque-handle 的选择性清理；Renderer 请求确认后，主进程从 fresh inventory 重建 path-free aggregate 并请求主机原生授权，确认前备份，确认时重验绑定 generation fingerprint / root identity 的 inventory、路径边界、符号链接根/树和 canonical target；外部 reports root 不在 inventory 中。
- [ ] attachments、audit、tickets、preferences 等对象逐类清理可用，并在删除前提供 exact-inventory 预览与确认；source-index 通用 adapter 与 tickets / audit / preferences inventory-only adapter 已完成。

---

_契约 v1。本文由 P3-18 任务产出，结论回填 refinement-backlog。_
