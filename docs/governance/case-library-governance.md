# 案例库冷启动与治理（P2-12）

> 案例库（Agent 分册 §7.3 长期记忆 + toolbox `memory.caseSearch`）用于在不保存原始用户日志的前提下复用已验证的故障处理摘要。默认策略：**内置种子案例、只注入高相关案例、降权或排除而非静默删除**。
>
> 状态：核心存储、种子、蒸馏、检索、治理调度与备份导入/导出已实现；案例可经“完整数据备份 → 持久化 exact inventory plan → 显式 confirm/cancel”安全清理。Settings 已提供 aggregate-only、只读的案例库运营指标视图；`pnpm case:backup-drill` 已提供隔离、本地、机器可读的备份/恢复演练，证据范围明确为 `supported-import-surface` 并标记 `productionQualification: not_run`；通用 lifecycle 的 inventory-only adapter 已完成，但 destructive bridge 仍未接入，真实生产恢复演练仍属 planned / 未实现。关联：Agent 分册 §7.3、toolbox 契约 §6、P2-11 评测集、P1-8 调度器。
>
> 实现依据（2026-09-17）：`CaseDao`、`bootstrapBuiltinCaseLibrary`、`TaskRegistry`、`scheduler-runtime` 与 `data-backup-handlers`。本文件只陈述本地实现和自动化测试覆盖，不把真实业务质量、生产备份恢复或远端服务验证写为已通过。

---

## 1. 案例结构

`case_summary` 保存受限摘要、路线决策、质量、状态、命中统计与可选 embedding；入库字段受长度、枚举、向量维数和时间戳校验约束。

```json
{
  "id": "case-0001",
  "evidenceSignature": "NPE+LaunchTask.kt",
  "category": "crash",
  "routeDecision": { "primary": ["crash"], "confidence": 0.92 },
  "rootCause": "配置未就绪时并发回调触发",
  "solution": "回调入口增加状态判断",
  "outcome": "verified",
  "quality": 3,
  "source": "auto",
  "status": "active",
  "createdAt": "2025-01-01T10:20:00Z"
}
```

- outcome：`verified`、`rejected`、`aborted`。
- source：`builtin`、`auto`、`manual`。
- status：`active`、`needs_review`、`excluded`；负质量和污染案例被排除。

---

## 2. 冷启动与种子

| 策略         | 当前行为                                                                 |
| ------------ | ------------------------------------------------------------------------ |
| 空库降级     | 检索为空时不阻断路由或任务执行；不会伪造案例上下文。                     |
| 内置种子     | 主进程装配时幂等写入 21 条无用户数据的 `builtin` 案例。                  |
| 真实案例覆盖 | 同证据签名与标准化根因相同的蒸馏会更新既有案例，而非无限重复插入。       |
| UI/指标      | Settings 的“案例库”模块提供只读 aggregate：总量、来源/状态/结果分布、质量桶、待复核、累计命中、闭区间最近 30 天命中案例数和时间边界；不返回案例 ID、正文、证据、标签、路由决策、embedding 或路径。 |

---

## 3. 入库、脱敏与质量

| 项         | 当前行为                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| 蒸馏时机   | 仅经验证完成且持久化安全的任务摘要可进入案例库；不因普通中止或未验证结果自动保存。                     |
| 持久化边界 | 保存前对 token、JWT、云密钥、URL、邮箱、账号与 Unix/Windows/UNC 路径脱敏；无法安全净化的摘要拒绝入库。 |
| 路线元数据 | 仅保留 allowlisted Agent ID；不保存原始 evidence references。                                          |
| 质量与污染 | 质量可被调整；负质量、污染案例会被排除，源码变更会降权并标记 `needs_review`。                          |
| 去重       | 相同 evidence signature 和标准化根因复用既有记录。                                                     |

---

## 4. 检索、注入与归因

