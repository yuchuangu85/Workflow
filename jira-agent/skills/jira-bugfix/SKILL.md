---
name: bugfix
description: >-
  TclLauncher 项目的缺陷处理全流程技能，覆盖分析修复、提交代码、记录修复信息以及 Jira 走单或评论。
  用户提供崩溃堆栈或 defectID 并要求分析、修复、提交、追加修复记录或评论时，执行步骤 1 至 8，记录写入 doc/bugfix 下按 remote.sign.username 命名的用户文件。
  用户输入「提测单为 LAUNCHER-XXXXX 走单 <defectID>」或「走单 <defectID>」时进入走单流程，从用户修复记录中取信息（issuetype=Defect_new 时使用新单流程），完成流转、回写提测单并追加评论。
  只读查单（工单内容、评论、自定义字段标识）使用 jira-read 技能，不要在本技能里手动拼接 curl 命令。
---

# 缺陷修复（分析修复与走单一体化）

两条流程：

1. **解决问题流程（步骤 1 至 8）**：根因分析 → 按注释规范改码 → 提交代码 → 追加用户修复记录 → 按需添加评论。
2. **走单流程**：给定「提测单 + 走单 defectID」，从用户修复记录中取信息一键走单，回写提测单并追加评论。

脚本 `scripts/jira_actions.py` 与本文件同目录（纯标准库，无需 pip）。下文命令里的 `$JA` 指它：

```bash
JA=<本 SKILL.md 所在目录>/scripts/jira_actions.py
```

本项目的提交规范在 `.agents/AGENTS.md`（CodeBuddy 下为 `.codebuddy/CODEBUDDY.md`，内容等同）。

## 核心原则：不要过度操作

**走单与否只取决于用户是否说了「走单 / transition / resolve / verified / ready to release / 一键走」这类动作词。** 「按流程处理」「补充到 bugfix」都不是走单。添加评论（`add-comment`）与状态流转（`transition`）相互独立：要评论不等于要走单，说不要走单也不等于不能加评论。

| 用户话术 | 动作 |
|---|---|
| 「提交代码」「补充/总结到 bugfix」「记录一下」 | 只做步骤 1 至 7，**不碰 Jira**（不查单、不评论、不流转） |
| 「加评论」「add-comment」 | 步骤 8 加评论，**不做状态流转** |
| 「提交 + 加评论」 | 步骤 1 至 8，**不做状态流转** |
| 「走单」「transition」「resolve」「verified」「一键走新单」 | 进入走单流程 |
| 「走单 + 评论」 | `transition --comment` 一步完成 |

话术含糊时按「仅记录」处理，在总结里明确告知「未走单、可随时补走」，不要主动查单或发起状态流转。

## 用户修复记录文件规则（全流程共用）

- 路径 `doc/bugfix/bugfix_<remote.sign.username 去掉点和空白>.md`（如 `jianrong.yan` → `bugfix_jianrongyan.md`）。
- 不存在时自动创建，表头固定 8 列：

  ```text
  | 走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion |
  ```

- 脚本内置：`resolve_bugfix_md_path()` 默认解析用户记录路径，`append_to_bugfix_md()` 自动建表头。
- **提测单列**：缺陷工单号以 `LAUNCHER-` 开头时**留空**（Launcher 自身的单无需关联提测单），走单时也不要求用户提供提测单，URL 字段用该缺陷自身的 URL 兜底。其他项目单（`SOC17MT6878NA-`/`SOC17MT6878GL-`/`JZXN5PHONE-` 等）才按用户提供的单号填。
- `doc/` 目录不纳入 Git 提交。
- 历史统一文件 `doc/bugfix.md` 仅作格式模板与兜底，新记录一律写用户专属文件。

---

# 一、解决问题流程

## 步骤 1：解析输入

