---
name: jira-ready-to-release
description: >-
  依据已完成的修复记录与验证材料执行 Jira 走单，处理 Defect_new 到 READY TO RELEASE，或普通缺陷的 Opened、Resolve、Verified_SW 流转。
  用户明确要求「走单」「transition」「resolve」「verified」「ready to release」「一键走新单」或给出「提测单为 LAUNCHER-XXXXX 走单 <defectID>」时使用。
  仅分析修复、提交代码、保存修复记录或单独添加评论不属于本技能，分别使用 jira-bugfix、git-commit、bugfix-record 或 jira-update。
---

# Jira 走单与发布就绪

本技能承接已完成的缺陷修复，不负责分析改码，也不会因走单请求自动获得提交或推送权限。它负责核对提测单与修复记录、选择工单工作流、填写字段、流转、恢复处理人及回写本地记录。

## 包内资源与执行边界

- [走单脚本](scripts/jira_actions.py)与[字段预设](scripts/presets.json)直接位于本技能的 `scripts/`，由原混合脚本完整迁入，保留既有 CLI 行为。本包不导入或执行其他技能的脚本。
- 修复记录沿用目标项目中的 `doc/bugfix/bugfix_<user>.md`，用户名去掉点和空白。表头固定为 `走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion`，与 [bugfix-record](../bugfix-record/SKILL.md) 的本地记录格式兼容；双方共用数据格式，而非源码。本包仍独立完成走单所需的读取与成功后回写，不导入记录技能脚本。
- 单独复制或快照本目录即可带齐脚本和预设，不需要 `jira-bugfix` 包文件。目标项目、记录、凭据及授权仍须明确提供；目录自包含不表示自动授予执行权限，也不自动产生已验证的修复记录。
- Python 脚本是位置参数 CLI，不是 `jira-agent.skill.v1` 单 JSON 适配器。Agent 的 `transition` 阶段仍须绑定真实 `command` 适配器，不能只配置本说明文件或直接把该 CLI 当作协议适配器。
- 在 Agent 中走单仍需显式 `--confirm`、宿主验证与证据/源码一致性检查、一次性 `commandId` 和真实回执。`pending` / `unknown` 结果必须核对，不能自动重发；接入 Workflow 时不得绕过 TaskEffects/Gate。

下文 `$JA` 指本包走单脚本，`$PROJECT` 指待修复 Android 项目的根目录，而不是默认指向 Workflow：

```bash
JA=<本 SKILL.md 所在目录>/scripts/jira_actions.py
PROJECT=<待修复Android项目根目录>
```

脚本仅依赖 Python 标准库。需要 Jira 的子命令必须显式传入 `-u/-t`，它不会自动加载 Jira 密码；本地记录解析可用 `--cwd "$PROJECT"` 定位用户名和文件。不要把凭据写入说明、记录或输出。

## 触发判定

| 用户输入 | 判定 | 动作 |
|---|---|---|
| `提测单为 LAUNCHER-22931 走单 SOC17MT6878NA-17751` | 信息完整 | 核对修复记录后走单，成功后回写提测单并追加评论 |
| `走单 SOC17MT6878NA-17751` | 缺提测单 | 提醒用户提供，不要编造 |
| `走单 LAUNCHER-24448` | Launcher 自身工单 | 不要求关联提测单，URL 字段用缺陷自身 URL 兜底 |
| 走单目标在修复记录中无记录 | 缺修复信息 | 索要提交标识，核对后按修复记录规则补齐 |
| 仅要求修复 | 不属于走单 | 交给 `jira-bugfix`，不调用本技能 |
| 仅要求保存或查询记录 | 不属于走单 | 交给 `bugfix-record`，不调用本技能 |
| 仅要求提交代码 | 不属于走单 | 交给 `git-commit`，不调用本技能 |
| 仅要求评论或生成评论正文 | 不属于走单 | 交给 `jira-bugfix` 的独立评论步骤或 `jira-update`，不流转状态 |

