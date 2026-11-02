# 技能源码与适配器

技能正文、适用说明和参考资料使用中文。技能标识、文件路径、命令参数、环境变量、API 与 JSON 字段、日志原文、固定分析槽位及提交/Jira 模板中的固定文本保持原样，避免影响调用和输出格式。

## ANR 分析（llm-anr，Git 子模块）

- 仓库：<https://github.com/yuchuangu85/llm-anr>
- 路径：`jira-agent/skills/llm-anr/`
- 用途：Android ANR 证据提取、按 ANR 分组及保守的多来源分析；支持 trace、EventLog、logcat/AnrManager、meminfo 与 kernel 证据。
- 主入口：[`llm-anr/scripts/anr_to_ai.py`](llm-anr/scripts/anr_to_ai.py)，Python 3.12+，运行时仅 Python 标准库。
- 使用契约：先读 [`llm-anr/AGENTS.md`](llm-anr/AGENTS.md) 与 [`llm-anr/README-zh.md`](llm-anr/README-zh.md)。
- 输入分发超时专项：[`llm-anr/skills/input-dispatch-timeout-anr-analysis/SKILL.md`](llm-anr/skills/input-dispatch-timeout-anr-analysis/SKILL.md)，分析已分发事件的 FINISHED/ACK 与连接等待队列，不与无焦点窗口等待混用。
- 无焦点窗口专项：[`llm-anr/skills/no-focused-window-anr-analysis/SKILL.md`](llm-anr/skills/no-focused-window-anr-analysis/SKILL.md)，分析获焦应用与实际窗口焦点、等待超时及恢复。
- 手势/最近任务专项：[`llm-anr/skills/gesture-anr-analysis/SKILL.md`](llm-anr/skills/gesture-anr-analysis/SKILL.md)，仅在匹配专项条件时作为基线增量，不替代普通 ANR 分析。

在父仓库根目录初始化：

```bash
git submodule update --init --recursive -- jira-agent/skills/llm-anr
```

如当前网络 HTTPS 不通、但已配置 GitHub SSH，可仅对该命令切换传输，不修改共享 URL：

```bash
git -c 'url.git@github.com:.insteadOf=https://github.com/' \
  submodule update --init --recursive -- jira-agent/skills/llm-anr
```

主仓库通过 Git 子模块引用固定子仓库提交；普通初始化不会自动追到最新版本。需要升级时，在子仓库显式获取并检出经验证的版本，然后单独审阅并更新父仓库指针。

### 生成 ANR 分析上下文

先将输入准备到本次运行的派生/暂存目录，保留 `raw/` 原始证据不变，再运行：

```bash
python3.12 jira-agent/skills/llm-anr/scripts/anr_to_ai.py \
  /absolute/path/to/staged-bugreport \
  --package com.example.app \
  --out-dir /absolute/path/to/derived/anr-context
```

使用 Python 3.12+；macOS 的系统 `python3` 可能仍为 3.9，不能用于运行该项目。

该命令生成 `index.json` 及逐 ANR 的 `anr_analysis.md`、`logcat.txt`、`anr_reconstruction.md` 和 `anr_reconstruction.json`，**不代表模型分析或最终根因已经完成**。按上游工作流逐来源分析并填写综合槽位，再刷新过程重建：

```bash
python3.12 jira-agent/skills/llm-anr/scripts/reconstruct_anr.py \
  /absolute/path/to/derived/anr-context
```

重建结果区分日志观察、机制推断和未知缺口；不是实际运行回放，也不证明设备已复现。

当前集成仅引入并固定技能源码依赖。上游命令行工具不是本智能体的 `jira-agent.skill.v1` 单 JSON 适配器，因此不直接将 `anr_to_ai.py` 配置为 `skills.anr.command`；当前 `anr` 阶段仍使用 `prompts/anr.md`。执行型接入需要将上下文提取结果、原始证据引用及分析结果转换为[技能接口](../SKILL-CONTRACT.md)，不得以自然语言输出冒充已核验的 JSON 结果。子仓库的技能文档翻译与上游源码升级分开审阅；提交翻译时先提交子模块文档，再同步父仓库引用，不夹带可执行源码或父项目功能定制。

## Jira 日志与视频下载（jira-download）

[`jira-download/SKILL.md`](jira-download/SKILL.md) 是合并后的唯一下载 Skill 入口，主要下载工单中的日志与视频，不是 `llm-anr` 的一部分。保留 `jira-download` 名称，因为默认 Node 适配器本来就支持这两类内容，名称准确且不破坏 `config.example.json` 及本机 `config.json` 的默认路径。

