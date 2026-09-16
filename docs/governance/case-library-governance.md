# 案例库冷启动与治理（P2-12）

> 案例库（Agent 分册 §7.3 长期记忆 + toolbox `memory.caseSearch`）用于在不保存原始用户日志的前提下复用已验证的故障处理摘要。默认策略：**内置种子案例、只注入高相关案例、降权或排除而非静默删除**。
>
> 状态：核心存储、种子、蒸馏、检索、治理调度与备份导入/导出已实现；全库生命周期清理、业务指标与生产恢复演练仍属 planned / 未实现。关联：Agent 分册 §7.3、toolbox 契约 §6、P2-11 评测集、P1-8 调度器。
>
> 实现依据（2026-09-16）：`CaseDao`、`bootstrapBuiltinCaseLibrary`、`TaskRegistry`、`scheduler-runtime` 与 `data-backup-handlers`。本文件只陈述本地实现和自动化测试覆盖，不把真实业务质量、生产备份恢复或远端服务验证写为已通过。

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

| 策略 | 当前行为 |
| --- | --- |
| 空库降级 | 检索为空时不阻断路由或任务执行；不会伪造案例上下文。 |
| 内置种子 | 主进程装配时幂等写入 21 条无用户数据的 `builtin` 案例。 |
| 真实案例覆盖 | 同证据签名与标准化根因相同的蒸馏会更新既有案例，而非无限重复插入。 |
| UI/指标 | 当前没有专门的案例库管理页、空库提示或质量仪表盘；这些仍是后续产品工作。 |

---

## 3. 入库、脱敏与质量

| 项 | 当前行为 |
| --- | --- |
| 蒸馏时机 | 仅经验证完成且持久化安全的任务摘要可进入案例库；不因普通中止或未验证结果自动保存。 |
| 持久化边界 | 保存前对 token、JWT、云密钥、URL、邮箱、账号与 Unix/Windows/UNC 路径脱敏；无法安全净化的摘要拒绝入库。 |
| 路线元数据 | 仅保留 allowlisted Agent ID；不保存原始 evidence references。 |
| 质量与污染 | 质量可被调整；负质量、污染案例会被排除，源码变更会降权并标记 `needs_review`。 |
| 去重 | 相同 evidence signature 和标准化根因复用既有记录。 |

---

## 4. 检索、注入与归因

| 项 | 当前行为 |
| --- | --- |
| 注入量 | 固定 Top-K 3。 |
| 阈值 | similarity 必须 ≥0.6。 |
| 注入内容 | 仅根因、方案、结果等已脱敏摘要；不注入原始日志。 |
| 命中 | 记录命中时间和次数。 |
| 负向反馈 | 只有持久化的 selected-case influence 和结构化 `recallAttribution` 同时存在时才对案例降权；无归因时只审计，不作 blanket penalty。 |
| 主动检索 | `toolbox memory.caseSearch` 使用同一 CaseDao 检索边界。 |

---

## 5. 治理、备份与尚缺能力

| 项 | 当前行为或缺口 |
| --- | --- |
| 周期治理 | 调度器执行 `case.governance`：处理过期命中、矛盾、降权、排除和待审核状态，并写入审计。 |
| 污染/矛盾 | 可显式标记污染；相同 signature 的冲突根因需要人工复核。 |
| 导出/导入 | 应用数据备份包含 `case_summary`，经校验的导入保留本机额外数据并合并备份记录。 |
| 完整生命周期 | 案例专用的保留/清理任务、基于版本与源码 rename 的自动 feed、存储管理 UI 仍未完成。 |
| 运营度量 | case hit rate、采纳后 G1 改善、质量分布仪表盘和生产恢复演练仍未完成。 |

---

## 6. 验收状态

- [x] 空库检索不阻断任务；21 条内置种子幂等加载。
- [x] 受限摘要蒸馏、脱敏、Top-K 3、0.6 阈值和归因保护有回归测试。
- [x] 质量降权、排除、`needs_review`、治理调度和案例备份导入/导出有本地自动化覆盖。
- [ ] 案例专用的生产保留/清理、存储管理 UI、运营指标和真实生产备份恢复演练。

---

_实现状态在 2026-09-16 校准；外部生产验证必须另附独立证据。_