「提测单」（`提测单为 XXX`，通常为 `LAUNCHER-XXXXX`）与走单目标的缺陷工单号含义不同，不要混淆。话术含糊时按不走单处理，说明缺少哪些信息或授权。

## 前置检查

1. 确认用户明确要求走单，核对目标工单、提测单、真实修复提交与验证记录。走单不代表已经满足组织要求的设备验收或发布条件；缺失则停止，不以模型说明代替证据。
2. 在目标项目读取 `local.properties` 获取用户名及用户修复记录路径；凭据仅在授权的实际调用中使用，不输出。
3. 目标以 `LAUNCHER-` 开头时，提测单列留空，不要求用户另给提测单；其他项目单未给提测单时，提醒并停止：
   > 请提供该缺陷的提测单（如 `提测单为 LAUNCHER-XXXXX`），用于回写修复记录并拼接走单 URL 字段。
4. 读取修复记录：

   ```bash
   python3 "$JA" bugfix-get <defectID> --cwd "$PROJECT"
   ```

   `found=true` 时取 `修复commit`、`问题描述`、`Root Cause`、`Solution`、`Test Suggestion`。`found=false` 时索要提交标识，用 `git show --stat <commitid>` / `git log -1 <commitid>` 核验，按用户授权交给 `bugfix-record` 补齐真实修复记录；若还需分析修复则交给 `jira-bugfix`，不能编造根因、提交或测试结果。

## 处理人保护规则

`transition` / `chain` / `submit-resolve` 均须遵守，防止状态流转改变处理人：

1. 任何字段更新或状态流转之前，读取并记录当前 `assignee`。脚本的 `[INFO] <issue> current assignee: ...` 用于记录原处理人，不代替远端完成回执。
2. 状态流转、评论、`Launcher` 标签、`Sync to Main` 等动作全部完成后，用流转前记录的标识恢复 `assignee`。流程失败时也须按脚本的恢复逻辑处理，记录恢复结果。
3. 重新读取工单核验恢复结果。恢复请求失败或校验不匹配时，命令返回失败，不得报告走单完全成功。
4. `--dry-run` 只显示将要恢复的处理人，不写 Jira。
5. 最终汇报分别陈述状态流转结果与处理人恢复结果，不能相互替代。

## 判断走单类型

```bash
python3 "$JA" -u <user> -t <password> get-issuetype <defectID>
```

- `Defect_new`：从 `Assigned` 一步流转至 `READY TO RELEASE`，流转标识通常为 101。项目可能为 `SOC17MT6878NA`、`SOC17MT6878GL`、`JZXN5PHONE` 等，以该单实际可用的流转为准，不能因技能名称就跳过工作流核验。
- 其他工单类型（普通 `Defect`）：用 `chain` 依次流转至 `Opened,Resolve,Verified_SW`。状态名以实际工作流为准，是 `Resolve`，不是 `Resolved`。

## 必填字段：一次性带齐

工作流校验器通常每次只报一个缺失字段，失败的流转会回滚已填字段，不能采用「先填 A 再填 B」。`--dry-run` 只打印请求载荷，不发送请求，探测不到服务端校验器规则，也不等于真实验收。

完整字段使用本包 `scripts/presets.json`，用 `--preset` 引用，不从说明中硬抄字段标识：

| 预设 | 用途 |
|---|---|
| `accept` | `Accept` 流转，`End User Feedback=NO` |
| `resolve` | `Resolve` 流转，无强制必填 |
| `verified_sw` | 流转至 `Verified_SW`，10 个必填字段（原始实测 LAUNCHER-22970，2026-08-28） |
| `ready_to_release` | `Defect_new` 流转至 `READY TO RELEASE`，流转标识 101，共 16 个字段（原始实测 SOC17MT6878GL-8002，2026-08-18） |

这些是既有项目预设，不保证适用于所有项目或当前 Jira 配置。标记 `_NEED_OVERRIDE` 的字段每单不同，必须用 `--field` 传入修复记录中的真实值；字段名、标识、允许值与子项见预设的 `_label` / `_comment`。

