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

## Jira 附件下载（jira-download）

[`jira-download/SKILL.md`](jira-download/SKILL.md) 与 `download.mjs` 是本智能体的独立下载适配器，不是 `llm-anr` 的一部分。

## Jira 日志下载（jira-log-downloader）

[`jira-log-downloader/SKILL.md`](jira-log-downloader/SKILL.md) 是独立的 Python Jira 日志与附件下载技能，支持 Jira 附件、描述或评论中的日志链接、T 盘分享链接、归档解压及日志片段过滤。它读取用户显式提供的凭据，或按技能文档从项目 `local.properties` 查找凭据；使用前请确认本地凭据与输出目录符合当前环境要求。

## Jira 缺陷提交说明（jira-commit）

[`jira-commit/SKILL.md`](jira-commit/SKILL.md) 根据 Jira 工单与实际代码变更生成团队格式的提交说明；配套 `references/` 和 `templates/` 一并保留。仅在用户明确要求提交时执行提交，不自动推送。

## Jira 工单解决说明（jira-update）

[`jira-update/SKILL.md`](jira-update/SKILL.md) 生成 Jira 工单的根因（`Root Cause`）、修复方案（`Solution`）、测试建议（`Test Suggestion`）与测试报告（`Test Report`）文本，复用与 `jira-commit` 一致的根因和方案。生成文本不等于已经测试或写入 Jira；真实验证结果与写入授权仍需单独确认。

## 缺陷修复与走单（jira-bugfix）

[`jira-bugfix/SKILL.md`](jira-bugfix/SKILL.md) 的原始技能名称为 `bugfix`，提供 TclLauncher 场景的修复、提交、按用户记录与按需走单流程；包含 `scripts/jira_actions.py` 及字段预设 `scripts/presets.json`。其中的项目规则、字段标识与预设需按目标项目核对，不能直接视为 Workflow 的通用业务规则。

## ProGuard 堆栈反混淆（proguard / launcher-deobfuscate）

[`proguard/launcher-deobfuscate/SKILL.md`](proguard/launcher-deobfuscate/SKILL.md) 提供 Launcher 崩溃堆栈反混淆：按版本号或提测单查找预发布路径，获取混淆映射归档，再使用配套 `deobfuscate.py` 解析并还原堆栈。脚本保持来源版本，仅依赖 Python 标准库；说明中的命令路径已适配本仓库。凭据从 `--cwd` 指定项目的 `local.properties` 或显式参数读取。

该脚本使用自带的 R8 风格解析器，不等同于官方 R8 堆栈还原工具（retrace）的完整兼容性验证；远端查询、下载及映射文件与实际构建的对应关系仍需实际核验。此处仅引入源码，不自动配置为 `mapping` / `decode` 阶段的命令适配器。

## 导入与执行边界

- 上述导入的技能包保留配套源码、模板和引用资料，不包含系统文件、Python 缓存与旧备份；同名文件先比较内容，仅更新存在差异的文件。
- 这些包尚未适配本智能体的[技能命令协议](../SKILL-CONTRACT.md)。现有 `config.example.json` 不变，`download` 仍使用 `jira-download`，`bugfix` 仍使用 `prompts/bugfix.md`，不因复制文件自动启用脚本或授予权限。
- 源技能引用的 `jira-read` 未包含在本次导入包中，相关只读操作仍需另行提供该技能或明确的等价接口。
- 导入不触发提交、推送、Jira 评论或状态流转。执行型接入仍须遵守目标项目的授权与验证要求，不得绕过 Workflow 的 TaskEffects/Gate。
