# Skill 源码与适配器

## llm-anr（Git submodule）

- 仓库：<https://github.com/yuchuangu85/llm-anr>
- 路径：`jira-agent/skills/llm-anr/`
- 用途：Android ANR 证据提取、按 ANR 分组及保守的多来源分析；支持 trace、EventLog、logcat/AnrManager、meminfo 与 kernel 证据。
- 主入口：[`llm-anr/scripts/anr_to_ai.py`](llm-anr/scripts/anr_to_ai.py)，Python 3.12+，运行时仅 Python 标准库。
- 使用契约：先读 [`llm-anr/AGENTS.md`](llm-anr/AGENTS.md) 与 [`llm-anr/README-zh.md`](llm-anr/README-zh.md)。
- 输入分发超时专项：[`llm-anr/skills/input-dispatch-timeout-anr-analysis/SKILL.md`](llm-anr/skills/input-dispatch-timeout-anr-analysis/SKILL.md)，分析已分发事件的 FINISHED/ACK 与连接等待队列，不与无焦点窗口等待混用。
- 无焦点窗口专项：[`llm-anr/skills/no-focused-window-anr-analysis/SKILL.md`](llm-anr/skills/no-focused-window-anr-analysis/SKILL.md)，分析 focused application 与实际窗口焦点、等待超时及恢复。
- 手势/Recents 专项：[`llm-anr/skills/gesture-anr-analysis/SKILL.md`](llm-anr/skills/gesture-anr-analysis/SKILL.md)，仅在匹配专项条件时作为基线增量，不替代普通 ANR 分析。

在父仓库根目录初始化：

```bash
git submodule update --init --recursive -- jira-agent/skills/llm-anr
```

如当前网络 HTTPS 不通、但已配置 GitHub SSH，可仅对该命令切换传输，不修改共享 URL：

```bash
git -c 'url.git@github.com:.insteadOf=https://github.com/' \
  submodule update --init --recursive -- jira-agent/skills/llm-anr
```

主仓库通过 gitlink 固定子仓库 commit；普通初始化不会自动追到最新版本。需要升级时，在子仓库显式 fetch/checkout 经验证的版本，然后单独审阅并更新父仓库指针。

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

当前变更仅引入并固定技能源码依赖。上游 CLI 不是本 Agent 的 `jira-agent.skill.v1` 单 JSON 适配器，因此不直接将 `anr_to_ai.py` 配置为 `skills.anr.command`；当前 `anr` 阶段仍使用 `prompts/anr.md`。执行型接入需要将上下文提取结果、原始证据引用及分析结果转换为 [Skill 接口](../SKILL-CONTRACT.md)，不得以自然语言输出冒充已核验的 JSON 结果。子仓库内部文件保持原样，升级不夹带父项目定制修改。

## jira-download

[`jira-download/SKILL.md`](jira-download/SKILL.md) 与 `download.mjs` 是本 Agent 的独立下载适配器，不是 `llm-anr` 的一部分。