覆盖前必须核对 `components`、`Bug Category` 子项及级联字段。Launcher 在 LAUNCHER 项目的模块标识为 42084，在 GL 项目为 248890；工单也可能属于 Search/HomeSettings，不能盲用。

```bash
# 核验目标流转的字段和 allowedValues
curl -u <user>:<pass> "https://jira.tcl.com/rest/api/2/issue/<KEY>/transitions?expand=transitions.fields"
# 如已提供 jira-read，也可列出工单所有非空字段及中文名
python <jira-read>/scripts/jira_read.py fields <KEY>
```

- 级联字段写法为 `{"id":"<父>","child":{"id":"<子>"}}`，多选数组为 `[{"id":"xx"}]`。
- URL 字段必须为合法 URL；有提测单时使用提测单 URL，否则用缺陷自身 URL。日期格式为 `YYYY-MM-DD`。
- `Solution`（`customfield_23402`）是文本字段，限 255 字符，超长会报 `输入的文本太长`。
- 不在流转界面的 `Sync to Main`（`customfield_17854`）须在走单成功后单独用 `update-fields` 写为 `{"id":"30867"}`（Yes），确认 `[OK]`。
- 走单成功后脚本调用 `add_label` 追加 `Launcher` 标签，不覆盖已有标签。失败仅告警，因此最终仍须核验，不能把告警当作完整成功。
- `VAL Refuse`（`customfield_11531`）为 `YES` 时才填写 `customfield_17137/17138/17139`，为 `NO` 时从载荷中省略。被拒绝或重新打开后再次走单时，校验器可能要求这些字段，正常新单不必盲填。

## 执行步骤

1. 解析提测单与目标缺陷工单号，构造 URL 字段。
2. 用 `get-issuetype` 确认工单类型，读取修复记录并核验真实提交、根因、方案、测试建议及验证证据。
3. 查询目标流转的 `allowedValues`，核对模块与级联字段标识。
4. 一次性带齐预设字段执行流转：
   - `Defect_new`：使用 `transition --to "Ready to Release" --preset ready_to_release`，用 `--comment` 传四段式评论；脚本只在流转成功后添加评论。
   - 普通缺陷：使用 `chain --steps Opened,Resolve,Verified_SW --preset-map <step=preset>`。`chain` 没有 `--comment` 参数，流转完成后单独调用 `add-comment`。
5. 流转成功（HTTP 204）后，立即用 `update-fields` 补写 `customfield_17854={"id":"30867"}`，逐单确认结果，同时核验标签、评论和处理人恢复状态。
6. 用 `bugfix-set-testissue` 回写原修复记录的提测单列；`LAUNCHER-` 自身工单保持留空。记录原内容与历史行必须保留，不得重排或覆盖。

   ```bash
   python3 "$JA" bugfix-set-testissue <defectID> <提测单> --cwd "$PROJECT"
   ```

`--bugfix-test-issue` 与 `--bugfix-commit` 可让走单成功后自动追加记录，已存在的行会跳过，再用 `bugfix-set-testissue` 更新提测单。追加失败仅告警，需单独核验本地记录，不能据此声称完整完成。

若报字段缺失，以当前流转的实际 `allowedValues` 修正。脚本通过工单 `names` 自动映射字段时可能出错，HTTP 400 报「xxx 的值不能为空」时，应回到 REST 元数据取得准确标识。既有脚本仅对明确返回的 HTTP 400 缺失字段进行自动补齐，最多 25 轮；这不是对网络超时、响应丢失或未知效果的重发授权。调用失败、响应丢失或仅完成部分步骤时记录实际状态，禁止重跑整条流程掩盖 `unknown` 或部分写入。

## 命令示例