1. 提取**缺陷工单号（defectID）**与**崩溃信息**。未给工单号时必须主动询问，不得编造。多个工单号对应同一修复时全部记录。
2. 读 `local.properties` 的 `remote.sign.username` 作为注释作者名（**不得硬编码**），据此确定用户修复记录路径。
3. 用户提到「提测单」时记下；写「待merge提测」等占位则原样填（不加链接）。
4. **判断意图**（见「核心原则」）。若要求添加评论，确认评论是否需含用户指定的句子。

## 步骤 2：定位根因

1. 从堆栈定位崩溃类与方法，栈顶的非系统帧通常是关键。
2. 搜索源文件（部分代码在预构建的系统 JAR 中，源码找不到时搜同类实现或测试文件）。
3. 通读崩溃方法及调用链：异常触发条件（`check(...)` / NPE）、常量含义（如 `TransitionInfo` mode 6 = `TRANSIT_TO_BACK`）、上游 `check` 断言是否与合法竞态冲突。
4. `git log` / `git show` 确认该段是 AOSP 原生还是补丁引入，判断是回归还是历史遗留问题。
5. 给出**根因（Root Cause）**，说明缺陷产生机制，不复述 Jira 标题。

查工单标题、描述、评论使用 `jira-read` 技能：`python <jira-read>/scripts/jira_read.py get <KEY>`。查单只为补信息，**不代表要走单**。

## 步骤 3：设计方案

最小改动、不动无关逻辑。优先沿用代码库既有手法（竞态场景把严格 `check` 改为告警日志后继续，或补判空）。明确改动文件、类、方法、行为变化，写成 `Solution` 要点。

## 步骤 4：按注释规范改码

遵守项目 `always_applied_workspace_rules` 的 TclLauncher 注释规范：

| 变更类型 | 行数 | 格式 |
|---|---|---|
| 新增函数 | - | JavaDoc 或 `// TclLauncher add on YYYYMMDD by <user> for <defectID> <英文描述>` |
| 修改 | 1 | `// TclLauncher mod on YYYYMMDD by <user> for <defectID> <英文描述>` |
| 修改 | 2+ | `// TclLauncher Begin mod ...` + 注释原代码 + 新代码 + `// TclLauncher End mod ...` |
| 删除 | 1 | `// TclLauncher del on YYYYMMDD by <user> for <defectID> <英文描述>` + 注释原行 |
| 删除 | 2+ | `// TclLauncher Begin/End del ...` 包裹 `/* 原代码 */` |
| 新增(非函数) | 1 | `// TclLauncher add by <user> for <defectID> <英文描述>` |
| 新增(非函数) | 2+ | `// TclLauncher Begin/End add ...` |

- `<user>` = `remote.sign.username`，日期 `YYYYMMDD`，描述用**英文**，`for` 后先 defectID 再英文描述。
- 因依赖未迁移而使用桩实现时，须加 `// TODO: Phase X - ...`。
- 用户指定日志级别（如 `Log.w` 改 `Log.e`）以用户要求为准。

## 步骤 5：校验

对修改过的文件做静态检查（lint；Claude Code 下无专用工具，靠编译或 IDE 诊断）。只处理**本次引入**的错误，文件内既有警告不要动。最多重试 3 次，超过则停下询问。

## 步骤 6：提交代码

```text
{type}({JIRA-ID}): {中文简短描述}

[Root Cause] <根因>
[Solution] 1、<文件/类 + 改动>；2、...
[Test Suggestion] <可执行验证步骤，或 "see detail on jira">
[Test Report] <"see detail on jira" 或 "OK">
Closes {JIRA-ID}
```

- `{type}`：`fix`（缺陷/构建）、`feat`（新功能/迁移）、`init`（基础设施）。
- 修复方案（`Solution`）用中文顿号编号，明确文件/类名与操作。
- AI 协助完成时末尾加 `Co-Authored-By`。

