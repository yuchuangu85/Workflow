# 共用输入：工单标题、根因与修复方案

供 `jira-commit` 和 `jira-update` 共用。两个技能需要相同的三项信息，并采用一致的归纳方式。

## 获取工单

依次尝试以下方式，任一方式成功后即停止继续尝试：

1. **Jira MCP 工具**：如果已连接 Jira MCP 服务，使用该服务读取工单。
2. **REST API**：如果环境变量中已有 `JIRA_BASE_URL`，以及 `JIRA_EMAIL` + `JIRA_API_TOKEN` 或 `JIRA_PAT`，使用以下方式读取：

   ```bash
   # Jira Cloud（邮箱 + API 令牌）
   curl -sS -u "$JIRA_EMAIL:$JIRA_API_TOKEN" \
     "$JIRA_BASE_URL/rest/api/2/issue/<JIRA_ID>?fields=summary,description"

   # Jira Server/DC（个人访问令牌）
   curl -sS -H "Authorization: Bearer $JIRA_PAT" \
     "$JIRA_BASE_URL/rest/api/2/issue/<JIRA_ID>?fields=summary,description"
   ```

   不得输出令牌。遇到 401、403 或 404 时，视为获取失败，继续尝试下一种方式。
3. **询问用户**：请用户提供工单标题，并用自己的话说明根因和修复方案。不得编造工单内容。

工单的 `summary` 按原文作为标题，只去掉末尾的空白和句点，不做其他改写。

## 归纳根因

说明缺陷为何发生。如果有代码差异（`git diff`、`git diff --staged` 或用户指定的提交范围），结合工单描述与**实际代码变更**归纳根因。用一到两句话指出具体的错误条件、缺失的判空或不当的生命周期回调，不要只是重复问题现象。

当工单描述与代码差异不一致时，以代码为准。

## 归纳修复方案

说明此次变更如何修复问题。用一到两句话，结合实际代码指出修改的方法或类，以及修改后的行为。

## 无法归纳时

如果工单和代码差异都无法说明原因，询问用户。不要填入看似合理但没有依据的内容。

## 输出语言

根因和修复方案应与工单描述使用相同语言：中文工单使用中文表述。无论采用哪种语言，模板中的固定行都保持原样。

## 保持两个技能一致

如果同一会话中为同一工单调用这两个技能，两份输出必须复用完全相同的根因和修复方案文本。Jira 评论与提交说明不能对同一修复作出不同描述。
