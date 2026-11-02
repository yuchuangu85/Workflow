---
name: bugfix
description: >-
  TclLauncher 项目的缺陷分析修复技能，覆盖根因分析、最小修复、验证以及用户明确要求的独立评论。
  用户提供崩溃堆栈或 defectID 并要求分析、修复或独立评论时使用。
  本地代码提交交给 git-commit；保存或查询修复记录交给 bugfix-record，本技能不保存或查询记录文件。
  不负责 Jira 状态流转；用户要求走单、transition、resolve、verified 或 ready to release 时改用 jira-ready-to-release。
  只读查单（工单内容、评论、自定义字段标识）使用 jira-read 技能，不要在本技能里手动拼接 curl 命令。
---

# 缺陷分析修复

本技能负责根因分析、按注释规范改码、验证和明确要求的独立评论。保存或查询修复记录交给 [bugfix-record](../bugfix-record/SKILL.md)，本技能不实现记录文件写入、路径解析或查询。

走单已拆到独立的 [jira-ready-to-release](../jira-ready-to-release/SKILL.md)。修复完成、代码提交或评论成功都不代表 Jira 状态已经流转，不能自动衔接走单。

本技能使用独立的 [scripts/bugfix_actions.py](scripts/bugfix_actions.py)，只包含评论接口，不包含本地记录、状态流转、字段更新、处理人修改或代码提交。脚本仅依赖标准库，不导入其他技能脚本。下文 `$BA` 指它：

```bash
BA=<本 SKILL.md 所在目录>/scripts/bugfix_actions.py
```

本项目的提交规范在 `.agents/AGENTS.md`（CodeBuddy 下为 `.codebuddy/CODEBUDDY.md`，内容等同）。

## 核心原则：不要过度操作

分析、修复、提交、保存记录、评论与走单分别判断授权。用户只要求分析或修复时，不自动提交、保存记录或评论；「按流程处理」「补充到 bugfix」也不授权走单。添加评论与状态流转相互独立：要评论不等于要走单，说不要走单也不等于不能加评论。

| 用户话术 | 动作 |
|---|---|
| 「提交代码」 | 交给 `git-commit`，不自动保存记录、评论或流转 |
| 「补充/总结到 bugfix」「保存修复记录」「记录一下」 | 交给 `bugfix-record`，不必重新分析、不碰 Jira |
| 「加评论」「add-comment」 | 步骤 7 添加独立评论，**不做状态流转** |
| 「提交 + 加评论」 | 先按授权交给 `git-commit`，再处理明确要求的独立评论，不自动保存记录或流转 |
| 「走单」「transition」「resolve」「verified」「ready to release」「一键走新单」 | 交给 `jira-ready-to-release`，本技能不流转状态 |
| 「走单 + 评论」 | 交给 `jira-ready-to-release` 处理整次走单，不在本技能重复加评论 |

话术含糊时只处理已明确的分析修复部分，不主动保存、提交、查单或发起状态流转。若用户同时要求修复和走单，先完成当前修复与真实验证，再交给独立走单技能核对前置条件；不能因此省略验证或擅自提交/推送。

作为宿主的 `bugfix` JSON 阶段使用时，只整理提交说明、验证结论与剩余风险；不得执行本说明中的提交、记录写入或评论命令。以 `prompts/bugfix.md` 和宿主阶段契约为准。

# 解决问题流程

## 步骤 1：解析输入

1. 提取**缺陷工单号（defectID）**与**崩溃信息**。未给工单号时必须主动询问，不得编造。多个工单号对应同一修复时全部记录。
2. 读 `local.properties` 的 `remote.sign.username` 作为注释作者名（**不得硬编码**），不读取密码。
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

提交成功后如实返回实际提交信息。用户未要求提交时跳过本步骤，保留代码差异，不把当前仓库 HEAD 冒充本次修复提交。

提交不授权评论、走单或推送。这些动作分别判断用户授权与前置条件，不能在提交结束后自动执行。

## 步骤 7：添加评论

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
python3 "$BA" -u <user> -t <password> add-comment <defectID> --from-file <utf8_comment_file>
```

`-u/-t` 必须在子命令**之前**。成功后删除临时文件，把评论标识反馈用户。

> **编码（Windows，强制）**：中文 Jira 评论禁止经 cmd/PowerShell 命令行参数或重定向生成。必须用 Python `Path.write_bytes(text.encode('utf-8'))` 写 UTF-8 文件，写完 `Path.read_bytes().decode('utf-8')` 校验，再用 `--from-file` 传入。

---

## 独立脚本参考

仅使用标准库，通过 HTTP 基本认证使用用户自己的账号（`remote.sign.username`/`remote.sign.password`），操作人显示为本人，不经过 MCP 网关。

**公共参数**（必须放在子命令**之前**）：`-u/--user`、`-t/--token`、`--server`（默认 `https://jira.tcl.com`）。`add-comment` 支持子命令后的 `--dry-run`。

> 脚本**不会**自动从 `local.properties` 读取凭据，访问 Jira 的子命令必须显式传 `-u/-t`。只读查单推荐使用 `jira-read` 技能，它会自动解析凭据。

| 子命令 | 用途 | 需凭证 | 关键参数 |
|---|---|:---:|---|
| `add-comment <ids>` | 加评论 | 是 | `-m/--message`、`--from-file` |

脚本只接受 `add-comment`，不提供记录或走单命令，也不自动转发。保存或查询记录使用 `bugfix-record`；走单使用 `jira-ready-to-release`。单独复制本技能即可使用评论脚本，但真实评论仍须明确授权和显式凭据。

# 总注意事项

- 代码注释用**英文**；用户明确要求（如 `Log.e`）以用户为准。
- 不动与本次缺陷无关的代码，不修文件内既有警告。
- 未给缺陷工单号时先询问；走单请求交给 `jira-ready-to-release` 核验提测单、修复记录和授权。
- **过度操作是最常见失误**：见「核心原则」。
- 保存记录的要求转交 `bugfix-record`，不能用当前技能直接写入文件。