```bash
# 先把提交说明写入 UTF-8 临时文件，避免 Windows GBK 乱码
git add <明确列出的修改文件>
git commit -F .git/COMMIT_MSG_<defectID>.tmp
git rev-parse --short HEAD   # 短提交哈希，用于修复记录
```

提交后删除临时文件。

> **【强制】只提交本次修复的文件**。严禁 `git add .` / `git add -A` / `git stash pop` 后整体提交。工作区若有暂存的工作进度（stash）或无关改动，保持原样，不得解出或合并。提交前用 `git status` / `git diff --cached` 确认暂存区只有本次文件，有混入则 `git restore --staged <文件>` 移出。`doc/` 下的文档不提交。

## 步骤 7：追加用户修复记录

在表格末尾追加一行。**多个缺陷共用同一修复时，每个工单号各写一行**，提交记录列填同一个短提交哈希，问题描述、根因与修复方案结合各单标题分别撰写（可注明「与 <主单> 同一修复，commit=xxx」）。

- 走单日期：当天 `YYYY-MM-DD`。
- DefectID：带超链接 `[LAUNCHER-24448](https://jira.tcl.com/browse/LAUNCHER-24448)`，多单用 `<br>` 连接。
- 提测单：见「用户修复记录文件规则」。
- `修复commit`：步骤 6 的短提交哈希。
- 问题描述：概括问题。只有标题没有堆栈时用 `jira-read` 查标题再概括。
- `Root Cause` / `Solution` / `Test Suggestion`：取步骤 2、3 的结论，分别填写根因、修复方案与测试建议。

> **【强制】追加前读取并保留原文件全部内容**，禁止删除、过滤、重排既有记录，禁止按缺陷工单号重写历史行。写入后用 UTF-8 重新读取校验，确认目标工单只新增一条记录。发现乱码、字面量 `\n` 或 `U+FFFD` 时先停止并恢复文件。

## 步骤 8：添加评论

**仅当用户明确要求加评论时执行。** 用户说「不需要走单」但要求添加评论时，只执行评论，**绝不**顺带进行状态流转。

评论正文四段式 + 两行固定尾：

```text
[Root Cause]:<中文根因>
[Solution]:<中文方案，可附短提交哈希>
[Test Suggestion]:<中文测试建议>
[Test Report]:OK
Launcher代码已经提交，待释放Launcher apk到项目
the comment add by ai
```

- **固定句 `Launcher代码已经提交，待释放Launcher apk到项目`** 必须有，不带方括号冒号。用户另指定句子则追加在其后。
- **署名行 `the comment add by ai`** 由脚本 `ensure_ai_signature` 自动补齐（幂等），无需手写。

```bash
python $JA -u <user> -t <password> add-comment <defectID> --from-file <utf8_comment_file>
```

`-u/-t` 必须在子命令**之前**。成功后删除临时文件，把评论标识反馈用户。

> **编码（Windows，强制）**：所有中文内容（修复记录、提交说明、Jira 评论）禁止经 cmd/PowerShell 命令行参数或重定向生成。必须用 Python `Path.write_bytes(text.encode('utf-8'))` 写 UTF-8 文件，写完 `Path.read_bytes().decode('utf-8')` 校验，再用 `--from-file` 传入。

---

# 二、走单流程

## 触发判定

| 用户输入 | 判定 | 动作 |
|---|---|---|
| `提测单为 LAUNCHER-22931 走单 SOC17MT6878NA-17751` | 完整 | 取修复记录信息一键走单，成功后回写提测单并追加评论 |
| `走单 SOC17MT6878NA-17751`（未给提测单） | 缺提测单 | 提醒用户提供，不要编造 |
| 走单目标在修复记录中无记录 | 缺信息 | 提醒用户提供提交标识，据其提炼后补记录再走单 |

解析规则：「提测单」（`提测单为 XXX`，通常 `LAUNCHER-XXXXX`）与「走单」目标 defectID（`走单 <defectID>`）含义不同，不要混淆。

