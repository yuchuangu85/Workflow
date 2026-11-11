---
name: jira-ready-to-release
description: >-
  依据已完成的修复记录、真实提交、评论和验证材料执行 Jira 走单，处理 Defect_new 到 READY TO RELEASE，或普通缺陷的 Opened、Resolve、Verified_SW 流转。
  用户明确要求「走单」「transition」「resolve」「verified」「ready to release」「一键走新单」或给出「提测单为 LAUNCHER-XXXXX 走单 <defectID>」时使用。
  仅分析修复、提交代码、保存修复记录或单独添加评论不属于本技能，分别使用 jira-bugfix、git-commit、bugfix-record 或 jira-comment。
---

# Jira 走单与发布就绪

本技能承接已完成的缺陷修复，不负责分析改码，也不会因走单请求自动获得提交或推送权限。它负责核对提测单、per-user bugfix 记录、真实提交和评论，选择实际工单工作流，填写字段，流转状态，追加 `Launcher` 标签，核验 `Sync to Main`，恢复原处理人，并回写本地记录。

## 一、资源与执行边界

- [走单脚本](scripts/jira_actions.py) 与 [字段预设](scripts/presets.json) 位于本技能的 `scripts/`，保留旧 CLI 行为。本技能不导入其他技能脚本。
- `scripts/transition_adapter.py` 是 Agent 使用的真实 `jira-agent.skill.v1` 单 JSON 适配器，仅由宿主 `transition <run> --confirm` 调用；它不调用 `submit-resolve`。
- Agent 自动路径要求已有真实 `commitSha`、bugfix-record 回执和已核验 Jira comment。评论由 [jira-comment](../jira-comment/SKILL.md) 处理，不在走单阶段重新编造或重复添加。
- 走单必须具备 `release.deliveryVerified: true`。本地 commit、评论、测试通过或状态流转成功都不能单独证明组织交付或发布完成。
- 所有写操作使用 HTTPS、环境凭据、超时和真实读回；凭据不进入 argv、日志、评论或报告。每一步先持久化 `pending`，响应丢失或效果未知时标记 `unknown`，禁止自动重放。
- 独立 CLI 需要显式 `-u/-t`；Agent 适配器只从宿主注入的环境变量读取凭据。`--confirm` 是宿主授权门，不是绕过 Workflow TaskEffects/Gate 的替代品。

下文 `$JA` 指本技能目录下的旧 CLI，`$PROJECT` 指待修复 Android 项目根目录：

```bash
JA=<本 SKILL.md 所在目录>/scripts/jira_actions.py
PROJECT=<待修复 Android 项目根目录>
```

## 二、验证走单流程

### 2.1 触发场景与话术判定

| 用户输入 | 判定 | 动作 |
|---|---|---|
| `提测单为 LAUNCHER-22931 走单 SOC17MT6878NA-17751` | 完整走单：提测单和目标 defect 都已提供 | 读取 per-user bugfix 记录，核对 commit/根因/方案/测试/评论后走单；成功后回写提测单并核验所有回执 |
| `走单 SOC17MT6878NA-17751` | 非 Launcher 缺提测单 | 提醒用户提供提测单，不自行编造，停止走单 |
| `走单 LAUNCHER-24448` | Launcher 自身工单 | 不要求关联提测单；URL 字段用该 defect 自身 URL 兜底，继续核验其他前置条件 |
| 目标 defect 不在 per-user bugfix 文件 | 缺修复信息 | 提醒用户提供 commit id 或问题描述/根因/方案；核验后先补记录，再继续走单 |
| 仅要求修复 | 不属于走单 | 交给 `jira-bugfix`，不调用本技能 |
| 仅要求提交代码 | 不属于走单 | 交给 `git-commit`，不调用本技能 |
| 仅要求保存或查询记录 | 不属于走单 | 交给 `bugfix-record`，不调用本技能 |
| 仅要求评论或生成评论正文 | 不属于走单 | 交给 `jira-comment`，不流转状态 |

