# Skill 变量目录全集（P0-5 契约）

> 定义 Skill 模板可引用的全部上下文变量：类型、示例、可用节点、渲染规则。prompt 模板内用 `$ticket.key` 写法，commentTemplate 内用 `{{ticket.key}}` 写法——两者指向同一目录、语义等价。config-schema 语义校验（variables 字段）以本目录为唯一依据。
>
> 文档类型：实现契约（v1）
> 实现状态：9 组、60 个变量及渲染/校验逻辑已落地；生产 Manifest 校验和 N11/N15 渲染入口均按 bindTo 强制节点 scope，越界变量 fail closed。
> 验证依据：`packages/skill-engine/src/catalog.ts`、`render.ts`、`validate.ts` 及对应测试。
> 已确认决策：**未知变量渲染为空 + 告警（测试渲染标红）**

---

## 1. 总则

| 规则     | 说明                                                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 来源     | 任务运行时上下文（主设计 §5 数据模型 + 各节点产出），渲染时由 Skill 引擎注入                                                                                   |
| 写法     | prompt：$ticket.key；commentTemplate：{{ticket.key}}；等价                                                                                                     |
| 类型渲染 | string 直出；string[] 默认 ", " 连接；number/bool 转字符串；object 不可直接渲染（必须取子字段）                                                                |
| 缺失值   | 任务无该值（如 n12.commit 阶段无 $commit.hash）→ 渲染为空字符串；rules.required 引用缺失 → 校验失败并提示                                                      |
| 未知变量 | 目录外变量 → **渲染为空 + 告警**（已确认）；测试渲染页标红定位                                                                                                 |
| scope    | `all` / `commit` / `transition` 与源码一致；生产 `validateManifest` 和 N11/N15 渲染入口按 bindTo 强制 scope，越界变量拒绝执行 |
| 过滤器   | v1 不提供（数组 join 为默认行为）；v2 预留                                                                                                                     | join / | upper / | truncate |

---

## 2. $ticket（工单）— 全部节点可用（scope=all）

| 变量                    | 类型     | 说明             | 示例                                    |
| ----------------------- | -------- | ---------------- | --------------------------------------- |
| $ticket.key             | string   | 单号             | MX-1234                                 |
| $ticket.title           | string   | 标题             | 启动时偶发崩溃                          |
| $ticket.type            | string   | 类型             | Bug                                     |
| $ticket.status          | string   | Jira 状态        | Open                                    |
| $ticket.priority        | string   | 优先级           | P1                                      |
| $ticket.assignee        | string   | 指派人           | zhangsan                                |
| $ticket.reporter        | string   | 报告人           | lisi                                    |
| $ticket.project         | string   | 项目 key         | MX                                      |
| $ticket.components      | string[] | 组件             | ["启动", "登录"]                        |
| $ticket.labels          | string[] | 标签             | ["crash"]                               |
| $ticket.fixVersions     | string[] | 修复版本         | ["8.3.0"]                               |
| $ticket.affectsVersions | string[] | 影响版本         | ["8.2.0"]                               |
| $ticket.descriptionMd   | string   | 描述（Markdown） | 复现步骤…                               |
| $ticket.environment     | string   | 环境字段         | Android 14 折叠屏                       |
| $ticket.url             | string   | 工单链接         | https://jira.example.com/browse/MX-1234 |

---

## 3. $task（任务）— 全部节点可用（scope=all）

| 变量             | 类型   | 说明                | 示例                       |
| ---------------- | ------ | ------------------- | -------------------------- |
| $task.id         | string | 任务 ID             | task_MX-1234_20250101T0910 |
| $task.traceId    | string | 追踪 ID（日志分册） | task_MX-1234_20250101T0910 |
| $task.node       | string | 当前节点            | N12                        |
| $task.startedAt  | string | 开始时间 ISO        | 2025-01-01T09:10:00Z       |
| $task.finishedAt | string | 完成时间 ISO        | 2025-01-01T10:20:00Z       |
| $task.durationMs | number | 总耗时              | 4200000                    |

---

## 4. $analysis（分析结论）— 仅 n12.commit（scope=commit）

| 变量                      | 类型   | 说明         | 示例                        |
| ------------------------- | ------ | ------------ | --------------------------- |
| $analysis.category        | string | 故障分类     | crash                       |
| $analysis.confidence      | number | 置信度 0~1   | 0.92                        |
| $analysis.primaryAgent    | string | 主分析 Agent | crash                       |
| $analysis.topHypothesis   | string | 首要根因假设 | LaunchTask 并发回调触发 NPE |
| $analysis.hypothesesCount | number | 假设条数     | 2                           |
| $analysis.suspectsCount   | number | 嫌疑点数     | 3                           |
| $analysis.topSuspect      | string | 首要嫌疑点   | main-app:LaunchTask.kt:87   |

---

## 5. $evidence（证据）— 仅 n12.commit（scope=commit）

| 变量                | 类型     | 说明             | 示例                             |
| ------------------- | -------- | ---------------- | -------------------------------- |
| $evidence.summary   | string   | 证据摘要         | logcat 08:12:33 FATAL LaunchTask |
| $evidence.refs      | string[] | 证据引用 ID 列表 | ["log#42", "blame#a1b2"]         |
| $evidence.refsCount | number   | 引用数           | 2                                |

