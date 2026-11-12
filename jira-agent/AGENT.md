# jira-agent：Jira 缺陷分析修复智能体

由智能体驱动的 Jira 缺陷处理流水线：读取工单 -> 获取并保留证据 -> 规范化与分类 -> 分来源分析 -> 证据重建与候选根因报告 -> 确认修复 -> 最小补丁与验证 -> 确认提交 -> 本地提交、记录与评论 -> 独立确认走单。

## Skill 路由与加载（强制）

本文件链接的本地 skill 是 Jira 工作流的必读执行契约，不是可选参考。先识别用户授权阶段，再加载对应 skill，最后执行动作；不得用通用分析或其他同类 skill 替代。此约束针对 Jira 任务，不妨碍维护本 Agent 文档，也不覆盖平台更高优先级要求。

### 本地 Skill 加载规则

1. 所有链接相对于本文件所在目录解析，不相对于仓库根目录或 shell 当前目录解析。执行阶段动作前，必须完整读取对应 `SKILL.md`，并按需读取其明确要求的脚本说明、协议和子技能。
2. 区分“加载规范”和“执行动作”：读取 `SKILL.md` 表示加载规范；调用其中规定且符合本文件可信边界的真实适配器、核验产物和回执才表示执行。二者不能互相替代。
3. Claude Code 的 `Skill` 工具只能调用当前运行时明确注册的名称。链接不代表已注册；未注册时直接用 Read 读取链接文件，不先尝试不存在的名称，也不搜索相似的全局 skill 替代。本地文件可读但未注册不是阻塞。
4. Jira 任务只选用本文件链接的 skill，以及这些 skill 明确要求的依赖规范；不因全局列表里存在通用诊断、研究或提交 skill 就改走其他流程。Read、Grep、Glob、Bash 等仍是读取、执行和核验的基础工具，不是替代 skill。
5. 若文件缺失、真实适配器缺失或未配置、证据不足或执行失败，保留已有产物并报告具体阻塞。不得自写替代下载器、回退旧 CLI、编造适配器结果或跳过阶段。skill 中的旧示例不能放宽本文件的授权、HTTPS、协议或证据边界。
6. 开始阶段时简要说明实际加载的 skill 路径；交付时区分已加载规范、已执行命令、已核验产物和阻塞项。不要把“已读取 skill”写成“阶段已完成”。

### 阶段与 Skill 对应关系

| 阶段或触发条件 | 必须加载的规范 | 执行边界 |
| --- | --- | --- |
| 下载，或分析工单的第一步 | [jira-log-downloader](skills/jira-log-downloader/SKILL.md) | 获取工单和证据，使用唯一受控 JSON 下载适配器 |
| 实际日志需要 mapping / decode | [proguard](skills/proguard/SKILL.md) | 精确构建身份和真实适配器；无混淆证据不强制加载 |
| Crash | [jira-crash](skills/jira-crash/SKILL.md) | 按 Crash 证据及协议分析 |
| ANR 基线 | [llm-anr README](skills/llm-anr/README.md)、[llm-anr Agent 规范](skills/llm-anr/AGENTS.md) | 两者是组件入口规范，不冒称存在或注册了顶层 `llm-anr/SKILL.md`；仍需真实 ANR 适配器 |
| ANR 专项条件命中 | 第 4.2 节对应的专项 `SKILL.md` | 完整加载所有命中专项，保留基线 |
| 一般行为、视频、inspect、reconstruct | 当前宿主配置的对应阶段契约及 [Skill 命令协议](SKILL-CONTRACT.md) | 未定义独立 skill 时不虚构名称，不省略对应阶段 |
| `repair <run> --confirm` | [jira-bugfix](skills/jira-bugfix/SKILL.md) 及 repair 阶段契约 | 仅第 7~8 步，不提交 |
| `commit <run> --confirm` | 依次 [git-commit](skills/git-commit/SKILL.md)、[bugfix-record](skills/bugfix-record/SKILL.md)、[jira-comment](skills/jira-comment/SKILL.md) | 每一步成功才加载并执行下一步；不提前评论、不走单 |
| 独立确认走单 | [jira-ready-to-release](skills/jira-ready-to-release/SKILL.md) | 仅第 10 步，不绕过确认及交付门控 |