默认 `skills.download` 仍由 [`jira-download/download.mjs`](jira-download/download.mjs) 执行 `download` 角色和原 `jira-agent.skill.v1` 单 JSON 协议：HTTPS 同源、拒绝重定向、单文件/总量流式大小预算、不覆盖文件、不跟随符号链接、不解压原始归档。外链在 `unavailable` 中报告并按宿主原逻辑阻塞，不自动回退 Python。

可选 Python CLI [`jira-download/scripts/jira_log_downloader.py`](jira-download/scripts/jira_log_downloader.py) 及其说明 [`jira-download/references/python-downloader.md`](jira-download/references/python-downloader.md) 也在同一技能包内，用于已授权的描述/最新评论外链、`pan.tcl` 网盘及自动解压。它读取目标项目 `local.properties` 或显式凭据，控制台输出不是单 JSON；默认关闭 SSL 证书校验并自动解压，不具备 Node 相同的流式预算和原始证据保护。仅在可信代码和明确授权下独立运行，派生产物不能覆盖 Agent `raw/`，不自动接到宿主 `download` 阶段。

原 [`log_filter.py`](jira-download/scripts/log_filter.py) 和 [`log_filter.bat`](jira-download/scripts/log_filter.bat) 一同迁入 `jira-download/scripts/`。Node 和 Python 脚本内容不变，仅归并资源；Python 说明不是第二个 SKILL 入口。本次不涉及主应用内置 Application Skill `jira-log-downloader` 的 ID、绑定或门禁，不作全局重命名。

## Git 纯代码提交（git-commit）

[`git-commit/SKILL.md`](git-commit/SKILL.md) 仅根据本地 Git 差异生成提交说明，不依赖 Jira 工单号或凭据，不查询或写入 Jira，不隐式调用外部工单服务、不自动加 `Closes`、不评论或走单、不推送。只有用户明确要求提交时，才提交本次任务范围内的源码、测试及必要构建/依赖配置；只要求生成说明不执行 commit。默认不提交文档、修复记录、日志、产物或秘密，保留无关改动及用户暂存，不能明确隔离时停止提交。

提交范围见 [`git-commit/references/commit-scope.md`](git-commit/references/commit-scope.md)，通用模板见 [`git-commit/templates/commit-message.txt`](git-commit/templates/commit-message.txt)。它不是新增自动执行阶段，不修改宿主配置、源码或 schema，也不因导入获得提交权限。

## Jira 工单解决说明（jira-update）

[`jira-update/SKILL.md`](jira-update/SKILL.md) 生成 Jira 工单的根因（`Root Cause`）、修复方案（`Solution`）、测试建议（`Test Suggestion`）与测试报告（`Test Report`）文本。它与 `git-commit` 可复用已核验的代码事实，但职责独立，不再共享 Jira 输入或固定模板；`git-commit` 不需要这些工单资料。生成文本不等于已经测试或写入 Jira；真实验证结果与写入授权仍需单独确认。

## 缺陷分析修复与独立评论（jira-bugfix）

[`jira-bugfix/SKILL.md`](jira-bugfix/SKILL.md) 的原始技能名称为 `bugfix`，负责 TclLauncher 场景的根因分析、修复、验证和明确要求的独立评论，明确授权的提交步骤转交 `git-commit`，保存或查询记录转交 [`bugfix-record`](bugfix-record/SKILL.md)，不执行 Jira 状态流转。作为宿主 `bugfix` 阶段使用时仍使用 `prompts/bugfix.md`，只整理 `{summary,commitMessage,verificationSummary,remainingRisks}` JSON 资料，不自动执行提交、记录保存或评论。

独立评论脚本为 [`jira-bugfix/scripts/bugfix_actions.py`](jira-bugfix/scripts/bugfix_actions.py)，仅提供 `add-comment`；不保留 `bugfix-get`、记录保存、路径函数或常量，不依赖新记录技能脚本。不包含 `transition` / `chain` / `update-fields` / `submit-resolve` 等实现、预设或处理人修改能力，不导入其他技能脚本。

## 本地修复记录（bugfix-record）

[`bugfix-record/SKILL.md`](bugfix-record/SKILL.md) 独立负责保存和查询修复记录，脚本为 [`bugfix-record/scripts/bugfix_records.py`](bugfix-record/scripts/bugfix_records.py)。CLI 为 `append --from-file <record.json>`、`get <defectID>`（兼容别名 `bugfix-get`）。输入 JSON 字段为 `defect_id`、`test_issue`、`commit`、`description`、`root_cause`、`solution`、`test_suggestion`，全部是本地数据；只要求记录时直接调用此技能，不必重新分析。

