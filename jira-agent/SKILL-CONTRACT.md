# Skill 命令协议 v1

每次调用一个进程，cwd 默认当前运行目录。stdin 是单 JSON：

```json
{
  "protocol": "jira-agent.skill.v1",
  "role": "mapping",
  "ticketKey": "LAUNCHER-123",
  "ticket": {"key":"LAUNCHER-123","title":"...","description":"..."},
  "artifacts": [],
  "outputDir": "/absolute/current-run/derived/mapping/unique-id",
  "responseSchema": {},
  "build": {
    "id":"app-123","packageName":"com.example.app","versionName":"1.2.3",
    "versionCode":"123","buildId":"exact-build-id",
    "logPaths":["/absolute/current-run/raw/10--main.log"],
    "mappingRequired":true,"decodeRequired":true,"evidence":[]
  }
}
```

完整实际 `responseSchema` 由程序附带，不是示例中的空对象。额外输入按阶段提供。命令适配器自己读取用户现有 Skill 的真实 API/工具契约并转换；程序不会仅凭 `SKILL.md` 猜测 Python 参数或窃取 Workflow 宿主工具。没有隐式脚本扫描与执行。

## 输出

### download

日志与视频下载只有 [skills/jira-download/SKILL.md](skills/jira-download/SKILL.md) 一个 Skill 入口。保留 `jira-download` 名称，因为默认 Node 适配器本来就支持日志和视频，名称准确且不改变示例或本机配置的默认路径。`skills.download` 仍调用 [skills/jira-download/download.mjs](skills/jira-download/download.mjs)，`download` 角色名、`jira-agent.skill.v1` 及输入输出 JSON 契约均不变。

```json
{
  "ticket":{"key":"LAUNCHER-123","title":"标题","description":"实际描述"},
  "files":[
    {"path":"/absolute/current-run/raw/10--main.log","kind":"log","attachmentId":"10"},
    {"path":"/absolute/current-run/raw/11--capture.mp4","kind":"video","attachmentId":"11"}
  ],
  "unavailable":[]
}
```

宿主重算 SHA-256/大小，拒绝目录逃逸、符号链接及空文件。只接受本次 `outputDir` 下的实际原始文件；无 URL 回执代替下载。不要覆盖或删原始附件。若外链、归档缺少安全处理、部分下载失败，明确说明，不自动声称完成。

默认 Node 适配器只下载 HTTPS 同源附件，拒绝重定向，执行单文件/总量的流式大小预算，不覆盖文件、不跟随符号链接、不解压原始归档。外链必须在 `unavailable` 中报告，并按宿主原逻辑阻塞；非日志/视频格式的明确排除项不会单独阻塞。不自动回退 Python，不因合并资源放宽原始证据或门禁边界。

可选 [skills/jira-download/scripts/jira_log_downloader.py](skills/jira-download/scripts/jira_log_downloader.py) 是独立 Python CLI，说明见 [skills/jira-download/references/python-downloader.md](skills/jira-download/references/python-downloader.md)，用于已授权的描述/最新评论外链、`pan.tcl` 网盘及自动解压。它读取目标项目 `local.properties` 或显式凭据，控制台输出不是单 JSON；默认关闭 SSL 证书校验并自动解压，不具备 Node 相同的流式预算和原始证据保护。仅在可信代码和明确授权下独立运行，派生产物不能覆盖 Agent `raw/`，不自动接入宿主 `download` 阶段，也不能将它直接声明为单 JSON 适配器。Node 和 Python 脚本内容不变，仅归并资源。

### inspect / 专家 / video / reconstruct / repair / bugfix

以 `src/schemas.mjs` 和 `prompts/<role>.md` 为准：

- inspect 将每个日志唯一分配给实际 APK build，引用身份原文；选 crash/anr/general，可同时包含多种故障。
- 专家 `hypotheses[].evidence` 使用 `{path,startLine,endLine,quote}`，行号从 1 开始，quote 等于完整行范围的原文。日志有两条相似记录也不能混用文件或行号。
- 视频 `videoEvidence` 使用 `{videoPath,framePath,seconds,observation}`。优先用输入 artifacts 中已提取的 frame；引用的秒数必须与采样记录一致。没有帧不能成功返回视频验收。
- 时间线 `evidenceRefs` 使用 `绝对日志路径:起行-止行` 或 `绝对视频路径@秒数`，必须已经存在于已核验分析结果。
- repair 仅返回 unified diff、原因、注释与测试说明，**不直接修改任何源码**。宿主在隔离 worktree 应用并执行实际验证。
- bugfix 阶段仍使用 `prompts/bugfix.md`，只整理资料，不执行记录保存、commit/push、修改代码、评论或走单；输出保持 `{summary,commitMessage,verificationSummary,remainingRisks}`，应陈述设备/签名/线上未验证事项。导入 Skill 不扩大此阶段权限。

