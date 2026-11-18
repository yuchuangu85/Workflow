# 独立 Jira 修复 Agent

输入 Jira 单号，处理日志/视频、分类、反混淆、源码分析、带注释修复及验证，再本地提交、记录和 Jira 评论。修改源码和提交代码前都要人工确认；走单是单独执行的命令。无 Electron、桌面 Vault 或 Workflow 宿主依赖。

## 启动

需要 Node 22.5+、Python 3.12+、Git、本机已登录且支持结构化输出的 Claude CLI；视频采样需要 ffmpeg。当前机器仅 Node 20，测试可运行但不代表满足声明的生产版本。

```bash
node jira-agent/bin/jira-agent.mjs init
node jira-agent/bin/jira-agent.mjs doctor
# 1. 下载并分析原因，不改源码；输出 runDir 与 report.md
node jira-agent/bin/jira-agent.mjs run LAUNCHER-123
# 2. 人工确认原因后修改：隔离 worktree 应用修复并验证，不提交
node jira-agent/bin/jira-agent.mjs repair <runDir> --confirm
# 3. 人工检查 fix.patch / worktree 后提交：本地 commit、bugfix 记录、Jira 评论，不 push
node jira-agent/bin/jira-agent.mjs commit <runDir> --confirm [--test-issue LAUNCHER-456]
# 4. 走单单独执行
node jira-agent/bin/jira-agent.mjs transition <runDir> --confirm --test-issue LAUNCHER-456
```

每一步结束都停止并在输出的 `next` 字段和 report.md「待人工确认」中给出下一条命令，不会自动进入下一步。不放弃某一步时直接不执行下一条命令即可。

本目录放在目标项目根目录下两级（`<项目>/<子目录>/jira-agent/`），`sourceRoot` 为 `null` 时默认取 Agent 目录的 `../../` 作为项目根目录，该目录必须是 Git 仓库根目录。`config.json` 的 `sourceRoot` 或 `--source` 可覆盖默认值；`doctor` 输出实际解析的 `sourceRoot`。

首次编辑 `config.json`：按需覆盖 `sourceRoot`，配置真实 `verification` 命令。从不 push。

```json
{
  "sourceRoot": null,
  "verification": [
    {"command":"./gradlew","args":[":app:testDebugUnitTest",":app:lintDebug"],"timeoutMs":900000}
  ]
}
```

任务名按项目核对。隔离 worktree 不含用户未提交/忽略配置，不自动复制 `local.properties` 或秘密；SDK、依赖和验证环境由明确配置的命令准备。Jira 账号密码直接读取项目根目录 `local.properties`：`remote.sign.username=` 后为账号，`remote.sign.password=` 后为密码（还原 `\#`、`\:` 等 properties 转义），以 HTTP Basic 认证。宿主只把它们以环境变量传给 download、comment、transition 三个可信适配器，不传给模型调用和验证命令，不写入配置、argv、日志、state.json 或 Git。local.properties 缺少两项时才使用已有的 `JIRA_USERNAME`/`JIRA_TOKEN` 环境变量。服务器默认 `commentServer`（https://jira.tcl.com），可用 `JIRA_BASE_URL` 覆盖。企业 CA 由运行环境配置，不关闭 TLS 校验。

## 输出与流程

`downloadRoot:null` 默认下载到 `D:\download`（Windows；Linux 解析 XDG user-dirs 配置，无法解析时回退用户 Downloads，可用 `downloadRoot` 或 `JIRA_AGENT_DOWNLOAD_ROOT` 明确覆盖）。每单独立目录：

```text
D:\download/<KEY>/<run-id>/
  raw/          原始附件，不覆盖
  derived/      安全解包、mapping、还原日志
  frames/       实际采样帧
  stages/       阶段 JSON 与摘要
  state.json    证据哈希、阶段、授权、回执、失败
  report.md     诊断、复现模型、修复、验证与动作
  fix.patch     最小含注释补丁
```