`--bugfix-file` 显式路径优先；否则在 `--cwd`（默认当前目录）下，优先使用 `--bugfix-user`，再仅从 `local.properties` 读取 `remote.sign.username`。用户名去点和空白后，目标文件为 `doc/bugfix/bugfix_<用户名去点和空白>.md`；无用户名时沿用历史 `doc/bugfix.md`。不读取密码或其他认证凭据，不访问 Jira、不执行 Git、评论或走单。

与 release 兼容的八列表头为 `走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion`。共享的是目标项目记录格式，而非源码；release 自包含读取及成功后回写记录，不导入 `bugfix-record`。该技能不是新增自动执行阶段，导入不授予记录保存权限。

## Jira 走单与发布就绪（jira-ready-to-release）

[`jira-ready-to-release/SKILL.md`](jira-ready-to-release/SKILL.md) 承接用户明确要求的走单，覆盖 `Defect_new` 到 `READY TO RELEASE` 及普通缺陷的 `Opened,Resolve,Verified_SW` 流转，维护字段核验、处理人恢复、标签与评论、`Sync to Main` 和本地提测单回写的完整判定。仅修复、提交代码或单独评论不触发该技能。

若用户同时要求提交代码与走单，先由 `git-commit` 完成授权的代码提交，再独立核验走单条件并调用 `jira-ready-to-release`，不能合并调用。提交成功不替代走单授权、验证或真实回执。

包内脚本为 [`jira-ready-to-release/scripts/jira_actions.py`](jira-ready-to-release/scripts/jira_actions.py)，字段预设为 [`jira-ready-to-release/scripts/presets.json`](jira-ready-to-release/scripts/presets.json)。两者由原混合脚本与预设逐字节机械迁入，完整保留原 CLI 子命令兼容性，包括技能不调用的 `submit-resolve`；保留实现不扩大技能的调用职责或授权。字段与预设仍需按目标项目核对，不能视为 Workflow 的通用业务规则。

各包无跨包脚本依赖；release 可独立复制运行，无需 bugfix 或记录技能包文件，但仍需目标项目记录、凭据与明确授权。原脚本与预设完整保持不变，自包含读取记录、成功后回写记录，不导入 `bugfix-record`；记录格式兼容见上述新技能摘要，数据兼容而非源码共享。`git-commit` 不使用这些 Jira 依赖。Python 位置参数 CLI 仍不是单 JSON 命令适配器；此次职责拆分不新增 JSON 适配器、不自动接通 Agent 的 `transition` 执行阶段、不授予 Jira 写权限。

代码提交 `git-commit`、保存记录 `bugfix-record`、独立评论 `jira-bugfix`、走单 `jira-ready-to-release` 分别判断授权；修复完成不自动保存、commit、评论或走单。

## ProGuard/R8 堆栈反混淆（proguard）

[`proguard/SKILL.md`](proguard/SKILL.md) 与 [deobfuscate.py](proguard/deobfuscate.py) 直接位于 `proguard/`，技能标识统一为 `proguard`。当前实现仍面向 Launcher 崩溃堆栈：按版本号或提测单查找预发布路径，获取混淆映射归档，再解析并还原堆栈；展平与改名不表示扩展为所有项目的通用工具。脚本执行逻辑不变，仅更新名称说明；凭据从 `--cwd` 指定项目的 `local.properties` 或显式参数读取。

该脚本使用自带的 R8 风格解析器，不等同于官方 R8 堆栈还原工具（retrace）的完整兼容性验证；远端查询、下载及映射文件与实际构建的对应关系仍需实际核验。此处仅引入源码，不自动配置为 `mapping` / `decode` 阶段的命令适配器。

## 导入与执行边界

- 上述导入的技能包保留配套源码、模板和引用资料，不包含系统文件、Python 缓存与旧备份；同名文件先比较内容，仅更新存在差异的文件。
- 除默认 `jira-download/download.mjs` 已实现本智能体的[技能命令协议](../SKILL-CONTRACT.md) 外，其余指令包及可选 Python CLI 不等于已接通相应执行阶段。现有 `config.example.json` 不变，`download` 仍使用 `jira-download`，`bugfix` 仍使用 `prompts/bugfix.md`，不因复制文件自动启用脚本或授予权限。
- 源技能引用的 `jira-read` 未包含在本次导入包中，相关只读操作仍需另行提供该技能或明确的等价接口。
- 导入不触发记录保存、提交、推送、Jira 评论或状态流转。执行型接入仍须遵守目标项目的授权与验证要求，不得绕过 Workflow 的 TaskEffects/Gate。