```bash
python3 "$JA" -u <user> -t <password> \
  transition SOC17MT6878GL-8002 --to "Ready to Release" \
  --cwd "$PROJECT" --preset ready_to_release \
  --field "components=[{\"id\":\"248890\"}]" \
  --field "customfield_21511=<Test Suggestion>" \
  --field "customfield_21510=<Impacts>" \
  --field "customfield_12626=<Root Cause>" \
  --field "customfield_23402=<Solution，限255字符>" \
  --field "customfield_15321=<Root Cause Detail>" \
  --field "customfield_10838=https://jira.tcl.com/browse/<提测单或defect>" \
  --field "customfield_11107=https://jira.tcl.com/browse/<提测单或defect>" \
  --field "customfield_17105=<提测单号或占位>" \
  --field "customfield_19408=<走单当天 YYYY-MM-DD>" \
  --bugfix-test-issue <提测单> --bugfix-commit <short-hash> \
  --comment $'[Root Cause]:<根因>\n[Solution]:<方案>\n[Test Suggestion]:<建议>\n[Test Report]:see detail on jira'

# 成功后补写 Sync to Main=Yes
python3 "$JA" -u <user> -t <password> \
  update-fields SOC17MT6878GL-8002 --field "customfield_17854={\"id\":\"30867\"}"
```

字段多、含中文与级联 JSON 时，可用临时 Python 程序构造请求或调用 CLI，避免命令行长度限制与 GBK 乱码，但不能因此绕过授权和宿主协议。中文内容使用 UTF-8 文件，写入后重新读取核验；不要把凭据写入临时资料或日志。

用户明确要求不填写提测单/提交记录时，不虚构值：URL 字段用缺陷自身 URL 兜底，`customfield_17105` 按既有项目规则使用缺陷工单号占位，本地记录的相应列留空。其他校验或授权条件不能据此省略。

## 脚本参考

公共参数 `-u/--user`、`-t/--token`、`--server` 必须放在子命令之前。支持的写操作可在子命令后加 `--dry-run`；`get-issuetype` 与 `bugfix-get` 是读取，不使用该参数。

| 子命令 | 用途 | 需 Jira 凭据 |
|---|---|:---:|
| `transition <id>` | 单步流转，使用预设和显式字段覆盖 | 是 |
| `chain <id>` | 多步流转，使用 `--steps` 与 `--preset-map` | 是 |
| `update-fields <ids>` | 补写字段，不流转状态 | 是 |
| `add-comment <ids>` | 显式添加评论，保留固定 AI 署名 | 是 |
| `get-issuetype <id>` | 查询工单类型 | 是 |
| `bugfix-get <id>` | 读取已有修复记录 | 否 |
| `bugfix-set-testissue <id> <提测单>` | 回写提测单列 | 否 |
| `submit-resolve <id>` | 既有组合命令，会提交代码并流转，保留于本包脚本用于兼容，不属于本技能调用范围 | 是 |

本技能不调用 `submit-resolve`。代码提交由 `git-commit` 独立负责；即使用户在同一请求中同时要求提交与走单，也应先按授权提交代码，再独立核验走单前置条件。提交导致源码身份或验证记录变化时，不能沿用旧验证直接走单。

修复记录参数沿用原契约：`--cwd` 指目标项目；`--bugfix-file` 显式路径优先级最高；其次是 `--bugfix-user` 或 `remote.sign.username` 对应的用户记录，最后兜底 `doc/bugfix.md`。`--bugfix-test-issue` / `--bugfix-commit` / `--bugfix-description` 分别提供提测单、短提交哈希与问题描述。

## 完成条件

状态流转成功、`Launcher` 标签已追加、四段式评论已添加（含 `the comment add by ai` 署名）、`Sync to Main=Yes` 已确认、原 `assignee` 已恢复并核验、本地修复记录已按规则回写，缺一项均不得报告走单成功。

分别报告远端流转、评论、字段、标签、处理人恢复与本地记录结果；HTTP 请求失败或没有真实回执时保留失败、部分完成或 `unknown`，不自动重发，也不将建议、预演或模型文字当作完成证据。
