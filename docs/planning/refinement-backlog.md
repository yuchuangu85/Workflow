# 待细化与补充清单（Refinement Backlog）

> 本文件保留未完成的治理与外部验收项；代码实现和具体验收缺口统一见[实现 TODO](implementation-todo.md)。文档整理日期：2026-10-29，本次不改变任何未完成项的状态。
>
> 原清单中的 `[x]` 仅表示“对应设计文档已产出”，不等于代码实现或验收完成。已完成的文档产出流水账不再重复维护，设计、契约和验收规范均保留在[文档总索引](../README.md)。

## 未完成统计

- 当前保留 **2 条未勾选项**：1 条 v2 延期安全项、1 条外部验证矩阵。
- 外部矩阵与实现 TODO 的 Jira、Application Skill、Provider、三平台及发布验收部分重叠，不直接累加为独立功能数。
- S-6 是单独的延期安全能力，不能因外部矩阵验收或设计文档产出而关闭。

## 安全缺口（P3-17 威胁模型产出）

- [ ] S-6 MCP 服务器/插件签名校验（v2 预留）

安全项 S-1~S-5 和 S-7 的边界与已有证据由[威胁模型](../security/threat-model.md)维护；本页不再复制一份完成记录。

## 工程管理（持续）

- [ ] 23. 外部验证矩阵：三平台安装、Jira Cloud/Server/DC、MCP 协议版本与真实端点验证

验收依据：[性能与兼容性](../quality/performance-compatibility.md)、[Application Skill 验收](../quality/application-skill-runtime-validation.md)、[真实 Agent Provider E2E](../contracts/agent-provider-e2e.md)、[Jira Cloud 契约](../../packages/jira-client/CLOUD-CONTRACT.md)、[测试目录](../quality/test-case-catalog.md)。本地 fixture/mock、skip 或仅有 harness 不构成真实目标环境通过证据。

## 维护约定

- 保留现有 S-6、23 编号，避免已有设计文档失去对应关系。
- 新的代码实现缺口登记到实现 TODO；未决设计选择登记到[ADR 索引](../adr/README.md)，不在多份进度清单重复维护。
- 完成外部验收时记录平台、目标版本、命令或测试、结果和日期，再更新对应复选框。