### 提交与 Jira 指令 Skill 的职责边界

[skills/jira-bugfix/SKILL.md](skills/jira-bugfix/SKILL.md) 负责分析修复和明确要求的单独评论，保存或查询记录转交 `bugfix-record`，明确授权的提交步骤转交 [skills/git-commit/SKILL.md](skills/git-commit/SKILL.md)。`git-commit` 仅根据本地 Git 差异生成提交说明，只在用户明确要求提交时提交本次任务范围内的源码、测试及必要构建/依赖配置；默认不提交文档、修复记录、日志、产物或秘密，保留无关改动及用户暂存。不依赖 Jira 工单号或凭据，不查询或写入 Jira，不隐式调用外部工单服务、不自动加 `Closes`、不评论或走单、不推送；仅生成说明不执行 commit。

代码提交 `git-commit`、保存记录 `bugfix-record`、独立评论 `jira-bugfix`、走单 `jira-ready-to-release` 分别判断授权；修复完成不自动保存、commit、评论或走单。这些交互式授权不适用于上述自动宿主的 bugfix 资料阶段；`git-commit` 和 `bugfix-record` 都不是新增自动执行阶段，不改配置、源码或 schema。所有走单仍由 [skills/jira-ready-to-release/SKILL.md](skills/jira-ready-to-release/SKILL.md) 负责，包含 `Defect_new` 到 `READY TO RELEASE` 和普通 `Defect` 的 `Opened,Resolve,Verified_SW` 链，以及走单关联的字段补写、提测单回写与评论。同时要求提交代码与走单时，先执行明确授权的 `git-commit`，再独立核验走单条件，不能合并调用；提交成功不替代走单授权和回执。

`jira-bugfix` 的 [skills/jira-bugfix/scripts/bugfix_actions.py](skills/jira-bugfix/scripts/bugfix_actions.py) 仅有 `add-comment`，不保留记录查询、保存、路径函数或常量，不依赖 `bugfix-record` 脚本。`jira-ready-to-release` 自带 [skills/jira-ready-to-release/scripts/jira_actions.py](skills/jira-ready-to-release/scripts/jira_actions.py) 与 [skills/jira-ready-to-release/scripts/presets.json](skills/jira-ready-to-release/scripts/presets.json)，原实现完整不变，在明确授权的走单流程中继续自包含读取记录、成功后回写记录，不导入 `bugfix-record`。

各包无跨包脚本依赖；release 可独立复制运行，无需 bugfix 或记录技能包文件，但仍需目标项目记录、凭据和明确授权。与 `bugfix-record` 数据兼容，而非源码共享。`git-commit` 不使用这些 Jira 依赖。Python 位置参数 CLI 不遵循本 Agent 的 stdin/stdout 单 JSON 协议，不能直接声明为适配器；此次职责拆分不新增 JSON 适配器、不自动接通 `skills.transition`、不授予 Jira 写权限。

### 本地修复记录（bugfix-record，非宿主阶段）

[skills/bugfix-record/SKILL.md](skills/bugfix-record/SKILL.md) 是独立本地记录入口，脚本为 [skills/bugfix-record/scripts/bugfix_records.py](skills/bugfix-record/scripts/bugfix_records.py)。CLI 使用 `append --from-file <record.json>` 保存、`get <defectID>` 查询，兼容查询别名 `bugfix-get`；这不是新的 `jira-agent.skill.v1` 角色或单 JSON 适配器。仅要求保存或查询记录时直接路由此技能，不必重新分析。

