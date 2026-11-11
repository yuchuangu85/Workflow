---
name: jira-comment
description: >-
  根据用户确认的问题归属选择 Jira comment 模板：本项目原因且已提交解决方案时使用项目内模板，非本项目问题时使用非项目模板。
  无法确定问题归属时先返回二选一，不得擅自生成或提交评论；本技能不负责代码提交、保存修复记录、状态流转或推送。
---

# Jira 评论

本技能只处理 Jira comment（Jira 评论）：先确认问题是否由当前项目负责，再选择对应模板生成评论正文。问题归属不明确时必须停止在选择阶段，不依赖模型推断或日志缺口替用户做决定，也不把生成正文当作 Jira 已更新。

对于“本项目原因且已提交解决方案”的分支，`commit <run> --confirm` 中的执行顺序固定为：

1. [git-commit](../git-commit/SKILL.md) 提交本次源码、测试和必要配置。
2. [bugfix-record](../bugfix-record/SKILL.md) 保存真实提交对应的修复记录。
3. 宿主调用 `skills/jira-bugfix/scripts/comment_adapter.py` 提交本技能生成的 comment，并核验真实 comment ID 与正文 readback。

本技能不替代上述两个前置阶段。只要求提交代码时使用 [git-commit](../git-commit/SKILL.md)；只要求保存记录时使用 [bugfix-record](../bugfix-record/SKILL.md)；用户要求走单时使用 [jira-ready-to-release](../jira-ready-to-release/SKILL.md)。

## 1. 判断问题归属

按以下顺序判断，必须保留用户确认和证据边界：

### 1.1 本项目原因

只有同时满足以下条件，才能选择 [项目内模板](templates/jira-comment.txt)：

- 用户明确确认问题由当前项目导致。
- 已有实际解决方案，并且代码提交已经完成；提交 SHA、提交范围和验证结果可核对。
- 根因和方案来自工单、实际代码差异或同会话已核验事实。
- 用户确认已经修复。

该分支使用 `jira-comment.txt`，填写 `ROOT_CAUSE`、`SOLUTION`、`TEST_SUGGESTION` 和 `TEST_REPORT`。没有真实提交或验证回执时，不能把“准备提交”写成“已提交”。

### 1.2 非本项目原因

只有用户明确确认问题不是当前项目问题，才能选择 [非项目模板](templates/jira-comment-non-project.txt)。该分支不要求当前项目提交代码，但必须有可核验的分析依据，不能仅因暂时缺少日志或尚未定位就归责其他项目。

该分支使用 `jira-comment-non-project.txt`，只填写：

- `ANALYSIS_RESULT`：分析得到的现象、证据和非本项目归属依据。
- `WETHER_NEED_HELP`：用户确认的是否需要协助，例如“是，需要 XX 团队协助”或“否”。

### 1.3 无法确定

如果用户没有明确确认归属，或现有证据同时支持/无法排除两种归属，必须停止生成评论，并原样返回以下选择：

```text
当前无法确定问题是否由本项目导致，请选择：
1. 是该项目导致
2. 不是该项目问题
```

用户选择 `1` 后，继续核对已提交解决方案并使用 `jira-comment.txt`；用户选择 `2` 后，使用 `jira-comment-non-project.txt`，填写 `ANALYSIS_RESULT` 和 `WETHER_NEED_HELP`。在用户选择前不得调用 Jira，也不得默认使用任一模板。

## 2. 核对工单与评论范围

读取[工单输入与事实依据](references/shared-inputs.md)，并核对：

- Jira 工单号，格式为 `[A-Z][A-Z0-9]+-\d+`，例如 `TCT-1234`。
- 所选分支要求的分析结果、根因、方案、提交和验证事实。
- 评论是否为独立评论，不能把评论请求解释为状态流转或发布走单。

未提供工单号、归属选择或所选分支所需事实时，停止并报告缺少的输入；不编造内容，不把当前 HEAD 当作本次修复提交。

## 3. 生成评论正文

读取用户选择对应的模板，只替换模板中的占位符：

| 占位符 | 内容 |
| --- | --- |
| 项目内模板 `{{ROOT_CAUSE}}` | 已核验的缺陷根因 |
| 项目内模板 `{{SOLUTION}}` | 已核验的实际修复方案，可附真实短提交哈希 |
| 项目内模板 `{{TEST_SUGGESTION}}` | 已确认的测试建议 |
| 项目内模板 `{{TEST_REPORT}}` | 实际执行的验证结果和覆盖范围 |
| 非项目模板 `{{ANALYSIS_RESULT}}` | 分析结果和非本项目归属依据 |
| 非项目模板 `{{WETHER_NEED_HELP}}` | 用户确认的是否需要协助及协助对象/事项 |

严格保留所选模板中的四个 `[...]:` 标签和段落空行。`[Test Report]` 必须依据实际验证结果填写：

- 验证通过才可写 `OK` 或等价的真实结论。
- 未执行、失败、取消或覆盖不足时，必须如实说明，不得写 `本地测试ok` 代替事实。
- 不把日志分析、模型建议、fixture 结果或本地提交本身当作设备验收、发布完成或 Jira 已解决。

只要求生成评论正文时，将完整正文输出到普通围栏代码块后停止；不暂存、不提交代码、不保存记录、不调用 Jira。非项目模板应输出分析结果和协助需求，不追加虚构的提交或测试信息。

## 4. 提交明确授权的评论

只有明确授权并满足所选分支的前置条件时，才能调用真实 comment adapter。项目内分支必须由宿主执行 `commit <run> --confirm`，且满足：

1. `git-commit` 已返回 `completed` 或 `duplicate`，并核验真实 commit SHA、parent、差异和干净工作区。
2. `bugfix-record` 已返回 `completed` 或 `duplicate`，并核验记录文件与真实 commit SHA 一致。
3. 验证结果真实存在，评论正文未超出其覆盖范围。

非项目分支不应伪造 `commitSha`、bugfix 记录或项目测试结果；如果当前宿主 adapter 只接受项目内 `repair/commit/record` 输入，则仅生成非项目模板正文，不能强行调用该 adapter。

宿主使用 `skills/jira-bugfix/scripts/comment_adapter.py`，通过环境变量注入凭据，不把密码、Token 或 Authorization header 放入参数、日志、评论或报告。评论请求使用 HTTPS、超时控制，并要求适配器返回真实 comment ID 和正文 readback。

写操作前持久化 `commandId` 和 `pending` 状态。超时、取消或响应丢失时标记为 `unknown`，先只读对账，禁止自动重发；不能用新运行绕过 pending/unknown。

## 5. 核验与汇报

评论成功后核对：

```text
comment.status
comment.commentId
comment.summary
```

只有取得真实 comment ID、正文 readback 与目标工单一致时，才能报告评论完成。报告中说明工单号、comment ID、正文事实范围和验证缺口；本技能不报告 Jira 状态流转、发布交付或远端代码交付成功。

评论失败或结果未知时，保留实际错误和运行状态，报告只读对账所需条件，不重发请求。

## 6. 评论示例

```text
[Root Cause]:
BluetoothAdapter 为 null 时未做判空，直接调用 getName() 抛 NPE。




[Solution]:
在 updateBluetoothSummary() 中增加 adapter 判空，null 时显示默认摘要。




[Test Suggestion]:
{{TEST_SUGGESTION}}




[Test Report]:
{{TEST_REPORT}}
```