解析时严格区分：

- 「提测单」：`提测单为 XXX` 或 `提测单=XXX`，通常为 `LAUNCHER-XXXXX`。
- 「走单目标」：`走单 <defectID>`。

两者不是同一个工单号。话术含糊时按不走单处理，说明缺少的授权或输入；不要因为存在 Jira 单号就自动查询、流转或评论。

### 2.2 走单前置检查

按以下顺序执行，任何一步失败都停止：

1. 确认用户明确要求走单，读取目标项目 `local.properties`，确定 `remote.sign.username`、per-user bugfix 文件路径和宿主凭据来源。密码只交给可信 Jira adapter，不写入记录或输出。
2. 核对提测单：
   - 目标 defect 以 `LAUNCHER-` 开头：提测单列保持空白，不要求用户另给提测单，URL 字段使用 defect 自身 URL 兜底。
   - 其他项目 defect 未给提测单：停止并提示：
     > 请提供该 defect 的提测单（如 `提测单为 LAUNCHER-XXXXX`），用于回写 bugfix 记录并拼接走单 URL 字段。
   - 提测单不能用猜测值、当前分支名或本地 commit 代替。
3. 读取 per-user bugfix 记录：

   ```bash
   python3 "$JA" bugfix-get <defectID> --cwd "$PROJECT"
   ```

   `found=true` 时读取 `修复commit`、`问题描述`、`Root Cause`、`Solution`、`Test Suggestion` 和提测单列。`--bugfix-file` 可显式指定记录文件，优先于 per-user 路径；`found=false` 时停止并提示：

   > per-user bugfix 记录里没有 `<defectID>` 的信息。请提供该修复的 commit id（或问题描述/根因/方案），核验后补全记录，再继续走单。

   用户提供 commit id 后，使用 `git show --stat <commitid>`、`git log -1 <commitid>` 和实际代码差异核验，按 [bugfix-record](../bugfix-record/SKILL.md) 格式补一行；不得编造根因、方案、测试结果或提交。
4. 核对真实提交、源码身份和验证证据：
   - commit 必须真实存在且与修复记录一致。
   - 提交后的源码树、worktree 和验证内容不能发生未核验变化。
   - 本地测试、日志分析或模型建议不能替代组织要求的设备/发布验收。
5. 核对评论：Agent 适配器要求 Jira 中已有与本次 commit 匹配的 comment ID 和正文，且包含 AI 署名。没有真实 comment 回执时，不进入状态流转。
6. 确认 `release.deliveryVerified: true`。该值必须来自组织实际交付前提，不得由本地 commit、bugfix 记录或状态名称推断。

### 2.3 处理人保护规则

所有 `transition`、`chain`、`update-fields` 和 Agent 自动走单都必须保护原 `assignee`：

1. 在任何字段更新或状态流转前读取并记录当前 `assignee`；缺少可恢复的用户标识时停止。
2. 状态流转、评论核验、`Launcher` 标签、`Sync to Main` 和其他动作完成后，用原标识恢复处理人。
3. 再读工单核验恢复结果。恢复请求失败或读回不匹配时，走单只能报告失败或 `unknown`，不能报告完全成功。
4. `--dry-run` 只显示将恢复的处理人，不写 Jira。
5. 最终报告分开说明状态流转、字段/标签、处理人恢复和本地记录结果；状态流转成功不等于处理人恢复成功。

### 2.4 判断工单类型与工作流

独立 CLI 查询类型：

```bash
python3 "$JA" -u <user> -t <password> get-issuetype <defectID>
```

- `issuetype = Defect_new`：走新单流程，从当前可用状态一步流转到 `READY TO RELEASE`。常见 transition id 为 101，但必须以该单实际 transitions 为准。
- 其他类型（例如普通 `Defect`）：走 `Opened -> Resolve -> Verified_SW` 的常规链路，状态名以实际 workflow 为准；不要把 `Resolve` 臆改成 `Resolved`。

### 2.5 字段、预设与 allowedValues