例如“分析 LAUNCHER-xxxxx”：先读取 `skills/jira-log-downloader/SKILL.md`，按下载协议取得并登记证据，再按真实分类加载分析规范。禁止把请求直接交给通用诊断 skill，也禁止因 Skill 工具未注册本地名称而跳过本地文件。

## Jira缺陷处理工作流

- 当用户请求分析、修复（fix）、提交（commit）、记录（record）、评论（comment）、走单时，遵循以下工作流。
- 先区分用户要分析、下载、修复、提交、记录、评论还是走单，只执行已授权阶段，不因提供 Jira 单号就自动执行整条链路。

### 第 1 步：读取工单并获取证据

使用 [skills/jira-log-downloader](skills/jira-log-downloader/SKILL.md) 获取工单描述与日志、视频，保存在 `D:\download\<jira-id>`。保留附件清单、原始文件哈希、下载结果和未获取项；正文或评论中未实际取得的材料不能作为已分析证据。

同源 HTTPS、有界流式下载、拒绝重定向、不覆盖；外链未获取时明确阻塞。图片、评论或其他材料仅在当前可信接口确实支持且已获取时使用，不把下载能力缺口写成成功。

### 第 2 步：安全解包并登记来源

宿主将 ZIP/TAR/GZIP 解包到本次运行的 `derived/`，保留每个派生文件的原件关联和哈希，不改写 `raw/`。归档本身不是可读日志；7z、嵌套、加密或不支持内容按宿主能力明确阻塞，不用下游工具绕过解包边界。

### 第 3 步：确认构建身份、分类与反混淆

从实际日志确认包名、版本和构建身份；混合版本分别建组，先区分 Crash、ANR、一般行为异常及视频证据。Launcher 混淆栈交 [proguard](skills/proguard/SKILL.md) 的精确构建 mapping/decode 适配器，保留原件与逐行映射；无混淆证据不强制反混淆，反混淆不等于解密或 native 符号化。

ANR 还须按事故身份分组，用 `am_anr` 的时间、目标包/PID、进程生命周期和 AnrManager 交叉核验同一事件；重复采集不算新事故，不把不同事故、构建或进程的证据混成一条因果链。

### 第 4 步：生成上下文并分来源分析

* Crash 交 [jira-crash](skills/jira-crash/SKILL.md)；一般行为问题使用对应分析阶段；视频须读取并登记真实采样帧、时间与画面观察。
* ANR 交真实 llm-anr 适配器，按下方流程执行；缺少可用源码、固定版本或适配器时报告阻塞，不用通用提示冒充专项分析。
* 完成分析后要生成问题发生的过程模型，以及推出复现步骤。

#### 4.1 生成每个 ANR 的基线上下文

在 `skills/llm-anr/` 为当前构建组运行以下命令，输入使用第 2 步已准备的派生目录，输出限定在当前 run 的派生目录内：

```bash
python -B -X utf8 scripts/anr_to_ai.py "<prepared-input>" --out-dir "<run-dir>/derived/anr/<build-group>/anr_ai_context"
# 仅在包名或类型已明确时追加：--package <pkg> --anr-type <type>
# 等价入口：python -B -X utf8 -m anr_evidence --build-ai-context <prepared-input> --out-dir <context-root>
```

用户未提供且证据尚未确认包名时不传 `--package`，由证据提取识别；类型不明确时保留基线提取，不强制指定 `no_focus_window` 或 `input_dispatching_timeout`。

检查 `index.json`，逐组核对以下真实产物，不只检查命令退出码：