---

## 6. $plan（修复方案）— 仅 n12.commit（scope=commit）

| 变量             | 类型     | 说明       | 示例                   |
| ---------------- | -------- | ---------- | ---------------------- |
| $plan.strategy   | string   | 方案标识   | A                      |
| $plan.summary    | string   | 方案摘要   | 加空判断保护           |
| $plan.rootCause  | string   | 根因结论   | 配置未就绪时被并发回调 |
| $plan.files      | string[] | 改动文件   | ["LaunchTask.kt"]      |
| $plan.filesCount | number   | 改动文件数 | 1                      |
| $plan.risk       | string   | 影响面评估 | 低：仅启动路径         |
| $plan.testPlan   | string   | 测试建议   | 覆盖冷启动场景         |
| $plan.diffStat   | string   | 变更统计   | +12 -3                 |

---

## 7. $commit（提交）— 仅 n16.transition（scope=transition；n12.commit 阶段尚未提交）

| 变量              | 类型   | 说明         | 示例                   |
| ----------------- | ------ | ------------ | ---------------------- |
| $commit.hash      | string | 完整 hash    | a1b2c3d4e5f6…          |
| $commit.shortHash | string | 短 hash      | a1b2c3d                |
| $commit.subject   | string | 提交标题     | 修复启动时偶发 NPE     |
| $commit.message   | string | 完整 message | fix(MX-1234): …        |
| $commit.branch    | string | 分支         | fix/MX-1234-launch-npe |
| $commit.repoId    | string | 仓库 id      | main-app               |
| $commit.author    | string | 提交人       | zhangsan               |
| $commit.pushedAt  | string | 推送时间 ISO | 2025-01-01T09:50:00Z   |

---

## 8. $verify（验证）— 仅 n16.transition（scope=transition）

| 变量                  | 类型    | 说明                 | 示例                              |
| --------------------- | ------- | -------------------- | --------------------------------- |
| $verify.verifier      | string  | 验证人               | zhangsan                          |
| $verify.passed        | boolean | 是否通过             | true                              |
| $verify.finishedAt    | string  | 验证完成时间 ISO     | 2025-01-01T10:10:00Z              |
| $verify.buildResult   | string  | 构建结果             | 通过                              |
| $verify.testResult    | string  | 测试结果             | 12/12 通过                        |
| $verify.diffReviewed  | boolean | diff 复核完成        | true                              |
| $verify.checklistText | string  | 验证清单预格式化文本 | 构建通过；单测通过；diff 复核完成 |

---

## 9. $transitions（走单上下文）— 仅 n16.transition（scope=transition）

| 变量                        | 类型     | 说明                 | 示例                |
| --------------------------- | -------- | -------------------- | ------------------- |
| $transitions.available      | string[] | 可达 transition id   | ["21", "31"]        |
| $transitions.availableNames | string[] | 可达 transition 名称 | ["Resolve", "Done"] |
| $transitions.requiredFields | string[] | 必填字段             | ["resolution"]      |

---

## 10. $runtime（运行时）— 全部节点可用（scope=all）

| 变量                   | 类型   | 说明         | 示例                 |
| ---------------------- | ------ | ------------ | -------------------- |
| $runtime.now           | string | 渲染时刻 ISO | 2025-01-01T09:10:02Z |
| $runtime.user          | string | 当前用户     | zhangsan             |
| $runtime.clientVersion | string | 客户端版本   | 0.1.0                |

---

## 11. 渲染示例（默认走单评论）

commentTemplate（主设计 §13.2）：

```text
已修复并验证：commit {{commit.shortHash}}（分支 {{commit.branch}}）。验证人：{{verify.verifier}}。测试：{{verify.testResult}}
```

渲染结果（变量齐全时）：

```text
已修复并验证：commit a1b2c3d（分支 fix/MX-1234-launch-npe）。验证人：zhangsan。测试：12/12 通过
```

- 缺失示例：n12.commit 阶段引用 {{commit.hash}} → 输出空字符串并告警「变量缺失：commit.hash（当前节点尚无该值）」。

---

## 12. 验收标准

- [x] 目录内全部变量可查（类型/示例/可用节点齐全），共 9 组 60 个变量（与 `VARIABLE_CATALOG` 一致）
- [x] 未知变量渲染为空且告警；测试渲染页标红定位（S18 SkillPage 测试渲染展示告警）
- [x] 缺失变量渲染为空；rules.required 引用缺失给出校验错误（S18 render.ts）
- [x] 数组默认 ", " join；{{}} 与 $ 两种写法等价（S18 render 单测）
- [x] config-schema 的 variables 校验以本目录为唯一依据（S18 validate.ts 语义校验）
- [x] 生产 Manifest 验证与渲染入口按 bindTo 强制 scope（`semanticValidate` + N11/N15 `enforceScope`）

---

_契约 v1。本文由 P0-5 任务产出（已确认：未知变量渲染为空+告警），结论回填 refinement-backlog。_