工作流 validator 通常一次只报告一个缺失字段，失败后已填字段不会持久化。因此必须在第一次写入前准备完整字段，不能先填一个字段再逐个撞 400。`--dry-run` 只展示载荷，不证明服务端 validator 接受。

使用 `scripts/presets.json`，不要从旧文档手抄字段 id：

| 预设 | 用途 |
|---|---|
| `accept` | Accept 流转，`End User Feedback=NO` |
| `resolve` | Resolve 流转；没有预设强制字段时仍须核对实际 workflow |
| `verified_sw` | 普通缺陷的 Verified_SW 流转，包含 components、Regression、Bug Category、Root Cause Detail、Solution、Solution Category、IsREQ Archive、User Impact、Operators Affected、Common issue 等必填项 |
| `ready_to_release` | Defect_new 到 READY TO RELEASE 的完整预设，包含组件、测试建议、影响、根因、方案、URL、日期及其他 validator 字段 |

每单不同的 `_NEED_OVERRIDE` 字段必须由真实 bugfix 记录、发布信息或用户明确字段覆盖；不得把 `_NEED_OVERRIDE`、示例文本或 placeholder 发给 Jira。覆盖前核对：

```bash
curl -u <user>:<pass> \
  "https://jira.tcl.com/rest/api/2/issue/<KEY>/transitions?expand=transitions.fields"
```

重点核对 `components`、`Bug Category` 子项和其他级联字段。Launcher、GL、NA 以及 Search/HomeSettings 等项目/模块的 id 可能不同，不能盲用示例值。

字段规则：

- 级联字段：`{"id":"<parent>","child":{"id":"<child>"}}`。
- 多选字段：`[{"id":"<id>"}]`。
- URL 字段必须是合法 URL；有提测单用提测单 URL，无提测单用 defect 自身 URL。
- 日期字段使用 `YYYY-MM-DD`。
- `customfield_23402` Solution 通常限制 255 字符，超长必须先精简并保留真实含义。
- `VAL Refuse` 为 `YES` 时才填写 `customfield_17137/17138/17139`；为 `NO` 时从载荷中省略。
- `Sync to Main` (`customfield_17854`) 不在常规 transition screen 时，成功流转后单独写 `{"id":"30867"}` 并读回确认。
- `Launcher` 标签只能追加，不能覆盖已有标签；标签失败不能被忽略为完整成功。

### 2.6 Defect_new 新单流程

适用于 `Defect_new`，项目可能为 `SOC17MT6878NA`、`SOC17MT6878GL`、`JZXN5PHONE` 等，不能按项目名猜 workflow。

1. 读取当前 issue、类型和可用 transition，确认目标为 `READY TO RELEASE`。
2. 使用 `ready_to_release` 预设，一次性填入完整字段；`Impacts`、Root Cause、Solution、Test Suggestion、Root Cause Detail、URL、版本号和日期等逐单覆盖。
3. Agent 适配器先核验已有 commit、bugfix 记录和 comment，再执行状态流转；普通缺陷的 `chain` 没有 `--comment` 参数，需在链路完成后由独立 comment 阶段处理；旧 CLI 的 `--comment` 仅是独立 CLI 行为，不代表 Agent 自动路径可跳过 comment 前置条件。
4. 流转成功后核验状态读回、`Launcher` 标签、`Sync to Main=Yes` 和 assignee 恢复。
5. 非 Launcher defect 有提测单时，回写原 per-user bugfix 记录；Launcher defect 的提测单列保持空白。

`Defect_new -> READY TO RELEASE` 的常用完整字段如下，实际组件、级联子项和 allowedValues 以当前 issue 元数据为准：