1. [jira-log-downloader](skills/jira-log-downloader/SKILL.md) 的 `skills/jira-log-downloader/scripts/jira_log_downloader.py` 无位置参数 JSON 入口获取描述和同源日志/视频，拒绝重定向，流式限制大小；失败和外链进入 `unavailable`，不把部分下载称为成功。传入位置参数的独立 CLI 仍保留，但宿主不回退到该模式，也不使用无效的 `legacyCli` 开关。
2. ZIP/TAR/GZIP 解包到派生目录，保留原件，拒绝穿越、链接、超限及嵌套归档；7z 需自配可信处理器。
3. 检查 build identity 和 crash/anr/general 分类，混合构建分别处理。需要反混淆时先调用 [proguard](skills/proguard/SKILL.md)，精确匹配 packageName/versionName/versionCode/buildId，保留逐行映射。
4. Crash 由 [jira-crash](skills/jira-crash/SKILL.md) 分析；ANR 由已填充的 [llm-anr](skills/llm-anr/README.md) 组件完成证据提取、分类、专项分析和过程重建，但宿主运行仍需配置真实 `skills.anr.command` 适配器；视频必须有实际帧证据。只读源码上下文用于定位机制，版本对应不明时报告风险。
   以上为 `run`，状态 `analyzed`，停止等待人工确认原因。
5. `repair --confirm` 后：修复加载 [jira-bugfix](skills/jira-bugfix/SKILL.md) 规范，模型只返回 diff；宿主在命名 `jira-agent/<KEY>-<id>` 分支 worktree 应用并执行验证。原仓库分支、暂存和用户改动不变。必要英文原因注释遵守目标项目规则。
6. 验证通过后资料阶段 `bugfix` 只整理 JSON，状态 `verified_local`，停止等待人工确认修改。`commit --confirm` 后才按 [git-commit](skills/git-commit/SKILL.md) -> [bugfix-record](skills/bugfix-record/SKILL.md) -> [jira-comment](skills/jira-comment/SKILL.md) 顺序执行。提交只包含源码/测试/必要配置，不包含文档、修复记录、日志、秘密；保留 hooks/签名，不 push。
7. 提交 parent、实际 diff、干净状态与验证哈希核对后才能写记录/评论。记录默认写目标项目用户八列文件，文件锁保护且不覆盖冲突旧行；评论包含真实本地 commit、真实验证范围、AI 署名，经 comment ID/正文读回核验，不把本地提交描述为远端交付。

旧独立评论 CLI 为 `skills/jira-bugfix/scripts/bugfix_actions.py`。

## ProGuard 配置

默认角色可绑定 `skills/proguard/mapping_adapter.py` / `decode_adapter.py`。mapping 来源是可信构建清单，不能把故障日志身份直接回填成“来源证明”：

```json
{
  "proguard":{"manifest":"E:/Builds/mappings.json","allowedHosts":["builds.example.com"]},
  "skills":{
    "mapping":{"command":"python","args":["{agentRoot}/skills/proguard/mapping_adapter.py"]},
    "decode":{"command":"python","args":["{agentRoot}/skills/proguard/decode_adapter.py"]}
  }
}
```

清单含 `builds` 数组，每项为四身份字段、`path` 或 HTTPS `url`、原始文件 `sha256`、真实 `provenance`。URL 必须白名单，凭据用独立 `MAPPING_TOKEN`，不转发 Jira 密码；不跟随重定向。ZIP 只提取唯一 mapping.txt。旧 `deobfuscate.py` 保留版本/提测单查询功能，但不能直接作为 JSON 适配器；其旧 TLS 与自动挑选最新行为不用于自动链路。Native 需要匹配 symbols，反混淆不等于解密。

## ANR 组件与接入状态

`skills/llm-anr/` 已填充固定版本的 ANR 证据分析组件，包含：

- `anr_evidence/`：证据加载、规范化、分类、候选根因和交付模型。
- `scripts/anr_to_ai.py`：从目录、bugreport 归档或测试样例生成独立的 `anr_ai_context/` 工作区。
- `scripts/reconstruct_anr.py`：根据每个 ANR 分组的分析槽位刷新 `anr_reconstruction.md` 和 `anr_reconstruction.json`。
- `skills/`：输入分发超时、无焦点窗口和 Launcher/Quickstep 手势等专项分析技能。
- `tests/` 与 `docs/`：回归测试、分析指南和证据边界说明。

推荐直接阅读 [llm-anr README](skills/llm-anr/README.md) 与 [llm-anr Agent 规范](skills/llm-anr/AGENTS.md)，并使用以下入口生成上下文：

```bash
python -B -X utf8 skills/llm-anr/scripts/anr_to_ai.py <bugreport_dir_or_archive_or_fixture> \
  [--package <package.name>] [--anr-type <type>] \
  --out-dir <run-dir>/derived/anr/<build-group>/anr_ai_context
```