## 前置检查

1. 读 `local.properties` 获取凭据与用户修复记录路径。
2. **提测单**：走单目标以 `LAUNCHER-` 开头 → 不需要提测单，直接继续；其他项目单没给 → 提醒后停止：
   > 请提供该缺陷的提测单（如 `提测单为 LAUNCHER-XXXXX`），用于回写修复记录并拼接走单 URL 字段。
3. **修复记录中是否存在该工单**：
   ```bash
   python $JA bugfix-get <defectID>     # 纯本地，无需 -u/-t
   ```
   `found=true` → 取 `修复commit`/`问题描述`/`Root Cause`/`Solution`/`Test Suggestion`。
   `found=false` → 提醒用户提供提交标识，用 `git show --stat <commitid>` / `git log -1 <commitid>` 提炼信息，按步骤 7 的格式补一行后再走单。

## 处理人保护规则（所有走单入口强制）

`transition` / `chain` / `submit-resolve` 均须遵守，防止流转把处理人改掉：

1. 任何字段更新或状态流转**之前**，读取并记录当前 `assignee`。脚本打印 `[INFO] <issue> current assignee: ...` 作为凭据。
2. 状态流转、评论、`Launcher` 标签、`Sync to Main` 等动作全部完成后，用流转前记录的标识恢复 `assignee`。
3. 重新拉取该单校验恢复结果。恢复请求失败或校验不匹配时，命令必须返回失败，**不得报告走单完全成功**。
4. `--dry-run` 只显示将要恢复的处理人，不写 Jira。
5. **最终汇报必须把状态流转结果与处理人恢复结果分开陈述**。流转成功不等于处理人恢复成功。

## 判断走单类型

```bash
python $JA -u <user> -t <password> get-issuetype <defectID>
```

- `Defect_new` → 新单一键走单：`Assigned` 一步直达 `READY TO RELEASE`（流转标识通常为 101）。流水线缺陷可能属于不同项目（`SOC17MT6878NA`/`SOC17MT6878GL`/`JZXN5PHONE`），目标状态名以该单当前可用的状态流转为准（脚本大小写不敏感匹配）。
- 其他工单类型（普通 `Defect`）→ 使用 `chain` 依次流转至 `Opened,Resolve,Verified_SW`（状态名以实际工作流为准，是 `Resolve`，不是 `Resolved`）。

## 必填字段：一次性带齐

> **工作流校验器每次只报一个缺失字段，逐个补要十几轮请求**（实测 SOC17MT6878GL-8002 约经历 11 轮）。失败的状态流转会回滚已填字段，「先填 A 再填 B」行不通。**`--dry-run` 探测不到校验器规则**，它只打印请求载荷，不发送请求。

完整字段已固化在 `scripts/presets.json`，**用 `--preset` 引用，不要从文档抄字段标识**：

| 预设 | 用途 |
|---|---|
| `accept` | 接受缺陷（`Accept` 流转，`End User Feedback=NO`） |
| `resolve` | 解决缺陷（`Resolve` 流转，无强制必填） |
| `verified_sw` | 流转至 `Verified_SW`，10 个必填字段（实测 LAUNCHER-22970，2026-08-28） |
| `ready_to_release` | `Defect_new` 流转至 `READY TO RELEASE`，流转标识为 101，共 16 个字段（实测 SOC17MT6878GL-8002，2026-08-18） |

预设里标 `_NEED_OVERRIDE` 的字段每单不同，**必须**用 `--field` 传入修复记录里的真实值，不要沿用占位符。每个字段的标识、中文名、可选值标识与子项列表见 `presets.json` 的 `_label`/`_comment`。

**各项目/各单可能不同、覆盖前必须核对的**：`components`（模块标识：Launcher 在 LAUNCHER 项目为 42084、GL 项目为 248890；本单可能属于 Search/HomeSettings）、缺陷分类字段 `Bug Category` 的子项、级联字段子项。用以下任一方式查询准确的允许值（`allowedValues`）：