| 字段 | fieldId | 规则 |
|---|---|---|
| 模块 | `components` | 数组；Launcher/GL/NA 及 Search/HomeSettings 的 id 可能不同，必须查询 allowedValues |
| Test Suggestion | `customfield_21511` | 取 bugfix 记录的 Test Suggestion |
| Impacts | `customfield_21510` | 根据分析结果填写 |
| Root cause | `customfield_12626` | 取 bugfix 记录 Root Cause |
| Solution | `customfield_23402` | 取真实方案，通常限制 255 字符 |
| Root Cause Detail | `customfield_15321` | 可复用真实根因详情 |
| IsREQ Archive | `customfield_11542` | 默认 NO：`{"id":"11799"}` |
| Common issue | `customfield_20503` | 默认 NO：`{"id":"39105"}` |
| User Impact | `customfield_27018` | 依实际影响选择 allowedValues |
| Operators Affected | `customfield_27022` | 数组，默认 All：`[{"id":"56679"}]` |
| Solution Category | `customfield_19529` | 级联值，默认 SW > SW提交代码；按实际覆盖 |
| Bug Category | `customfield_11541` | 级联值，不能沿用不匹配项目的示例子项 |
| 发布路径地址 | `customfield_10838` | 有提测单用提测单 URL，否则用 defect 自身 URL |
| 自测报告 | `customfield_11107` | 必须是合法 URL |
| 发布路径版本号 | `customfield_17105` | 提测单号或项目规则允许的占位 |
| Defect Import Date | `customfield_19408` | `YYYY-MM-DD`，使用走单当天 |

`Sync to Main` (`customfield_17854`) 通常不在 transition screen，流转成功后单独写 `{"id":"30867"}` 并读回确认。`VAL Refuse` 为 `YES` 时才发送 `customfield_17137/17138/17139`；为 `NO` 时必须从载荷中删除这些字段。

### 2.7 普通 Defect 流程

普通缺陷使用 `Opened, Resolve, Verified_SW` 链路，按实际可用 transition 调整状态名。每一步必须使用对应预设和真实字段覆盖：

- `Accept`/`Opened`：使用 `accept` 或实际 workflow 所需字段。
- `Resolve`：使用 `resolve`，需要 Fix Version、Resolution 或其他字段时通过 `release.fields`/`stepFields` 明确提供。
- `Verified_SW`：使用 `verified_sw`，一次性带齐 validator 所需字段；Root Cause Detail、Solution、Bug Category 子项和模块必须使用当前 defect 的真实值。

`Verified_SW` 的常用必填字段如下：

| 字段 | fieldId | 规则 |
|---|---|---|
| 模块 | `components` | 数组；默认 Launcher，但必须按当前 issue allowedValues 核对 |
| Regression | `customfield_11530` | 默认 NO：`{"id":"11476"}` |
| Bug Category | `customfield_11541` | 级联值，常用内部软件问题 > R&D-代码逻辑问题；子项必须按当前元数据核对 |
| Root Cause Detail | `customfield_15321` | 真实根因详情 |
| Solution | `customfield_23402` | 真实方案，限 255 字符 |
| Solution Category | `customfield_19529` | 级联值，默认 SW > SW提交代码 |
| IsREQ Archive | `customfield_11542` | 默认 NO：`{"id":"11799"}` |
| User Impact | `customfield_27018` | 依实际影响选择 |
| Operators Affected | `customfield_27022` | 多选数组，默认 All |
| Common issue | `customfield_20503` | 默认 NO：`{"id":"39105"}` |

Jira validator 逐项报缺失字段，失败时字段不会持久化；因此必须在同一次 transition 请求中带齐全部必填字段。级联字段使用 `{"id":"<父>","child":{"id":"<子>"}}`，多选字段使用数组。若自动映射的 fieldId 与服务端不符，回到 `transitions?expand=transitions.fields` 或 `editmeta` 获取准确值，不要反复盲撞 400。

普通链路完成后同样核验评论、标签、Sync to Main、assignee 恢复和本地记录回写。不能因为普通缺陷不走 `READY TO RELEASE` 就省略字段或回执核验。

### 2.8 执行、回写与失败恢复

Agent 自动入口：

```bash
node jira-agent/bin/jira-agent.mjs transition /absolute/run-dir --confirm --test-issue LAUNCHER-456
```

