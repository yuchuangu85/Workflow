# 独立 Jira 修复 Agent

输入 Jira 单号，获取工单描述及日志/视频，核验 APK 构建身份，按需调用 mapping、解码和问题专家 Skill，整理详细证据与复现模型，在隔离源码副本中生成修复及原因注释，实际运行验证命令，再生成 bugfix 资料。走单是后续单独命令。

**这是独立 CLI，不依赖 Electron、Workflow 宿主、桌面 Vault 或当前项目的构建产物。** 无第三方运行时 npm 依赖，Node.js 22.5+。默认使用本机已登录的 Claude CLI；也可把各阶段替换为你现有的 Skill 命令（包括其他模型的适配器）。不会自动安装工具、复制凭据、提交、推送或走单。

## 1. 初始化与启动

从当前项目根目录：

```bash
node jira-agent/bin/jira-agent.mjs init
node jira-agent/bin/jira-agent.mjs doctor
```

编辑被 git 忽略的 `jira-agent/config.json`：

- `sourceRoot`：**待修复 Android 项目的 Git 根目录**，不是默认修复 Workflow 自己。
- `verification`：在隔离 worktree 中运行的真实验证命令，例如 Android 项目：

```json
{
  "sourceRoot": "/absolute/path/to/AndroidProject",
  "verification": [
    {"command": "./gradlew", "args": [":app:testDebugUnitTest", ":app:lintDebug"], "timeoutMs": 900000}
  ]
}
```

上面是配置片段，合并到初始化生成的完整配置中。命令/任务名需按实际项目填写；没有验证命令时修复模式不会启动，也不会显示“验证通过”。worktree 不包含原仓库未提交或被忽略的本地配置，Android SDK、依赖、`local.properties` 等必须由你显式提供的环境/验证适配器准备，程序不自动复制秘密文件。

内置独立下载 Skill 使用显式环境：

```bash
export JIRA_BASE_URL='https://your-jira.example.com'
# 从你的凭据管理器注入 JIRA_TOKEN，不把 token 写进配置、命令行参数或 Git。
# 如 Jira 使用邮箱 + API token 的 Basic 认证，再显式设置 JIRA_USERNAME。

node jira-agent/bin/jira-agent.mjs run LAUNCHER-123
# 仅分析，不修改源码、不运行修复验证：
node jira-agent/bin/jira-agent.mjs run LAUNCHER-123 --analyze-only
```

日志与视频下载统一使用 [skills/jira-download/SKILL.md](skills/jira-download/SKILL.md)，只有一个 Skill 入口。保留 `jira-download` 名称，因为默认 Node 适配器本来就支持日志和视频，名称准确且不改变 `config.example.json` 及本机 `config.json` 的默认路径。`skills.download` 仍由 `skills/jira-download/download.mjs` 执行，沿用 `download` 角色名和 `jira-agent.skill.v1` 单 JSON 协议，不自动改绑。

默认 Node 下载器下载 HTTPS 同源 Jira REST 附件中的 `.log/.txt/.gz/.zip/.7z/.tar/.tgz` 和 `.mp4/.mov/.mkv/.webm/.avi/.m4v`，拒绝重定向，执行单文件/总量的流式大小预算，不覆盖文件、不跟随符号链接。保留原档，不解压原始归档。网盘、描述或评论中的外链在 `unavailable` 中报告，按宿主原逻辑阻塞并保留已下载文件，不自动回退 Python，也不把部分成功冒充全部成功。非日志/视频格式作为明确排除项列在 `unavailable`，不会单独阻塞。

同一技能包的可选 Python CLI 为 [skills/jira-download/scripts/jira_log_downloader.py](skills/jira-download/scripts/jira_log_downloader.py)，说明见 [references/python-downloader.md](skills/jira-download/references/python-downloader.md)。它用于已授权的描述/最新评论外链、`pan.tcl` 网盘及自动解压，读取目标项目 `local.properties` 或显式凭据；控制台输出不是单 JSON。其默认关闭 SSL 证书校验并自动解压，不具备 Node 相同的流式预算和原始证据保护，仅可在可信代码和明确授权下独立运行。派生产物不能覆盖 Agent `raw/`，不自动接到宿主 `download` 阶段。