组件已填充不等于宿主自动流程已接通。`config.example.json` 当前仍需由部署者配置固定的 `anrRoot` 和真实 `skills.anr.command` JSON 适配器；未配置时，Agent 会停止并报告缺少适配器，不会用 `prompts/anr.md` 冒充 llm-anr 结果。分析结论仍须区分 `observed`、`inferred` 和 `unknown`，不能把日志重建当作设备复现或修复验收。

## 状态与恢复

```bash
node jira-agent/bin/jira-agent.mjs status /absolute/run-dir
node jira-agent/bin/jira-agent.mjs commit /absolute/run-dir --confirm
```

写操作前保存 commandId/pending。超时或丢响应保存 unknown，禁止自动重发；commit 中断后重新执行同一命令，已成功步骤跳过，尚未调用的步骤继续。unknown/pending 必须只读对账，不能用重跑 run 绕过。修复失败的运行不能再 repair，需要重新 `run` 分析。模型文字和本地日志不替代实际回执。`completed_local` 表示本地修复、记录、独立评论完成，不等于发布。

## 明确走单

```bash
node jira-agent/bin/jira-agent.mjs transition /absolute/run-dir --confirm --test-issue LAUNCHER-456
```

[jira-ready-to-release](skills/jira-ready-to-release/SKILL.md) 的 command 适配器使用 `skills/jira-ready-to-release/scripts/presets.json` 和 `skills/jira-ready-to-release/scripts/jira_actions.py` 的本地提测单回写，不调用 `submit-resolve`。普通单按 `Opened,Resolve,Verified_SW`，Defect_new 到 READY TO RELEASE；读取实际 transitions/allowedValues，不盲选模块/级联字段。

必须配置 `release.deliveryVerified:true` 确认真实交付和组织发布条件；修复只本地 commit 不构成此事实。用 `release.fields` / `stepFields` 显式补齐 Impacts、模块等每单字段；Solution 超 255 字符需明确精简值。非 LAUNCHER 单需要提测单。走单核验已完成 commit/记录/评论，不重复添加同一评论；逐步持久化状态、标签、Sync to Main、处理人恢复/读回和本地提测单。部分完成或 unknown 禁止重放，真实 issue ID 和远端读回组成回执，不伪造 Jira operation ID。

不绕过 Workflow TaskEffects/Gate；独立 `--confirm` 不替代主应用审批。工具白名单、worktree 和本地权限不是 OS 沙箱，可信脚本/hooks/验证命令可执行本机代码。

## 验证

`skills/` 下的适配器和技能脚本全部为 Python（3.9+，仅标准库），宿主 CLI 为 Node。`node test/run.mjs` 运行全部测试，其中会调用 `test/*.test.py`；也可单独执行 `python -B test/download.test.py`、`python -B test/jira-adapters.test.py` 等。具体本次结果见 [VERIFICATION.md](VERIFICATION.md)。离线测试用临时 Git 仓库、真实子进程和 mock Jira，不声明企业 Jira、私有 mapping、真实模型或真机验收已经完成。

## Workflow 托管只读分析（与独立 CLI 分开）

宿主从 `@workflow/independent-jira-agent/managed` 调用 `analyzePreparedEvidence`。该入口与独立 `run` 共用证据、引用与重建校验，但只接受宿主为本次工单准备的 UTF-8 证据（ID、内容与 SHA-256）；不再次下载，不读取此目录的 `config.json`，不调用独立命令，更无修复、提交、评论或走单权限。安装包仅包含显式允许的分析模块与只读指令。

默认离线能力限于单份日志中可核验的 Java Fatal 头、相邻异常类型与源码栈帧。只有「FATAL EXCEPTION」字样、ANR、混淆日志、混合/不完整输入不能冒充完整诊断。宿主可注入绑定后的只读结构化模型，执行 inspect、crash/general 和 reconstruct；需要 mapping、decode、ANR、视频等尚未绑定的能力即停止。公开结果仅含受限类别、已验证的证据编号/行范围、摘要及能力边界，不含模型自由文本或原始日志。报告不是设备复现或业务根因确认。

托管证据只暂存于宿主私有目录；正常完成、错误或显式取消均清理。进程被强杀不保证运行清理代码。库与发行包的本地 fixture 不需要访问真实 Jira、模型账号或任何在线写接口。