`transition_adapter.py` 会：

1. 读取 issue 身份、原 assignee、已有 comment 和本地记录，确认它们与 commit/defect 一致。
2. 根据 issuetype 选择 `READY TO RELEASE` 或 `Opened,Resolve,Verified_SW`。
3. 在第一次外部写入前解析所有字段并拒绝残留 placeholder。
4. 为每个 transition、标签、Sync to Main、处理人恢复和本地回写持久化 `release-<commandId>.json` 的 pending/completed/unknown 步骤。
5. 任一步失败、响应丢失、超时或恢复结果不确定时返回 `unknown`；必须查阅步骤日志和只读对账，禁止整链重跑。

旧 CLI 参考：

```bash
python3 "$JA" -u <user> -t <password> \
  transition <defectID> --to "Ready to Release" --cwd "$PROJECT" \
  --preset ready_to_release --field "customfield_23402=<真实方案>" \
  --bugfix-test-issue <提测单> --bugfix-commit <commit>

# 需要时单独核验 Sync to Main
python3 "$JA" -u <user> -t <password> \
  update-fields <defectID> --field 'customfield_17854={"id":"30867"}'
```

中文字段或评论使用 UTF-8 文件，写入后重新读取核验；不通过命令行拼接密码或未经核验的中文内容。`submit-resolve` 即使仍保留在旧脚本中，也不属于本技能自动路径。

## 三、脚本参考

公共参数 `-u/--user`、`-t/--token`、`--server` 必须放在子命令之前。支持的旧 CLI 子命令：

| 子命令 | 用途 | 需 Jira 凭据 |
|---|---|:---:|
| `transition <id>` | 单步流转，使用预设和显式字段覆盖 | 是 |
| `chain <id>` | 多步流转，使用 `--steps` 与 `--preset-map` | 是 |
| `update-fields <ids>` | 补写字段，不流转状态 | 是 |
| `add-comment <ids>` | 显式添加评论和 AI 署名 | 是 |
| `get-issuetype <id>` | 查询工单类型 | 是 |
| `bugfix-get <id>` | 读取 per-user 修复记录 | 否 |
| `bugfix-set-testissue <id> <提测单>` | 回写修复记录的提测单列 | 否 |
| `submit-resolve <id>` | 历史组合命令，仅兼容保留；本技能不调用 | 是 |

代码提交由 `git-commit` 独立负责；记录保存由 `bugfix-record` 负责；评论由 `jira-comment` 负责。即使用户在同一请求中同时要求提交与走单，也必须先完成并核验提交、记录和评论，再重新确认源码/验证身份后走单。记录查询和提测单回写支持 `--cwd <项目根目录>`、`--bugfix-file <明确记录文件>`；显式文件优先于 `--bugfix-user` 和 `remote.sign.username` 推导的 per-user 文件。

## 四、完成条件

只有以下条件全部满足，才能报告“走单完成”：

- 目标 issue 身份和 issuetype 已核验。
- 目标状态已真实读回：`READY TO RELEASE`，或普通缺陷链路的最终 `Verified_SW`。
- 所有必填字段和 allowedValues 已接受，未残留 placeholder。
- `Launcher` 标签已读回；已有标签未被覆盖。
- `Sync to Main=Yes` 已读回确认。
- 原 assignee 已恢复并读回匹配。
- 已有 comment 与真实 commit、目标 defect 和 AI 署名匹配。
- per-user bugfix 记录已读取，非 Launcher 的提测单已按授权回写并核验；Launcher 记录保持提测单列规则。
- `release.deliveryVerified` 的组织交付前提已明确确认。

分别报告状态流转、字段、评论、标签、Sync to Main、处理人恢复和本地记录结果。任何失败、部分完成、响应丢失或 `unknown` 都必须保留实际状态，禁止自动重发，不能把 HTTP 204、dry-run、模型文字或本地 commit 当作发布交付完成；缺少任一完成条件时，不得报告走单成功。
