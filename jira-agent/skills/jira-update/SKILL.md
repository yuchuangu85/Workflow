---
name: jira-update
description: >-
  生成解决缺陷时填写到 Jira 工单中的正文，包含根因、修复方案、测试建议和测试报告四部分，根因与方案依据工单和实际代码变更归纳。
  当用户要求更新、解决或评论 TCT-1234 等 Jira 工单时使用。
  如需本地代码提交或生成 Git 提交说明，改用 git-commit；两者不共享工单查询流程或提交模板。
---

# Jira 工单解决说明

生成解决缺陷时**写入 Jira 工单**的完整正文。唯一必填输入是 Jira 工单号。

如需本地代码提交或生成 Git 提交说明，改用 [git-commit](../git-commit/SKILL.md)。该技能仅依据本地代码差异提交代码，不需要 Jira 工单号，也不查询或更新工单。本技能的工单信息与归纳规则见 `references/shared-inputs.md`，不作为代码提交的前置条件。

## 处理流程

### 1. 获取 Jira 工单号

从用户消息中提取工单号（匹配模式为 `[A-Z][A-Z0-9]+-\d+`，例如 `TCT-1234`）。如果未提供，先询问并停止后续处理。

### 2. 收集根因与修复方案

按照 `references/shared-inputs.md` 获取工单信息，并归纳根因与修复方案。

### 3. 填充模板

读取 `templates/jira-comment.txt`，替换以下占位符：

| 占位符 | 内容 |
| --- | --- |
| `{{ROOT_CAUSE}}` | 归纳出的根因 |
| `{{SOLUTION}}` | 归纳出的修复方案 |

其他内容均为固定格式，必须逐字节保留，包括四个 `[...]:` 标签、`按照 defect 步骤测试`、`本地测试ok`，以及各部分之间的**三个空行**。空行也是格式的一部分，不得合并。

### 4. 输出

将完整正文输出到普通围栏代码块中，供用户粘贴到 Jira。

不要自动发布到 Jira。只有用户要求发布，并且已有 Jira MCP 工具或 `references/shared-inputs.md` 所述 REST 凭据时，才考虑写入；写入前先确认目标工单与字段。共享工单系统的写操作会影响外部状态，发错工单的评论会被整个团队看到。

## 输出示例

```
[Root Cause]:
BluetoothAdapter 为 null 时未做判空，直接调用 getName() 抛 NPE。




[Solution]:
在 updateBluetoothSummary() 中增加 adapter 判空，null 时显示默认摘要。




[Test Suggestion]:
按照 defect 步骤测试




[Test Report]:
本地测试ok
```