Node 和 Python 脚本内容不变，仅归并资源；原 `log_filter.py`、`log_filter.bat` 一同迁入 `skills/jira-download/scripts/`。本次只合并独立 `jira-agent` 的技能入口，不重命名主应用内置 Application Skill `jira-log-downloader` 的 ID、绑定或门禁。

## 2. 输出目录

```text
jira-agent/
  download/
    LAUNCHER-123/
      <时间戳>-<唯一ID>/
        raw/                 原始日志、归档、视频；附件 ID + 安全文件名
        frames/              可选的真实视频采样帧
        derived/             mapping、解码日志、Skill 派生产物
        stages/              Skill 结果及输入/指令/输出摘要
        state.json           阶段、哈希清单、失败原因、验证与走单状态
        report.md            详细日志、原因、场景、复现模型、修复与验收边界
        fix.patch            含修复、回归与必要原因注释的统一 diff
  .worktrees/                保留的隔离源码工作副本
```

目录名以 Jira 单号分组，每次运行独立子目录以避免覆盖同一工单的历史证据。下载、派生内容及本机配置均已忽略。证据可能包含隐私；目录/文件以 0700/0600 创建，报告不上传、不自动清理。需要自行制定保留与脱敏策略。

```bash
node jira-agent/bin/jira-agent.mjs status /absolute/path/to/run-directory
```

失败时保留状态与证据。重新 `run` 是一次新调查，不自动复用成功/失败的外部写；没有隐藏的无人值守重试循环。

## 3. 绑定你已有的 Skill

**仓库包含 `skills/llm-anr/` 子模块、纯代码 Git 提交、本地修复记录及 Jira 下载、修复、工单正文和独立走单等技能源码；源码存在不等于所有执行阶段已接通，mapping、解密与走单仍需真实适配器。** 完整目录、ANR 子模块入口及集成边界见[技能目录说明](skills/README.md)。当前 `skills.anr` 仍使用原阶段提示，不能将上游 CLI 直接当作本 Agent 的单 JSON 适配器。Crash/ANR/general/video、inspect、reconstruct、repair、bugfix 的内置文件是明确的阶段提示，不等于你私有的同名 Skill。

本地提交与 Jira 指令 Skill 按职责分离：

- [skills/proguard/SKILL.md](skills/proguard/SKILL.md)：技能标识为 `proguard`，与 [deobfuscate.py](skills/proguard/deobfuscate.py) 直接放在 `skills/proguard/`。当前仍使用 Launcher 版本或提测单获取 ProGuard/R8 映射并还原堆栈；目录展平不扩大实际能力。接入 `mapping` / `decode` 仍需符合单 JSON 契约的真实适配器，不能直接把该 Python CLI 作为阶段命令；构建身份、派生目录和凭据使用均须核验。
- [skills/git-commit/SKILL.md](skills/git-commit/SKILL.md)：仅根据本地 Git 差异生成提交说明，只在用户明确要求提交时提交本次任务范围内的源码、测试及必要构建/依赖配置。默认不提交文档、修复记录、日志、产物或秘密，保留无关改动和用户暂存；不依赖 Jira 工单号或凭据，不查询或写入 Jira，不隐式调用外部工单服务、不自动加 `Closes`、不评论或走单、不推送。仅生成说明不执行 commit。
- [skills/jira-bugfix/SKILL.md](skills/jira-bugfix/SKILL.md)：分析修复，以及明确要求的单独评论；明确授权的提交步骤转交 `git-commit`，保存或查询记录转交 `bugfix-record`，不执行状态流转。
- [skills/bugfix-record/SKILL.md](skills/bugfix-record/SKILL.md)：独立保存和查询本地修复记录，脚本为 [bugfix_records.py](skills/bugfix-record/scripts/bugfix_records.py)，CLI 为 `append --from-file <record.json>`、`get <defectID>`（兼容别名 `bugfix-get`）。沿用 `--cwd` / `--bugfix-file` / `--bugfix-user` 的路径优先级和目标项目八列记录格式，与 release 数据兼容。只处理本地数据，不访问 Jira 或认证凭据、不执行 Git、评论或走单；用户名可显式指定，或仅从 `local.properties` 读取 `remote.sign.username`，不读密码。仅要求保存或查询记录时，不必重新分析。
- [skills/jira-ready-to-release/SKILL.md](skills/jira-ready-to-release/SKILL.md)：所有走单，包括 `Defect_new` 到 `READY TO RELEASE` 和普通 `Defect` 的 `Opened,Resolve,Verified_SW` 链，及其关联字段补写、提测单回写和评论。