```bash
# 状态流转可用字段与允许值 allowedValues（权威，推荐）
curl -u <user>:<pass> "https://jira.tcl.com/rest/api/2/issue/<KEY>/transitions?expand=transitions.fields"
# 或列出该单所有非空字段及中文名，快速查找自定义字段标识
python <jira-read>/scripts/jira_read.py fields <KEY>
```

**字段类型写法**：级联 `{"id":"<父>","child":{"id":"<子>"}}`；多选数组 `[{"id":"xx"}]`；URL 字段必须是合法 URL（传占位报 `Not a valid URL`），有提测单用提测单 URL，否则用缺陷自身的 URL 兜底；日期 `YYYY-MM-DD`。`Solution`（`customfield_23402`）是文本字段，**限 255 字符**，超长报 `输入的文本太长`。

**不在状态流转界面、需走单成功后单独补写的字段**：

- `Sync to Main`(customfield_17854) **必须固定 Yes** = `{"id":"30867"}`，用 `update-fields` 补写，以 `[OK]` 为完成条件。
- `Launcher` 标签：脚本走单成功(204)后自动调 `add_label` 追加（不覆盖已有标签，失败仅告警）。

**VAL Refuse 三连字段**（customfield_17137/17138/17139）：仅当 `VAL Refuse`（customfield_11531）为 `YES` 时填写，为 `NO` 时从请求载荷中省略。只有工单曾被 VAL 拒绝或重新打开后再次流转至 `READY TO RELEASE` 时，校验器才要求填写，正常新单不需要（实测 SOC17MT6878NA-20342，2026-08-31）。

## 执行步骤

1. 解析提测单与走单目标的缺陷工单号，构造 URL 字段。
2. `get-issuetype` 确认类型。
3. `bugfix-get <defectID>` 读取根因（`Root Cause`）、修复方案（`Solution`）、测试建议（`Test Suggestion`）与提交记录。
4. 查 `allowedValues` 核对模块与级联字段标识。
5. 执行流转，**一次性带齐预设全部字段**：
   - `Defect_new`：`transition --to "Ready to Release" --preset ready_to_release`，用 `--comment` 传四段式评论（走单成功后脚本才添加评论）。
   - 常规缺陷：`chain --steps Opened,Resolve,Verified_SW --preset-map <step=preset>`。**`chain` 没有 `--comment` 参数**，流转完成后单独调用 `add-comment`。
6. 流转成功(204)后立即 `update-fields` 补写 `customfield_17854={"id":"30867"}`，逐单确认 `[OK]`。
7. 回写提测单：`python $JA bugfix-set-testissue <defectID> <提测单>`（纯本地，单号自动转超链接）。走单时若传了 `--bugfix-test-issue` 与 `--bugfix-commit`，脚本会自动追加记录（该行已存在则跳过，改用 `bugfix-set-testissue` 更新）。

若报某字段缺失，多半是该项目的模块或级联字段标识与预设不同，按 `allowedValues` 修正即可。脚本自动补字段时，用工单的 `names` 映射字段标识**可能得到错误结果**；400 报「xxx 的值不能为空」时不要依赖该映射，应使用上面的 REST 接口获取准确字段标识。

## 命令示例

```bash
python $JA -u <user> -t <password> \
  transition SOC17MT6878GL-8002 --to "Ready to Release" \
  --preset ready_to_release \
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
python $JA -u <user> -t <password> \
  update-fields SOC17MT6878GL-8002 --field "customfield_17854={\"id\":\"30867\"}"
```

> 字段多、含中文与级联 JSON 时，推荐写临时 Python 脚本用 `urllib` 直接 POST `/rest/api/2/issue/<ISSUE>/transitions`（请求载荷为 `{"transition":{"id":"101"},"fields":{...}}`），避开命令行长度限制与 GBK 乱码，成功返回 204。
>
> 用户要求「提测单/提交记录不填」时：URL 字段用缺陷自身的 URL 兜底（不能留空），`customfield_17105` 填缺陷工单号占位，修复记录中的提测单与提交记录列留空。