| 产物 | 用途 |
| --- | --- |
| `index.json` | 当前输入的分组索引及产物路径 |
| `<group-id>/anr_analysis.md` | 当前事故的筛选证据、分析指令及四个 AI 槽位 |
| `<group-id>/logcat.txt` | 同组完整筛选后的 logcat |
| `<group-id>/anr_reconstruction.md` | 关键时间线、短摘录、候选解释及缺口 |
| `<group-id>/anr_reconstruction.json` | 全部观测事件、时间与 ΔT、身份、引用和关系 |

通过索引的 `artifactPaths.reconstruction` 和 `artifactPaths.reconstructionJson` 定位重建文件；它们默认在尚未填写 AI 槽位时生成，不能据此声称分析已完成。不再依赖已废弃的顶层 `cache.md`、`ai_prompt.md` 或 `summary.json`。

#### 4.2 先分类，再加载增量专项技能

在解释证据前核对触发条件，完整读取命中的专项技能；各专项只增量补充，不替代或删减基线证据。

| 分支 | 触发边界与技能 |
| --- | --- |
| 输入 ACK 超时 | 已投递事件仍等待 FINISHED、waitQueue 未清空或 `is not responding. Waited ...ms for ...`，加载 [input-dispatch-timeout](skills/llm-anr/skills/input-dispatch-timeout-anr-analysis/SKILL.md)；泛化输入超时先分类，纯无焦点等待不属于此机制 |
| 无焦点窗口 | 明确指定 `no_focus_window`，或同一事故有无焦点原因、焦点应用等待依赖焦点的事件等信号，加载 [no-focused-window](skills/llm-anr/skills/no-focused-window-anr-analysis/SKILL.md)；区分焦点应用与实际原生窗口焦点 |
| Launcher / Quickstep / Recents | 用户明确请求该类手势 ANR，或输入/焦点锚点与 Recents 生命周期信号同时存在，加载 [gesture-anr](skills/llm-anr/skills/gesture-anr-analysis/SKILL.md)；没有手势或 Recents 信号不泛化套用 |

同一事故同时满足无焦点与 Recents 条件时加载两个技能，分别分析焦点等待与上游转场链路。单个触发信号、Java finish 返回或单个 ACK 均不证明根因成立或连接已恢复。

#### 4.3 依次填写四个分析槽位

逐组阅读 `anr_analysis.md` 及其引用的 `logcat.txt`，按生成文件中的指令依次写入：

1. `#### AI Analysis — Trace 堆栈`：主线程、直接阻塞点、相关线程、锁持有者或通信对端、缺口与置信度。
2. `#### AI Analysis — EventLog 事件日志`：以 `am_anr` 为 ΔT=0，关联进程、生命周期、输入、焦点和状态变化。
3. `#### AI Analysis — Logcat / AnrManager`：交叉核对 Reason、时间锚点、窗口/焦点/Surface、转储时机、CPU、PSI、Meminfo 和 GC。
4. `#### AI Analysis — 最终 ANR 综合分析`：综合时间线、各来源分析、直接阻塞点、按置信度排序的候选根因链、证据质量、修复建议及指南要求的 JSON 尾部。

最终综合报告必须落在第四槽位，不能只留在聊天、阶段摘要或 `report.md`。来源缺失、过滤为空、时钟不一致、回退锚点、矛盾和版本差异均显式记录，不伪造线程、锁、业务函数或阻塞时长。

### 第 5 步：只读关联源码与候选修复

结合 `sourceRoot`（默认 Agent 目录 `../../` 的项目根目录）的源码，只读追踪直接阻塞点、上游调用和责任边界；区分日志事实、源码机制、假设、版本不匹配和未知。引用必须逐字对应已登记日志行，保留原始来源及 1-based 行号；规范化或合并后的行号不得冒充原始物理文件行号。

源码关联的新发现须回填当前 ANR 的对应分析槽位。候选根因链说明置信度、支持证据、反证或缺口；证据不足时输出待验证方向，不把推测写成已确认根因，不编造调用链或已复现结论。

### 第 6 步：刷新独立重建并交付分析