用户同时要求提交代码与走单时，先执行明确授权的 `git-commit`，再独立核验走单条件并交给 `jira-ready-to-release`；不能合并调用。提交成功不意味着 Jira 写入已获授权或走单条件已满足。

代码提交 `git-commit`、保存记录 `bugfix-record`、独立评论 `jira-bugfix`、走单 `jira-ready-to-release` 分别判断授权；修复完成不自动保存、commit、评论或走单。

`jira-bugfix` 的 [bugfix_actions.py](skills/jira-bugfix/scripts/bugfix_actions.py) 仅有 `add-comment`，不保留 `bugfix-get`、记录保存、路径函数或常量，也不依赖新记录技能脚本。`jira-ready-to-release` 自带 [jira_actions.py](skills/jira-ready-to-release/scripts/jira_actions.py) 和 [presets.json](skills/jira-ready-to-release/scripts/presets.json)，原实现完整不变，在明确授权的走单流程中继续自包含读取记录、成功后回写记录，不导入 `bugfix-record`。

各包无跨包脚本依赖；release 可独立复制运行，无需 bugfix 或记录技能包文件，但仍需目标项目记录、凭据与明确授权。与 `bugfix-record` 数据兼容，而非源码共享。`git-commit` 不使用这些 Jira 依赖。Python 位置参数 CLI **不是**下述 stdin/stdout 单 JSON 适配器；此次职责拆分不新增 JSON 适配器、不自动接通 `skills.transition`、不授予 Jira 写权限。自动宿主的 `skills.bugfix` 仍使用 [prompts/bugfix.md](prompts/bugfix.md)，只准备四字段 JSON 资料，不执行记录保存；`git-commit` 和 `bugfix-record` 都不是新增自动执行阶段，不因导入指令获得记录保存、commit/push 或 Jira 写权限，不改配置、源码或 schema。

每个 `skills.<阶段>` 可采用两种配置：

### A. 指令 Skill + Claude

```json
{
  "crash": {"path": "/absolute/path/to/crash/SKILL.md"},
  "anr": {"path": "/absolute/path/to/anr/SKILL.md"},
  "bugfix": {"path": "/absolute/path/to/bugfix/SKILL.md"}
}
```

显式读取正文并传给 Claude，不依赖 `.claude/skills` 自动发现。默认仅 `Read/Glob/Grep`，不能因指令说“运行脚本”就自动得到执行权限；需要真实脚本时推荐下面的命令适配器。模板不修改用户的 Claude/Codex 配置。Claude 使用原生 JSON schema、空额外 MCP、`dontAsk`/无权限提示，不使用 `--bare` 或权限绕过；需要支持相应 flags 的较新版本。

如确实信任该 Skill 并需要 Bash，可显式设置 `tools:["Read","Glob","Grep","Bash"]` 和 `allowTrustedBash:true`；**这会允许实际本机代码执行，不是沙箱**，不建议用来代替专用适配器。修复 Skill 仍只能返回补丁，不能直接编辑、commit/push 或走单。

### B. 可信命令适配器（下载、mapping、解密、走单必须使用）

```json
{
  "mapping": {"command": "python3", "args": ["/absolute/path/to/your_mapping_adapter.py"]},
  "decode": {"command": "python3", "args": ["/absolute/path/to/your_decode_adapter.py"]},
  "transition": {"command": "python3", "args": ["/absolute/path/to/your_transition_adapter.py"]}
}
```

命令无 shell 拼接。输入 stdin 为一个 JSON，输出 stdout 必须恰好一个 JSON 对象；诊断写 stderr。不要将秘密写入任何输出。下载/mapping/decode/transition 会产生真实文件或远端写，程序拒绝仅配置提示文件来声明执行成功。`{agentRoot}` 仅在 args 中替换为配置文件所在目录（默认就是 `jira-agent/`）。具体协议见 [Skill 接口](SKILL-CONTRACT.md)，各阶段完整 schema 在 `src/schemas.mjs`。