输入 JSON 字段为 `defect_id`、`test_issue`、`commit`、`description`、`root_cause`、`solution`、`test_suggestion`，全部来自本地数据。路径优先级沿用原约定：`--bugfix-file` 显式路径优先；否则在 `--cwd`（默认当前目录）下，按 `--bugfix-user` 或 `local.properties` 中的 `remote.sign.username` 生成 `doc/bugfix/bugfix_<用户名去点和空白>.md`；无用户名时沿用历史 `doc/bugfix.md`。八列格式与 release 兼容，具体说明见该技能及[技能目录摘要](skills/README.md#本地修复记录bugfix-record)。

该技能不访问 Jira 或认证凭据、不读取密码、不执行 Git、评论或走单；从 `local.properties` 仅读取记录归属用户名。release 不导入该脚本，数据兼容不代表源码共享；保存记录也不授权任何后续外部写操作。

### mapping

```json
{
  "identity":{"packageName":"com.example.app","versionName":"1.2.3","versionCode":"123","buildId":"exact-build-id"},
  "mappingPath":"/absolute/current-run/derived/mapping/id/mapping.txt",
  "provenance":"mapping 服务版本/构建记录或真实回执"
}
```

只获取与该 build 精确匹配的 mapping，四个身份字段与日志提取值必须相等。适配器负责认证和可信版本绑定；宿主可以检查字符串和产物，不能独立证明私有 mapping 服务的真实性。不得把别的 APK 或“最新版本”当匹配。

### decode

```json
{
  "logs":[{
    "path":"/absolute/current-run/derived/decode/id/restored.log",
    "originalPath":"/absolute/current-run/raw/10--main.log",
    "method":"retrace",
    "lineMap":[{"decodedStart":1,"decodedEnd":20,"originalStart":1,"originalEnd":20}]
  }]
}
```

同一个 build 的所有原日志都需要对应输出，保留原文件与哈希，不覆盖。method 为 retrace/decrypt/unpack/plain。R8/ProGuard mapping 反混淆不等于解密，真正加密需要实际算法/密钥和明确授权；密钥不得输出。行映射必须真实，宿主只检查结构与最终原文引用，不独立证明解密/映射算法正确。

[skills/proguard/SKILL.md](skills/proguard/SKILL.md) 是 `proguard` 指令入口，配套脚本为 [skills/proguard/deobfuscate.py](skills/proguard/deobfuscate.py)，当前仍面向 Launcher 版本与提测单的映射查询和还原。它采用位置参数和控制台输出，不遵循上述单 JSON 协议，不能直接替代 `mapping` / `decode` 适配器。目录展平与名称调整不改变角色名、构建身份核验、原始证据保留或行映射契约，也不自动新增执行配置。

### transition

`jira-ready-to-release` 是走单指令 Skill 的名称，不替代 `transition` 角色名；`jira-agent.skill.v1` 及现有输入输出 JSON 契约不变。接入仍需真实 `command` 类型适配器，不能仅配置新 Skill 的 `path`。调用独立命令必须显式传入 `--confirm`，且当前运行本地验证通过、证据与源码仍与验证记录一致。

额外输入包含持久化的 `commandId`、`verification`、`bugfix`、`patchSha256`、`source`。适配器必须使用实际 Jira API/既有走单 Skill，遵守项目的审批与提交/推送/设备验收要求，并将 commandId 用于幂等关联。

```json
{"status":"completed","receiptId":"real-service-operation-id","summary":"实际操作及远端结果"}
```

允许 status 为 completed/unknown/rejected。调用前宿主先持久化 `commandId` 和 `pending`；completed 需要非空真实回执，不能从模型自然语言声明成功。pending/unknown 无自动重发恢复命令，必须对账；本地记录不能当 Jira 已完成的独立证明。不得通过此新入口或包内脚本绕过 Workflow 现有 TaskEffects/Gate；需要复用其业务时应使用原宿主授权接口，而不是直接写它的数据库/伪造审批，`--confirm` 不能替代该授权。

## 通用约束

- 命令必须是可信本地程序；它继承显式进程环境，可能含 Jira/模型认证变量，不对恶意脚本提供沙箱。
- stdout 单 JSON；debug/进度只写 stderr，不能夹杂 Markdown/code fence。错误用非零 exit，宿主不会把原始 stderr 拼进异常，避免泄密。
- 不自动重试模型、下载、修复或走单。进程有 timeout、输出上限和取消；原始附件由下载适配器流式写，不走 JSON。
- 逐阶段留存输出和摘要供审阅。不要把凭据、授权头或原始签名 URL 放进结果、provenance、报告及日志。
