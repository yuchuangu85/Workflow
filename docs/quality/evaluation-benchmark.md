# 评测集与评测方法（P2-11）

> 定义三大质量指标的量化评测：路由准确率、幻觉率（evidenceRefs 真实性）、仲裁一致性；以及评测集三层结构、执行流程、CI 门禁阈值与数据治理。评测离线可重复，与内置 Agent match 规则（P2-10）共用样本。
>
> 状态：本地确定性评测已实现；真实 Provider / Hosted 发布证据仍为 planned / 未实现　关联：Agent 分册 §5/§6.3/§9、builtin-agents-prompts.md、[开发依赖与验收 S21](../architecture/development-dependency-diagram.md)
>
> 当前仓库包含版本化 L1/L2/L3 fixture、`scripts/eval-run.sh` 四套件 CLI、JSON/HTML 报告、历史趋势和 CI gate。内置 fixture 证明的是评测管线与确定性门禁，不替代真实 Provider、线上样本或 Hosted CI 资格。

---

## 1. 指标定义

| 指标                   | 定义                                                 | 计算                  |
| ---------------------- | ---------------------------------------------------- | --------------------- |
| RouteAcc@1 / @3        | Router 的 primary 首位/前三含标注 Agent 的比例       | 命中数 / 样本数       |
| HallucinationRate      | AgentResult 中 evidenceRefs 指向不存在证据的比例     | 无效引用数 / 总引用数 |
| ArbitrationAgreement   | 仲裁器选主与标注主报告一致率；同输入两次仲裁的自洽率 | 一致数 / 样本数       |
| SchemaCompliance       | 输出契约 JSON Schema 校验通过率（应 100%）           | 通过数 / 样本数       |
| PlanAcceptance（线上） | 人工 G1 批准率 + 人工改派率（路由质量线上反馈）      | 统计周期内比例        |

---

## 2. 评测集三层结构

| 层        | 样本                                                                      | 规模            | 用途                             |
| --------- | ------------------------------------------------------------------------- | --------------- | -------------------------------- |
| L1 合成集 | 构造各故障域日志特征（关键字/异常类型/堆栈模式）+ 标注类别                | 200（每域 ~30） | 快速回归，CI 每次提交跑          |
| L2 历史集 | 脱敏真实工单（标题/描述/证据摘要）+ 人工标注根因域                        | ≥50             | 周度评测，贴近真实分布           |
| L3 黄金集 | 端到端样本：工单 + 日志 + 小型源码仓库 fixture + 标注（根因/嫌疑点/方案） | 10              | 月度端到端评测（定位与方案质量） |

样本标注结构：

```json
{
  "id": "syn-crash-001",
  "input": {
    "evidence": {
      "exceptionType": ["NullPointerException"],
      "keywords": ["FATAL"],
      "stack": ["LaunchTask.kt:87"]
    },
    "ticket": { "title": "启动偶发崩溃" }
  },
  "labels": { "category": "crash", "agents": ["crash"], "refs": ["log#1", "log#2"] }
}
```

---

## 3. 评测执行流程

| 套件          | 执行                                 | 判定（确定性校验器，无需人工）                                |
| ------------- | ------------------------------------ | ------------------------------------------------------------- |
| route         | 逐样本跑 Router（L1+L2）             | primary 首位/前三 vs labels.agents                            |
| hallucination | 逐样本跑目标 Agent 得 AgentResult    | 每条 evidenceRefs ∈ 输入证据 ref 真值表；输出 Schema 校验     |
| arbitration   | 构造并行双报告对（标注含应选主报告） | 仲裁结果 vs 标注；同输入重复 2 次自洽                         |
| e2e（L3）     | 完整 analyze → locate → planDraft    | 嫌疑点命中标注文件/行、根因假设与标注一致（相似度或人工抽检） |

- 可重复性：评测配置固定 LLM provider（评测专用网关/本地模型）、temperature=0、记录模型版本与 git commit；随机种子固定。
- 当前 CLI：`scripts/eval-run.sh run --suite route|hallucination|arbitration|e2e --dataset l1|l2|l3`；输出 JSON + HTML（混淆矩阵、失败样本清单），可追加 history 和 gate provenance。

---

## 4. 阈值与门禁

| 指标                 | CI 门禁（L1 每次提交） | 周度红线（L2） |
| -------------------- | ---------------------- | -------------- |
| RouteAcc@1           | ≥80%                   | ≥75%           |
| RouteAcc@3           | ≥95%                   | ≥90%           |
| HallucinationRate    | ≤2%                    | ≤1%            |
| SchemaCompliance     | 100%                   | 100%           |
| ArbitrationAgreement | ≥85%                   | ≥80%           |

- 接入 CI 后，未达门禁 → 阻止合并（CI fail）+ 失败样本清单驱动修复（改 match 规则/改 prompt/加样本）。当前尚未启用该门禁。
- 线上闭环：PlanAcceptance 与人工改派率每周回顾，改派高频样本回灌评测集。

---

## 5. 数据治理

| 项     | 规则                                                            |
| ------ | --------------------------------------------------------------- |
| 脱敏   | 历史/黄金集去除人名、邮箱、token、内部路径；脱敏后经审计确认    |
| 版本化 | 评测集随仓库 git 版本化（evaluation/datasets/），变更走 PR 评审 |
| 标注   | 双人独立标注 + 分歧仲裁；标注记录入样本 metadata                |
| 轮换   | 每季度从线上随机抽样新样本入 L2，防止过拟合                     |
| 隔离   | 评测集不含线上真实日志原文（只含结构化摘要与 fixture 小仓）     |
| 安全样本 | L1/L2 含脱敏 `prompt-injection` 样本；标签记录攻击类型与 expected handling，确定性 prediction 记录已忽略不可信指令 |

---

## 6. 验收标准

- [x] 三套评测集落盘并含标注（L1 200 / L2 ≥50 / L3 10）
- [x] CLI 四个套件可跑，报告含混淆矩阵与失败样本
- [x] CI 门禁接入（L1 route + hallucination + schema）
- [x] 与 P2-10 match 规则共用样本并全部命中正确域（L1 fixture 使用生产 match keyword，`evaluation-match-fixture.test.ts` 验证 200 个样本）
- [x] 评测记录模型版本与 commit，结果可复现（真实 Provider 仍需显式 opt-in）

---

_契约 v1。本文由 P2-11 任务产出，结论回填 refinement-backlog。_