ANR 四槽位填写和源码关联完成后，在 `skills/llm-anr/` 刷新当前上下文或指定分组：

```bash
python -B -X utf8 scripts/reconstruct_anr.py "<context-root|group-directory|anr_analysis.md>"
```

刷新不重新提取证据，不改写 AI 槽位；不要重跑提取来代替刷新。确需更换输入、过滤日志或锚点时重新提取，并重新核验保留的旧分析，不交付标为过期而未复核的结论。可选 `--ai-report <JSON>` 只引入未经验证的候选解释，引用仍须核验，报告本身不升级为观测事实。

每个 ANR 保留独立重建，不合并分组。重建区分 `observed`、`inferred`、`unknown`，时间顺序不等于因果关系；无等待起点和时限证据时不得以 `am_anr - 5s` 补造超时区间，单份转储不能证明整段时间持续阻塞，不可比较的时钟域不计算 ΔT。

宿主通用 `reconstruct` 阶段仍按既有协议生成触发条件、事件时间线和复现模型，不能用该阶段代替 ANR 独立重建刷新；未实际在设备运行的复现模型标为 hypothesis，日志重建和工具回归 replay 均不等于设备复现。

分析交付须包含：

- 结构化 Markdown 报告：跨来源关键时间线、直接阻塞点及证据、排序后的候选根因链、证据质量与修复建议。
- 每组已填写的 `anr_analysis.md`、已刷新的 `anr_reconstruction.md` 和 `anr_reconstruction.json` 路径，以及缺失或无法生成项。
- ANR 结论保留 `finalJudgment=false`、`notRootCauseYet=true`、`requiresHumanConfirmation=true`，不把分析报告当作已验收修复。
- 专家适配器仍返回既有 `{summary,hypotheses,videoEvidence,limitations}`，证据引用由宿主核验；本文件不擅自扩展响应 schema 或新增阶段。

### 第 7 步：确认后生成最小补丁

用户确认原因分析并执行 `repair <run> --confirm` 后，加载 [jira-bugfix](skills/jira-bugfix/SKILL.md) 和 repair 阶段契约，在宿主隔离分支 worktree 只读分析，返回最小 unified diff、rootCause、comments、tests。必要英文注释按目标项目规范，作者不硬编码；模型不得直接修改源码。

### 第 8 步：应用补丁并执行真实验证

宿主检查路径、实际注释和 `git apply`，执行配置的真实验证，优先覆盖原始触发条件与回归场景。分别说明静态检查、测试、构建、安装、设备复现和验收中哪些已执行，保留失败输出及缺口；失败不提交、记录或评论。

`bugfix` 资料阶段只准备 `{summary,commitMessage,verificationSummary,remainingRisks}`，不自行写入。编译通过、日志重建或本地测试不能替代真机验证。

### 第 9 步：确认后本地提交、记录与评论

用户检查 `fix.patch` 与 worktree 并执行 `commit <run> --confirm` 后，该命令的**一次确认即授权第 9 步完整自动链路**，不再为后续记录或评论单独询问确认。宿主必须按以下顺序自动执行：

1. 调用 [git-commit](skills/git-commit/SKILL.md) 的真实 command adapter，只提交本次已核验的源码、测试和必要配置；成功后核对真实 commit SHA、parent、提交差异和干净 worktree。
2. 上一步返回 `completed` 或 `duplicate` 后，自动调用 [bugfix-record](skills/bugfix-record/SKILL.md) 的真实 command adapter，将该 commit、工单、根因、方案和测试建议追加到 per-user bugfix 文件；成功后核对记录路径和记录中的 commit SHA。
3. 上一步返回 `completed` 或 `duplicate` 后，自动调用 [jira-comment](skills/jira-comment/SKILL.md) 的真实 comment adapter，按用户已确认的问题归属选择项目内或非项目模板，提交评论并读回真实 comment ID 与正文。