下载→识别版本→mapping→decode→crash/anr/general 与视频→重建→repair→宿主验证→bugfix 是主流程。mapping/decode 在真实日志需要时必选，不能因为未配置就把它们跳过。混合版本分别请求 mapping；APK package/versionName/versionCode/buildId 与实际引用必须匹配；未知版本会阻塞，不猜最新 mapping。解包/加密日志若完全无法读出版本，需显式预处理 Skill/人工提供可核验的版本元数据，不能从文件名猜 APK。

## 4. 视频、复现与源码验证

示例配置启用 `videoPreprocessing`，要求本机已安装 **ffmpeg**。宿主实际提取图片供视频 Skill 读取，默认每 5 秒采样、最多 24 帧，最大宽度 1280；不会安装 ffmpeg，也不会声称普通 `Read` 能直接理解 MP4。可调整采样密度或绑定专用视频 Skill；采样时间为近似值，可能遗漏快速事件，无音频转录或自动设备复现。

日志引用必须逐字匹配指定行，视频必须有实际图片文件与源视频引用。模型输出 schema 通过不等于原因真实；报告将事实、假设与限制分别保留。录屏或日志中观测到故障 **不等于已在设备复现**；当前编排将复现模型保持为 `hypothesis`，设备/GUI/E2E 需单独证据。

修复从源仓库当前 HEAD 建立 detached worktree，不覆盖原分支和未提交改动。需要确认这个 revision 与出问题 APK 的对应关系；程序不能从 APK 版本自动证明源码一致。宿主先 `git apply --check`，校验路径与注释，再应用补丁，运行配置的命令。所有命令成功才为 `verified_local`。bugfix 仅整理提交说明、验证与风险，不自动 commit/push。worktree 中的代码、测试、新文件或 HEAD 变化后，旧验证不能用于走单。

## 5. 后期走单

```bash
node jira-agent/bin/jira-agent.mjs transition /absolute/path/to/run-directory --confirm
```

走单职责归 `jira-ready-to-release`，但只有其 `SKILL.md` 不能接通写操作。必须显式配置 `skills.transition` 为真实 `command` 类型适配器，调用时传入 `--confirm`，且当前运行已本地验证通过、证据与源码未变。角色名仍为 `transition`，沿用 `jira-agent.skill.v1` JSON 契约，不能将其改成新 Skill 名称，也不能直接把包内 Python CLI 声明为适配器。

该命令是**独立外部写操作**：先保存一次性 `commandId` 和 `pending` 状态，再调用适配器；成功必须有真实远端回执。网络断开/响应丢失保留 `unknown`，已有 `pending/unknown` 时再次执行会拒绝，不自动重发；需人工查询 Jira 及审计。内置程序不假定“本地验证”已经满足组织要求的设备验收、commit/push 或 Jira 工作流前置条件，走单适配器也必须核对这些条件。不得通过新 Skill 或包内脚本绕过 Workflow TaskEffects/Gate；复用其业务时必须走原宿主授权接口，`--confirm` 不替代该审批。

## 6. 本地验证与已知边界

```bash
cd jira-agent
node --test test/*.test.mjs
../node_modules/.bin/eslint bin src skills test
```

测试使用临时 Git 仓库、真实 Node 子进程与 fixture Skills；下载测试使用 mock fetch，无真实 Jira/模型/私有 mapping 请求。包含隔离修复、实际失败验证、多版本 mapping、逐行证据、CLI 全链路及未知走单禁止重发。源码为 JavaScript ESM，使用 `node --check`、ESLint 和运行时 schema 校验，不声称 TypeScript 类型检查。

Claude flags 根据官方 [headless](https://code.claude.com/docs/en/headless)、[CLI reference](https://code.claude.com/docs/en/cli-reference) 核对。`--tools` 限制 built-ins，`--allowedTools` 只是批准列表，空 MCP 不会禁用用户 hooks/plugins；显式 cwd、工具白名单、worktree、哈希和本机权限均不是 OS 沙箱。Skill、Git 仓库 hooks/config、验证命令和外部工具属于可信本地代码，可能具有当前用户权限；高风险代码应在额外容器/OS 沙箱中执行。macOS/Linux 进程组取消已覆盖；Windows 子孙进程的强终止尚未验收。

此目录可整体复制到另一个位置使用；独立运行只需要本目录及配置依赖，不代表你的私有技能、真实 Jira、APK、设备或完整发布验收已完成。