## 完成条件

状态流转成功 + `Launcher` 标签已追加 + 四段式评论已添加（含署名行）+ `Sync to Main=Yes` 已确认 + **处理人已恢复并校验通过** + 用户修复记录的提测单列已回写。任一项未达成，不得报告走单成功。

---

# 三、脚本参考

仅使用标准库，通过 HTTP 基本认证使用用户自己的账号（`remote.sign.username`/`remote.sign.password`），操作人显示为本人，不经过 MCP 网关。

**公共参数**（必须放在子命令**之前**）：`-u/--user`、`-t/--token`、`--server`（默认 `https://jira.tcl.com`）。各子命令支持 `--dry-run`（放子命令后面）。

> 脚本**不会**自动从 `local.properties` 读取凭据，访问 Jira 的子命令必须显式传 `-u/-t`。只读查单推荐使用 `jira-read` 技能，它会自动解析凭据。

| 子命令 | 用途 | 需凭证 | 关键参数 |
|---|---|:---:|---|
| `add-comment <ids>` | 加评论 | 是 | `-m/--message`、`--from-file` |
| `update-fields <ids>` | 更新字段，不流转 | 是 | `--field` |
| `transition <id>` | 单步流转（自动补必填，最多 25 轮） | 是 | `--to`、`--preset`、`--field`、`--comment` |
| `chain <id>` | 多步流转 | 是 | `--steps`、`--preset-map`、`--field`（**无 `--comment`**） |
| `submit-resolve <id>` | 提交已暂存文件并流转 | 是 | `--to`、`--field`、`--skip-comment-check` |
| `get-issuetype <id>` | 查询工单类型，输出 JSON | 是 | - |
| `bugfix-get <id>` | 读取修复记录中的对应行，输出 JSON | 否 | - |
| `bugfix-set-testissue <id> <提测单>` | 更新提测单列 | 否 | - |

**修复记录参数**（`transition`/`chain`/`submit-resolve` 通用，走单成功后自动追加记录，按相同缺陷工单号幂等去重，追加失败仅告警不阻断）：

| 参数 | 说明 |
|---|---|
| `--cwd` | 项目根目录（定位 `local.properties` 与 `doc/bugfix`），默认当前目录 |
| `--bugfix-file` | 显式指定记录文件路径（优先级最高） |
| `--bugfix-user` | 记录归属用户名（默认取 `remote.sign.username`） |
| `--bugfix-test-issue` / `--bugfix-commit` / `--bugfix-description` | 提测单 / 短提交哈希 / 问题描述（默认取 Jira 的 `summary` 摘要字段） |

> 路径优先级：`--bugfix-file` > 用户文件（`<cwd>/doc/bugfix/bugfix_<user去点>.md`）> 兜底 `<cwd>/doc/bugfix.md`。

**使用注意**：状态流转的目标状态名大小写不敏感，优先精确匹配。字段多时写临时 Python 脚本用 `subprocess` 调用，输出重定向到 UTF-8 文件以防止 GBK 乱码。正式流水线缺陷建议先用 `--dry-run` 预演字段，但注意预演无法探测工作流校验器规则。

# 总注意事项

- 代码注释用**英文**；用户明确要求（如 `Log.e`）以用户为准。
- 不动与本次缺陷无关的代码，不修文件内既有警告。
- 未给缺陷工单号时先询问；走单缺提测单时先提醒；修复记录中无记录时先索要提交标识。
- **过度操作是最常见失误**：见「核心原则」。
- 多个缺陷共用同一修复时，用户修复记录中每单各一行，填写相同的提交哈希，分别概括问题描述。
- `doc/` 目录不纳入 Git 提交。