| 项       | 当前行为                                                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 注入量   | 固定 Top-K 3。                                                                                                                   |
| 阈值     | similarity 必须 ≥0.6。                                                                                                           |
| 注入内容 | 仅根因、方案、结果等已脱敏摘要；不注入原始日志。                                                                                 |
| 命中     | 记录命中时间和次数。                                                                                                             |
| 负向反馈 | 只有持久化的 selected-case influence 和结构化 `recallAttribution` 同时存在时才对案例降权；无归因时只审计，不作 blanket penalty。 |
| 主动检索 | `toolbox memory.caseSearch` 使用同一 CaseDao 检索边界。                                                                          |

---

## 5. 治理、备份与尚缺能力

| 项           | 当前行为或缺口                                                                                                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 周期治理     | 调度器执行 `case.governance`：处理过期命中、矛盾、降权、排除和待审核状态，并写入审计。                                                                                                                                    |
| 污染/矛盾    | 可显式标记污染；相同 signature 的冲突根因需要人工复核。                                                                                                                                                                   |
| 导出/导入    | 应用数据备份包含 `case_summary`；根 JSON 与 included 目录 JSON 会结构化清洗，非 JSON 内容执行 1 MiB 有界凭据扫描，symlink/特殊文件/越界目标 fail closed，不能安全检查的文件显式排除；原始 `storage.db` 以敏感应用数据标记。导入执行严格 manifest allowlist/SHA/SQLite 校验；源文件先 no-follow 快照到私有 staging。immutable rollback copy、逐项恢复 journal、fsync 和 DB commit marker 支持失败/中断恢复，保留碰撞的本机 skills/agents/reports 文件和其他本机数据。                                                                                                                                             |
| 安全清理     | 仅非 `builtin`、`needs_review` / `excluded` 且过期的案例可进入预览；创建清理计划前必须完成完整数据备份。确认请求带 plan ID、exact inventory digest 与 `confirmed: true`，漂移时拒绝删除并要求刷新；取消和已完成结果幂等。 |
| 完整生命周期 | CaseDao 专用、人工确认的 `case.cleanup` 仍是唯一删除权威。通用 `cases` lifecycle 已完成 inventory-only aggregate：按 cleanup-eligible / builtin / active / other-protected 分组，提供稳定 generation digest 与序列化逻辑大小；selected cleanup-eligible destructive bridge 已完成；protected 分组/erase-all bridge 与基于版本、源码 rename 的自动 feed 仍未完成。generic selected erasure 只要选择任一 cases aggregate（包括 preview 会排除的 protected 分组）即整体 fail closed；generic erase-all 只要发现任一 cases inventory resource 也会在 plan / journal / backup / audit / erase 前 fail closed。 |
| 运营度量     | Settings 已展示来源/状态/结果/质量/待复核/累计与近期命中 aggregate；case hit rate 和采纳后 G1 改善仍需任务影响指标。隔离本地备份恢复 drill 已通过，真实生产恢复演练仍未执行。                                                                                                                                                     |

---

## 6. 验收状态

- [x] 空库检索不阻断任务；21 条内置种子幂等加载。
- [x] 受限摘要蒸馏、脱敏、Top-K 3、0.6 阈值和归因保护有回归测试。
- [x] 质量降权、排除、`needs_review`、治理调度和案例备份导入/导出有本地自动化覆盖。
- [x] 案例清理需要完整数据备份、持久化 exact inventory、digest 确认与显式取消；`builtin` 和 active 案例不进入候选项。
- [ ] `cases` lifecycle inventory-only adapter 已完成；selected cleanup-eligible destructive bridge 已完成；protected/erase-all bridge 与真实生产备份恢复演练仍未完成。只读运营指标视图和 `mx.case-library-backup-drill.v1` 本地隔离演练已完成。

---

_实现状态在 2026-09-17 校准；本地 drill 不替代外部生产验证，生产资格必须另附独立证据。_
