---
name: jira-commit
description: >-
  根据 Jira 工单号，按团队缺陷提交模板生成 Git 提交说明，包含标题、根因、修复方案、测试建议和工单关闭标记。
  当用户提供 TCT-1234 等工单号并要求生成提交说明，或为该工单提交代码时使用。
  如需生成 Jira 工单评论或解决说明正文，改用 jira-update。
---

# Jira 缺陷提交说明

为 Jira 缺陷工单生成 Git 提交说明。唯一必填输入是 Jira 工单号。

如需生成**写入 Jira 工单**的正文（包含 `[Test Report]` 的文本块），改用 `jira-update` 技能。两者的根因与修复方案必须保持相同表述，详见 `references/shared-inputs.md`。

## 处理流程

### 1. 获取 Jira 工单号

从用户消息中提取工单号（匹配模式为 `[A-Z][A-Z0-9]+-\d+`，例如 `TCT-1234`）。如果未提供，先询问并停止后续处理。

### 2. 收集工单标题、根因与修复方案

按照 `references/shared-inputs.md` 获取工单信息，并归纳根因与修复方案。

### 3. 填充模板

读取 `templates/commit-message.txt`，替换以下占位符：

| 占位符 | 内容 |
| --- | --- |
| `{{JIRA_ID}}` | 大写的 Jira 工单号 |
| `{{JIRA_TITLE}}` | 按原文保留的工单摘要 |
| `{{ROOT_CAUSE}}` | 归纳出的根因 |
| `{{SOLUTION}}` | 归纳出的修复方案 |

其他内容均为固定格式，必须逐字节保留，包括带全角句号的 `[Root Cause] TCT-Requirement implementation error。`，以及 `[Test Suggestion] 按照 defect 步骤测试`。

### 4. 输出

将完整提交说明输出到普通围栏代码块中。

只有用户明确要求提交代码时才执行 `git commit`。执行时，先把提交说明写入临时文件，再使用 `git commit -F <file>`，完成后删除临时文件。说明包含多行文本和特殊字符，不要使用容易产生引号转义问题的 `-m` 传参方式。

## 输出示例

```
fix(TCT-1234): 关闭蓝牙时设置页面崩溃

[Root Cause] TCT-Requirement implementation error。

[details] BluetoothAdapter 为 null 时未做判空，直接调用 getName() 抛 NPE。

[Solution] 在 updateBluetoothSummary() 中增加 adapter 判空，null 时显示默认摘要。

[Test Suggestion] 按照 defect 步骤测试

Closes TCT-1234
```