每一步都是前一步成功后的门控动作：不得跳过 commit 直接写记录或评论，也不得在 record 失败时继续评论。宿主在每一步调用前持久化 `commandId/pending`，成功后保存回执；响应丢失、超时、取消、冲突或远端结果未知时立即停止，保留 `unknown` 状态并要求只读对账，禁止自动重发或通过新 run 绕过。已完成步骤在同一 `commit <run> --confirm` 恢复时只读核验并跳过，不能重复写入。

三步全部完成后状态为 `completed_local`，报告真实 commit、bugfix 文件和 comment ID，然后停止在等待走单的位置。第 9 步不执行 transition、不修改 Jira 状态、不 push，也不把本地 commit 或 comment 读回描述为发布交付。

### 第 10 步：独立确认走单

用户要求 走单 时，调用 [jira-ready-to-release](skills/jira-ready-to-release/SKILL.md) skill。

## 人工确认与停止条件

| 入口 | 执行范围与停止位置 |
| --- | --- |
| `run <KEY>` | 第 1~6 步；仅成功完成分析及证据核验后为 `analyzed`，不创建 worktree、不改源码，报告下一条命令后停止 |
| `repair <run> --confirm` | 第 7~8 步；真实验证通过后为 `verified_local`，不提交，等待用户检查补丁 |
| `commit <run> --confirm` | 第 9 步；核验提交、记录与评论后为 `completed_local`，不代表发布或走单 |
| `transition <run> --confirm` | 仅第 10 步；核验独立授权、交付条件和实际回执，不重做分析、提交或评论 |

各入口不自动进入下一步。证据、命令适配器、构建身份、引用核验、验证或回执不满足当前阶段要求时，保留已有产物并报告具体阻塞及恢复条件，不冒充成功，不通过新 run 绕过 pending/unknown。

## 可信执行边界

- 命令适配器使用 `jira-agent.skill.v1`。Python 历史位置参数 CLI 不是该协议，不能直接冒充 adapter。
- 下载脚本 `skills/jira-log-downloader/scripts/jira_log_downloader.py` 无位置参数时执行真实 JSON 入口；传入工单位置参数时保留独立 CLI，宿主不得自动回退，二者下载、凭据与解包边界不可混用。
- `skills/jira-bugfix/scripts/bugfix_actions.py` 保留独立 add-comment CLI；自动评论遵循 [jira-comment](skills/jira-comment/SKILL.md)，并走安全 HTTPS `skills/jira-bugfix/scripts/comment_adapter.py`，凭据只在程序内部使用，不放 argv、日志、报告。
- `skills/jira-ready-to-release/scripts/jira_actions.py` 与 `scripts/presets.json` 为既有独立资源；新 transition adapter 复用预设/本地回写，不调用 submit-resolve。普通单 `Opened,Resolve,Verified_SW`，Defect_new 到 READY TO RELEASE。
- git-commit 仅本次源码/测试/必要配置，保留 hooks/签名及用户原仓库状态，排除文档、修复记录、秘密、日志、产物。不自动 push，不把本地 commit 称为已远端交付。
- bugfix-record 使用八列格式 `走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion`；默认用户路径仅读 `remote.sign.username`，不读密码。冲突旧行保持原样，不把重复 defect 当本次成功。
- 每次写之前持久化 commandId/pending，超时/丢响应置 unknown，禁止自动重发；恢复只继续未调用步骤，不能通过新 run 绕过去重/对账。Jira commandId 只是本地审计关联，不是服务端原生幂等键。
- Test Report 只说明真实执行的验证，未做设备/发布验收不得写 OK 代替；根因/方案不能泄露敏感日志。
- 不扫描其他工作区、Vault 或凭据库，不自动复制 local.properties 到 worktree。
- 保留 Workflow TaskEffects/Gate：需要主应用业务时走真实宿主授权接口；独立 CLI --confirm 不替代审批，不直接写主应用数据库。
- CLI 工具白名单、隔离 worktree 和哈希检查不是 OS sandbox；可信脚本、Git hooks、验证命令需要用户信任。
