---
name: bugfix
description: >-
  TclLauncher 项目的缺陷分析修复技能，覆盖根因分析、最小修复、验证、按授权提交代码、记录修复信息以及用户明确要求的独立评论。
  用户提供崩溃堆栈或 defectID 并要求分析、修复、提交、追加修复记录或评论时，执行步骤 1 至 8，记录写入 doc/bugfix 下按 remote.sign.username 命名的用户文件。
  需要本地代码提交时交给 git-commit；提交不查询 Jira，也不写入工单或修复记录。
  不负责 Jira 状态流转；用户要求走单、transition、resolve、verified 或 ready to release 时改用 jira-ready-to-release。
  只读查单（工单内容、评论、自定义字段标识）使用 jira-read 技能，不要在本技能里手动拼接 curl 命令。
---

# 缺陷分析修复与记录

本技能负责解决问题流程（步骤 1 至 8）：根因分析 → 按注释规范改码 → 验证 → 按授权提交代码 → 追加用户修复记录 → 按需添加独立评论。

走单已拆到独立的 [jira-ready-to-release](../jira-ready-to-release/SKILL.md)。修复完成、代码提交或评论成功都不代表 Jira 状态已经流转，不能自动衔接走单。

脚本 `scripts/jira_actions.py` 保留原位置，供本技能的本地记录、独立评论和走单技能显式共享（纯标准库，无需 pip）。脚本存在其他子命令不等于本技能获得状态流转权限。下文 `$JA` 指它：

```bash
JA=<本 SKILL.md 所在目录>/scripts/jira_actions.py
```

本项目的提交规范在 `.agents/AGENTS.md`（CodeBuddy 下为 `.codebuddy/CODEBUDDY.md`，内容等同）。

## 核心原则：不要过度操作

分析、修复、提交、评论与走单分别判断授权。用户只要求分析或修复时，不自动执行提交；「按流程处理」「补充到 bugfix」也不授权走单。添加评论与状态流转相互独立：要评论不等于要走单，说不要走单也不等于不能加评论。

| 用户话术 | 动作 |
|---|---|
| 「提交代码」「补充/总结到 bugfix」「记录一下」 | 只做步骤 1 至 7，**不碰 Jira**（不查单、不评论、不流转） |
| 「加评论」「add-comment」 | 步骤 8 加评论，**不做状态流转** |
| 「提交 + 加评论」 | 步骤 1 至 8，**不做状态流转** |
| 「走单」「transition」「resolve」「verified」「ready to release」「一键走新单」 | 交给 `jira-ready-to-release`，本技能不流转状态 |
| 「走单 + 评论」 | 交给 `jira-ready-to-release` 处理整次走单，不在本技能重复加评论 |

话术含糊时按「仅记录」处理，明确告知「未走单」，不要主动查单或发起状态流转。若用户同时要求修复和走单，先完成当前修复与真实验证，再交给独立走单技能核对前置条件；不能因同一请求中提到走单而省略验证或擅自提交/推送。

作为宿主的 `bugfix` JSON 阶段使用时，只整理提交说明、验证结论与剩余风险；不得执行本说明中的提交、记录写入或评论命令。以 `prompts/bugfix.md` 和宿主阶段契约为准。

## 用户修复记录文件规则（全流程共用）

- 路径 `doc/bugfix/bugfix_<remote.sign.username 去掉点和空白>.md`（如 `jianrong.yan` → `bugfix_jianrongyan.md`）。
- 不存在时自动创建，表头固定 8 列：

  ```text
  | 走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion |
  ```

- 脚本内置：`resolve_bugfix_md_path()` 默认解析用户记录路径，`append_to_bugfix_md()` 自动建表头。
- **提测单列**：缺陷工单号以 `LAUNCHER-` 开头时**留空**（Launcher 自身的单无需关联提测单）。其他项目单（`SOC17MT6878NA-`/`SOC17MT6878GL-`/`JZXN5PHONE-` 等）按用户提供的单号填写；后续走单与提测单回写由 `jira-ready-to-release` 处理。
- `doc/` 目录不纳入 Git 提交。
- 历史统一文件 `doc/bugfix.md` 仅作格式模板与兜底，新记录一律写用户专属文件。

---

# 解决问题流程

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

仅在用户明确要求提交代码时，交给 [git-commit](../git-commit/SKILL.md)，按实际代码差异、验证结果和仓库现有风格生成说明并提交。该技能只提交本次源码、测试及必要构建配置，不依赖 Jira 工单号，不查询或更新工单，也不把 `doc/` 下的修复记录或其他文档混入提交。

提交成功后，读取并核对实际提交哈希供步骤 7 使用。用户未要求提交时跳过本步骤，保留代码差异；记录的提交列留空并说明未提交，不能把当前仓库 HEAD 冒充本次修复提交。

提交不授权评论、走单或推送。这些动作分别判断用户授权与前置条件，不能在提交结束后自动执行。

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

## 共享脚本参考

仅使用标准库，通过 HTTP 基本认证使用用户自己的账号（`remote.sign.username`/`remote.sign.password`），操作人显示为本人，不经过 MCP 网关。

**公共参数**（必须放在子命令**之前**）：`-u/--user`、`-t/--token`、`--server`（默认 `https://jira.tcl.com`）。`add-comment` 支持子命令后的 `--dry-run`，本地读取 `bugfix-get` 不使用该参数。

> 脚本**不会**自动从 `local.properties` 读取凭据，访问 Jira 的子命令必须显式传 `-u/-t`。只读查单推荐使用 `jira-read` 技能，它会自动解析凭据。

| 子命令 | 用途 | 需凭证 | 关键参数 |
|---|---|:---:|---|
| `add-comment <ids>` | 加评论 | 是 | `-m/--message`、`--from-file` |
| `bugfix-get <id>` | 读取修复记录中的对应行，输出 JSON | 否 | - |

本地记录读取使用以下参数；走单、字段更新、提测单回写及其参数说明均由 `jira-ready-to-release` 维护：

| 参数 | 说明 |
|---|---|
| `--cwd` | 项目根目录（定位 `local.properties` 与 `doc/bugfix`），默认当前目录 |
| `--bugfix-file` | 显式指定记录文件路径（优先级最高） |
| `--bugfix-user` | 记录归属用户名（默认取 `remote.sign.username`） |

> 路径优先级：`--bugfix-file` > 用户文件（`<cwd>/doc/bugfix/bugfix_<user去点>.md`）> 兜底 `<cwd>/doc/bugfix.md`。

共享脚本仍保留原有走单子命令以兼容既有调用，但这不改变技能职责。本技能不调用状态流转、字段更新或组合提交走单命令；相关请求交给独立走单技能核验。

# 总注意事项

- 代码注释用**英文**；用户明确要求（如 `Log.e`）以用户为准。
- 不动与本次缺陷无关的代码，不修文件内既有警告。
- 未给缺陷工单号时先询问；走单请求交给 `jira-ready-to-release` 核验提测单、修复记录和授权。
- **过度操作是最常见失误**：见「核心原则」。
- 多个缺陷共用同一修复时，用户修复记录中每单各一行，填写相同的提交哈希，分别概括问题描述。
- `doc/` 目录不纳入 Git 提交。
