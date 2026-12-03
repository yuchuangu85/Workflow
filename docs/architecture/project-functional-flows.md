# 项目功能流程

> 源码核对：2026-10-29；已提交基线：`51400f7`。本文说明当前可识别的功能链路，不把“已有接口/测试”写成“所有平台和真实账号已验收”。当前工作区的任务自动化 GUI 改动尚未提交，不能据此声明该交互已随安装包发布。

## 1. 范围与三类运行

当前项目是 Electron 桌面应用及 `jira-agent` CLI/stdio MCP，不是 Android APK。内置 Skill 随桌面/CLI 分发资源提供，不依赖用户的 Codex 或 Claude Skill 目录。

- **工单任务**：`task.create`/`task.queue` 创建，由 `TaskRegistry` 调度、`TaskRunner` 执行 N1-N16，包含日志、分析、门禁、真实修复/commit/push、验证与 Jira 走单。
- **Application Skill Run**：`applicationSkill.invoke` 或 `applicationSkill.runTool` 创建，使用独立队列、`skill-run-*` 身份、JSON 持久回执与产物。它不是一个自动进入 N1-N16 的工单任务，即使底层工具内部使用 `taskId` 命名来绑定作用域。
- **Agent Runtime/Tool Loop**：模型执行与受控工具调用的后端，可能被上述两类运行使用；SDK thread 或工具调用成功不等于工单任务或 Skill Run 全部完成。

Node Skill 是绑定固定流水线节点的模板/校验策略，例如提交消息和走单评论；Application Skill 是带 `SKILL.md`、资料及可选脚本的能力包。旧 CLI `skill import` 仍导入 Node Skill manifest，不是 Application Skill 目录安装器。术语见 [CONTEXT.md](../../CONTEXT.md)。

本文的“当前”以实际源码为边界。[平台架构](workflow-platform-architecture.md)及 [ADR-020](../adr/0020-modular-workflow-platform.md) 中的通用 Workflow Engine、Interaction、Activity、统一 Artifact 和跨模块迁移仍是目标，不能据此调用未实现的新 API。

GUI/业务/Agent 三大职责与 AgentPort 双向通信的新设计见[平台 §2.1](workflow-platform-architecture.md#21-三大职责与横切能力目标)、[§4.5](workflow-platform-architecture.md#45-业务与-agent-的通信待补充契约草案)和[待补充项](workflow-platform-architecture.md#83-三层协作需要补充的内容)。这些是目标协议，不改变本文当前的 `task.*` / `applicationSkill.*` 命令；尤其不能把 provideInput、steer、通用 AgentRun 恢复当作现成能力。

## 2. 启动、连接与宿主生命周期

```mermaid
flowchart TD
    HOME[确定同一个 MX_AGENT_HOME] --> ENTRY{启动入口}
    ENTRY -->|GUI| LOCK{尝试获取 owner 身份}
    LOCK -->|成功| DESKTOP[Electron owner<br/>装配业务服务和本地端点]
    LOCK -->|已有活宿主| ATTACH[认证并固定宿主实例<br/>GUI 使用独立 desktop 身份附着]
    ENTRY -->|CLI host start| HEADLESS[获取 owner 身份<br/>装配 headless 服务]
    ENTRY -->|普通 CLI 命令| CLI[连接已有宿主<br/>使用 cli 身份]
    ENTRY -->|mcp serve| MCP[stdio 协议适配器<br/>使用 mcp 身份连接已有宿主]
    DESKTOP --> HOST[一个 owner host<br/>配置、任务、Skill、授权与审计]
    HEADLESS --> HOST
    ATTACH --> HOST
    CLI --> HOST
    MCP --> HOST
    HOST --> CHECK[操作目录、身份与权限检查]
    CHECK --> SERVICE[执行已注册应用操作]
```

不同 `MX_AGENT_HOME` 是不同配置/数据/owner 域；“共用服务”要求连接同一宿主，不是几个独立进程同时直接改库。GUI owner 将同一 handler 注册到安全 renderer IPC 和外部操作目录；headless 复用 `registerIpcHandlers()`。普通 CLI 命令和 MCP 会话不各自创建业务运行时，未连接到宿主时也不会隐式启动另一个 TaskRegistry。

GUI 已有活宿主时走认证附着，不争抢第二份业务状态，也不借用 CLI/MCP token。附着 GUI 的文件选择等本地便利操作与可代理的宿主业务操作有边界，不代表所有桌面通道都可以远程调用。当前没有跨进程 push 广播的等价保证，状态查询/轮询是附着和外部入口的重要路径。

- CLI/MCP 默认仅 `read`；GUI owner 可用 `MX_AGENT_CLI_GRANTS`、`MX_AGENT_MCP_GRANTS` 分别配置授权。
- headless 的 CLI/MCP 分别通过 `host start --allow`、`--mcp-allow` 配置；附着桌面权限通过宿主的 `MX_AGENT_DESKTOP_GRANTS` 配置，默认只读。`mcp serve --allow` 只能在宿主授权内收窄权限。
- `read` 查询，`control` 发起/取消执行，`configure` 管理配置/导入/信任/环境，`approve` 决定任务审批；自动创建任务还需 `automatic` 及逐任务策略。增加 `control` 不会自动获得脚本 Trust Grant 或 Vault 密钥。
- headless 只有某入口具备 `control` 才启用后台运行；默认 passive 不等于禁止一切只读业务。Vault 默认锁定，`--allow-file-vault` 是显式文件密钥后端选择，不会解密或替换 GUI 系统安全存储保护的主密钥；GUI 附着也不会解锁它。
- 关闭附着 GUI、CLI 命令或 MCP 连接不取消已经接纳的 Skill Run。GUI owner 最后一个窗口关闭后仍服务，显式应用退出才排空运行时并释放所有权；它不是独立、受系统监管的 Node daemon。宿主退出的中断语义见第 5 节。

依据：[GUI 装配](../../packages/app-main/src/main.ts)、[headless 装配](../../packages/app-main/src/external-runtime.ts)、[附着代理](../../packages/app-main/src/external-host-client.ts)、[外部契约](../contracts/external-api-spec.md)。

## 3. 配置与功能准入

配置能力不等于当前已能执行。进入对应功能前，宿主还会检查凭证、Provider、源码、信任、环境与预算：

1. **工单和日志**：配置 Jira REST 与凭证；N1 可以在无 REST 时使用已配置的 Jira MCP ticket source，N2 附件自动下载与后续主线走单不能据此假设也有同等 MCP 支持。云盘/ZIP 来源展示不等于自动下载解压已实现。
2. **分析和修复**：配置启用的 Agent、Router、模型/SDK Profile、本地源码仓库及验证命令。N5 没有源码会等待配置，有多个候选会要求选择；实际修复在隔离工作区进行，不直接把原源码目录当任意写工具。
3. **Application Skill**：确认内置/导入包已被 catalog 发现；按工具声明配置解释器，审阅内容绑定的 Trust Grant，并在执行前显式准备环境。只读资料包不因存在 `scripts/` 就获得执行权。
4. **模型 Profile**：普通模型配置与 SDK Profile 选择分离。`invoke` 可省略 `profileId` 使用配置默认项，或指定已启用 Profile；接纳请求时记录 ID/revision/config hash，排队后变化则拒绝执行。`runTool` 不选择模型。独立 Skill `invoke` 的 SDK 路径已接入应用 Profile/Vault 凭证与应用配置 home；这不代表遗留 TaskRunner 的默认 SDK Registry 装配也已统一隔离。模型协议兼容与真实账号可用性需要独立验证。

GUI 通过设置/Skill 页面输入，CLI 通过命名命令或 `call`，MCP 通过已注册且授权的 tools 操作；并非所有桌面原生选择器都有外部等价通道。实际能力以[共享 channels](../../packages/shared-ipc/src/channels.ts)、[外部操作目录](../../packages/app-main/src/external-operations.ts)与当前宿主注册情况为准，不在此复制全部接口表。

## 4. 内置与导入 Skill 的完整执行流程

### 4.1 发现、导入和准备

```mermaid
flowchart TD
    BUILTIN[安装包内置资源] --> ENSURE[公共初始化<br/>确保内置包及显式 Root]
    IMPORT[显式宿主目录导入] --> COPY[复制完整包并校验<br/>不执行脚本，不安装依赖]
    COPY --> PUBLISH[原子发布到应用托管目录<br/>注册只读 Root并返回兼容提示]
    ROOT[已有外部目录<br/>显式配置 Root] --> CATALOG[同一 Application Skill catalog]
    ENSURE --> CATALOG
    PUBLISH --> CATALOG
    CATALOG --> CHOICE{用途}
    CHOICE -->|说明或资料| LOAD[激活不可变快照<br/>读取 SKILL.md、references、assets]
    CHOICE -->|声明的脚本工具| REVIEW[审阅内容和能力<br/>配置解释器及 Trust Grant]
    REVIEW --> PREPARE[显式准备对应运行环境]
    PREPARE --> RUN[发起 invoke 或 runTool]
    LOAD --> HAS_TOOLS{包是否声明脚本工具?}
    HAS_TOOLS -->|无| INVOKE[发起 invoke<br/>Agent 按选定包完成任务]
    HAS_TOOLS -->|有| REVIEW
```

内置 `offline-report` 包含 Python 工具、reference 和模板；`jira-log-downloader` 经宿主固定桥接调用 `jira-agent` 的受控 JSON 下载入口，不使用另一套下载实现。两者由相同内置 Root 发现，但内置包没有隐式脚本信任。

`applicationSkill.import` 的源路径是**宿主本机目录**，不是上传 ZIP、下载 URL 或任意目标路径。导入保留 `SKILL.md`、`skill.json`、脚本、references、assets、requirements 和二进制资源，校验后原子发布，拒绝符号/硬链接、路径逃逸、特殊文件及命名冲突，并执行数量/深度/大小限制。导入成功不等于信任、依赖准备或兼容任意运行环境。

没有 `skill.json` 的包可以提供说明/资源，但没有可调用的 Script Tool。可执行工具需要 `schemaVersion: 1`、真实 `scripts/*` 入口及输入/输出 Schema；可选 runtime、字面量 argv 和输入/输出模式只是显式适配，不从 Markdown 推断命令、shebang 或安装步骤。

Python 需要明确解释器、venv 和受 hash 校验的离线依赖准备；Node/Shell 需要绝对解释器路径和 `externalProcess` 授权。包内容、解释器内容/配置或权限变化会影响既有授权有效性。当前 Node 不安装第三方依赖，Windows Shell 不支持，容器后端仍仅 Python 且不会回退本机。`trusted-local` 不是操作系统沙箱，也不保证脚本可获得普通终端的环境变量、网络和所有主机工具。

依据：[包导入](../../packages/app-main/src/application-skill-import.ts)、[内置包发布](../../packages/app-main/src/builtin-application-skills.ts)、[catalog](../../packages/skill-runtime/src/catalog.ts)、[环境和授权](../../packages/app-main/src/application-skill-runtime.ts)。详细契约见[统一 Application Skills](unified-application-skills.md)，不以本流程取代其支持范围。

### 4.2 invoke 与 runTool

```mermaid
flowchart TD
    REQUEST[同一宿主接纳请求<br/>commandId + 规范化输入] --> IDEM{身份已使用?}
    IDEM -->|等价请求| PREVIOUS[返回原运行回执<br/>不再次执行]
    IDEM -->|不同请求| CONFLICT[拒绝冲突]
    IDEM -->|新请求| QUEUED[持久化 queued 回执]
    QUEUED --> KIND{运行类型}
    KIND -->|invoke| PROFILE[核对所选 Profile 和包快照]
    PROFILE --> AGENT[模型 Tool Loop 或 Codex/Claude SDK]
    AGENT --> RESOURCE[受控读取快照资料]
    AGENT --> TOOL[需要时请求声明的工具]
    KIND -->|runTool| TOOL
    TOOL --> AUTH[宿主复核快照、信任、环境<br/>Agent/任务/工具能力交集]
    AUTH --> EXEC[固定解释器及入口执行<br/>校验输出和产物]
    EXEC --> RECEIPT[宿主工具回执先 checkpoint]
    RECEIPT -->|invoke 继续| AGENT
    AGENT -->|最终回复| RESULT[发布运行结果和状态]
    RECEIPT -->|runTool| RESULT
```

`invoke` 是**Agent 完整指令调用**：激活本次选定包，读取说明和资料，需要时调用声明的工具，再生成回复。可以多步，也可以在无需脚本时只返回文字；模型回复本身不能证明脚本曾执行。它不修改持久 Agent binding，不允许本次调用任意加载其他 Skill。

当前 `invokeApplicationSkill()` 会在首轮模型执行前预检包内**全部声明 Tool**。因此，只要包声明了脚本工具，即使模型最终只读取说明，也必须先完成这些工具所需的 Trust/环境准备；不能把“本轮可能不跑脚本”当作绕过预检的条件。没有声明工具的纯说明包不需要脚本环境；仅查看说明/资料也可使用既有 `load`/`readResource` 接口。

`runTool` 是**无模型的直接工具执行**：按声明的 `toolName` 和结构化输入执行，不接受 Profile、任意可执行文件或命令字符串。它也返回先接纳、后执行的运行回执，而不是同步宣告成功。脚本失败或输出格式错误仍会体现在最终状态中。

普通模型 Tool Loop 与 SDK Gateway 共用应用的 activation/runtime/runner。SDK 使用受限工具路由读取资料及请求脚本，实际执行仍由宿主检查；当前桥接名保留 `python.run`，底层按工具声明选择 Python/Node/Shell，不能由路由名推断只支持或任意开放某一种语言。不是把用户个人 Codex Skills 直接作为应用能力。

新增统一执行服务注册的 **10 个现有操作**按用途理解：导入 `import`；执行 `invoke`/`runTool`；观察 `listRuns`/`getRun`/`runEvents`；控制 `cancelRun`；产物 `readArtifact`；Provider `listProviders`/`saveProvider`，均使用 `applicationSkill.` 前缀。它们与原有 list/load/readResource、Root、信任及环境操作并存；MCP 复用同一目录，不自动把所有包脚本各自发布成独立 MCP 工具。

依据：[执行服务和 handler 注册](../../packages/app-main/src/application-skill-execution.ts)、[Agent 调用](../../packages/app-main/src/agent-service.ts)、[Gateway](../../packages/app-main/src/workflow-gateway-runtime.ts)、[工具 Runner](../../packages/app-main/src/application-skill-tool-runner.ts)、[执行 DTO](../../packages/shared-ipc/src/application-skill-execution.ts)。

### 4.3 资料、原生下载和产物

资料读取通过 activation 和相对资源路径绑定快照，不能把模型给出的主机路径当读取授权。脚本只执行声明的入口；标准输出按声明的 envelope/JSON/text 模式解释，普通文本或 JSON 不会自动变成 Artifact Handle。

Runner 校验工具回报的产物相对路径和实际文件后发出句柄；`invoke` 的宿主工具回执先持久化，再交还模型，后续模型失败也应保留已确认的部分工具结果。`invoke` 持久回执对大工具结果做限量/截断并移除 stderr；直接 `runTool` 保留受 Runner 限制的输出。两者都不代表所有输出原文无限持久化。

GUI 下载或 CLI/MCP `readArtifact` 只接受该 Run 的宿主确认结果中的句柄，检查文件归属、路径、链接、身份和大小，并按 offset/length 分页返回 Base64。模型回复中的路径、看似成功的下载文本或其他 Run 的句柄都不能据此读取文件。

上游 MCP 的原生 resource URI/`resources/read`、`applicationSkill.readResource` 的 activation 相对资源，以及 `applicationSkill.readArtifact` 的运行产物句柄是不同契约，不能互换。当前入站 MCP 通过工具操作目录暴露这些已注册的应用操作，不据此声明入站原生 `resources/read` 已实现或任何外部 URI 都获得宿主文件读取权。

**两条 Jira 日志路径不能混同：**

- Application Skill `jira-log-downloader` 通过内置 activation 调用宿主固定桥接；SDK 映射为 `jira.downloadSkillLogs`，校验规范内置 ID、应用 Root、原始指令快照和 Profile 的 Jira/logs 数据边界。同名导入包不能冒充内置绑定。桥接只执行随应用打包并校验 SHA-256 的 `jira-agent/skills/jira-log-downloader` Python JSON 入口，不执行用户导入包的同名脚本，也不回退其他下载器。任务 N2 复用此入口并按已批准附件清单下载、推送真实进度；GUI 从宿主校验后的 `logLocation` 展示保存路径与打开文件夹动作。
- 工单 N2 的 `log-download-agent` 在工单门禁授权下使用 `jira.listLogAttachments` 和 `jira.downloadLogs`，下载精确附件 ID，并返回任务私有日志产物。它不因 Application Skill 已导入/可调用而获得绕过门禁的权限。

## 5. 查询、取消、中断和恢复

```mermaid
stateDiagram-v2
    [*] --> queued : 接纳并持久化
    queued --> running : 宿主调度
    queued --> cancelled : 取消尚未执行的请求
    running --> completed : 执行完成并持久化
    running --> failed : 执行失败并保存已确认回执
    running --> cancelled : 取消执行并等待结算
    queued --> interrupted : 宿主关闭或重启恢复
    running --> interrupted : 宿主关闭或重启恢复
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
    interrupted --> [*]
```

此图仅描述 Application Skill Run，不是工单 TaskPhase。

GUI 执行面板、CLI 和 MCP 可用同一个 Run ID 观察状态、增量事件及结果，并在具备 `control` 时请求取消。列表返回摘要，完整结果要查询单条回执；事件游标只代表已经观测到的状态事件，不是 SDK token 或所有工具输出的完整流。

取消不是只改 UI 状态：宿主发取消信号并等待已拥有的执行结算。当前没有 abort API 的原生下载会等待成功/失败后结束 lease，不能提前承诺下载已停止；已经产生的外部效果不能靠取消回滚。

宿主重启将未完成 Skill Run 标为 `interrupted`，不自动重放输入或脚本；当前没有独立 Skill Run 的 resume 操作，请求输入本身也不存入回执。重复相同 `commandId` 与等价请求返回原回执，内容/类型/Profile 不同则冲突。更换 ID 是用户显式的新执行，不是对旧运行的恢复保证。存储写入失败会停止新接纳并报告中断/结果未定，不能假完成或据此重跑未知外部写。

工单任务使用 SQLite 检查点和 `TaskEffects`，恢复规则不同：只读预检通过后可能恢复门禁/调度，但未知写不重发；原自动授权跨重启失效。不能把“Skill 一律不自动重放”推广成“所有工单节点一律不恢复”。

## 6. 完整工单主流程与人工分支

```mermaid
flowchart TD
    CREATE[task.create 或 task.queue] --> SCHEDULE[并发队列和仓库锁调度]
    SCHEDULE --> TICKET[N1 拉取工单]
    TICKET --> LOGS[N2 下载决策<br/>日志 Agent / 人工日志 / 跳过]
    LOGS --> ANALYZE[N3 日志分析确认或跳过]
    ANALYZE --> ROUTE[N4 路由和 ROUTE_CONFIRM]
    ROUTE --> SOURCE[N5 配置/选择源码<br/>分析定位并确认]
    SOURCE --> PLAN[N6 方案和 G1<br/>反馈可生成新方案]
    PLAN --> REPAIR[N7-N9<br/>隔离工作区应用并核对真实 diff]
    REPAIR --> COMMIT[N10 G2<br/>批准后 N11 真实 commit]
    COMMIT --> PUSH[N12 G3<br/>批准后 N13 真实 push]
    PUSH --> VERIFY[N14 运行验证命令<br/>通过后等待 VERIFY]
    VERIFY -->|人工拒绝| ROUTE
    VERIFY -->|批准| TRANSITION[N15 G4<br/>当前可达 transition 与精确参数]
    TRANSITION --> WRITE[N16 真实 Jira 走单]
    WRITE --> DONE[DONE 持久检查点<br/>后续学习最佳努力执行]
```

手动模式不是所有节点都由人执行，而是需要决定的检查点等待人工。日志清单/大附件、路由、源码定位、方案、commit、push、验证、走单分别有自己的继续条件。G1 可提交反馈并重新生成方案；配置源码或下载重试会重跑当前节点；定位确认则推进下一节点。

**Git/Jira 写入的实际时机**是 N8 应用 patch、N11 commit、N13 push、N16 Jira 流转；这些动作前有内容绑定的门禁和持久副作用许可。旧相位 `COMMITTED`/`PUSHED`/`RESOLVED_LOCAL` 不能直接翻译成“已提交/已推送/已解决”。N14 验证命令失败进入失败；只有通过命令后，人工 VERIFY 拒绝才显式开启新修复轮次并回 N4。

完成条件不是“模型说已修复”：G4 前要求真实验证通过、真实 commit 和与该 commit 匹配的 push；N16 完成实际流转才到 `DONE`。完成后的路由反馈/案例学习为最佳努力，不应倒过来把已完成走单改成任务失败。

暂停/中止请求在在途执行结算前不等于已经释放槽位或取消外部写。失败和中止可受控重试，但已有副作用记录时从原检查点回查，不能直接回 N1 再发送一次；恢复预检不能确认时保留现场转人工。完整节点、相位、审批及恢复图见[分析流程状态图](analysis-flow-state-diagram.md)，依据 [TaskRunner](../../packages/app-main/src/task-runner.ts)、[TaskEffects](../../packages/app-main/src/task-effects.ts)及[恢复预检](../../packages/app-main/src/task-recovery.ts)。

## 7. 自动模式、人工接管和授权失效

```mermaid
flowchart TD
    MODE{逐任务执行方式} -->|默认| MANUAL[人工决定各检查点]
    MODE -->|automatic + 明确策略| CAPTURE[固定仓库/基线/新分支/文件范围<br/>日志策略、阈值、有效期及外部写授权]
    CAPTURE --> PREFLIGHT[核对仓库、分支、验证命令<br/>需要时精确绑定 origin]
    PREFLIGHT --> CHECK{当前检查点可由策略批准?}
    CHECK -->|符合且权限仍有效| APPROVE[走原门禁批准逻辑<br/>写前再次检查范围和授权]
    APPROVE --> NEXT[执行节点并保存检查点]
    NEXT --> CHECK
    CHECK -->|需额外确认或授权不足| HANDOFF[撤销自动继续权限<br/>交还人工处理]
    APPROVE -->|验证或执行失败| FAILED[失败，保留现场和回执]
    CAPTURE -->|接管/到期/重启| HANDOFF
    HANDOFF --> MANUAL
```

自动模式是单任务限时委托，不是全局“跳过所有审批”。策略固定仓库/真实身份/基线、新 `fix/` 分支、允许文件/目录、download/skip、置信度、1-240 分钟有效期、commit/push 及可选 Jira 参数；push 依赖 commit 授权，自动走单依赖 push 授权。外部 `task.create` 同时需要 `control` 与 `automatic`，仅 `task.queue` 不能表达这些逐任务策略。

满足策略时，路由/定位按置信度，G1 按文件范围和真实 patch，G2 按提交授权及 commit 前验证，G3 按分支和精确 remote，VERIFY 按命令结果，G4 按当前可达且字段受支持的 transition 自动决定。N10 自动提交前还会确认验证未改变 diff；N14 在 push 后再次运行验证。

大附件二次确认、下载 Agent 不完整、缺源码/需选择源码、置信度低、越界、未授权后续写、不可达流转或缺必填参数会交还人工；验证失败不是自动无限返工。只允许修复、不允许提交/推送的策略不会强行跑完整条外部写链。

`task.takeOver` 明确撤销自动授权并请求暂停；经 `task.approve` 的人工处理会切为人工。`task.overrideRoute` 是单独的路由确认操作，不能将它描述成通用接管接口；当前路径没有与 `takeOver` 相同的显式授权撤销步骤。需要结束自动委托应使用 `task.takeOver` 并等待状态结算。

到期或仓库身份变化在节点入口检查，写前也再次校验。重启会删除恢复检查点中的自动授权并将原自动任务置为人工暂停；显式 retry/abort 也不保留旧自动权限。依据：[自动授权](../../packages/app-main/src/task-automation.ts)、[任务执行契约](../../packages/shared-ipc/src/task-execution.ts)、[任务编排](../../packages/app-main/src/task-runner.ts)。

## 8. 实现、验证与目标的界限

- **已有实现**：共享 owner/附着、内置与完整目录导入、统一 Skill 执行操作、三种声明式脚本适配、信任/环境检查、查询/取消/产物，以及当前固定 TaskRunner。入口共享不表示所有非 Skill 业务和桌面便利操作都已经三端交互对等。
- **工作区交互**：任务自动化后端可以从源码识别；任务列表/详情/流程页与执行对话框另有未提交改动。这里解释其后端语义，不把未提交 GUI 当已发布的基线能力。
- **测试证据**：可参考[跨入口测试](../../packages/app-main/test/application-skill-cross-entry.test.ts)、[Skill smoke](../../packages/app-main/e2e/application-skill-smoke.ts)及[任务自动化测试](../../packages/app-main/test/task-automation-flow.test.ts)。真实本机脚本、共享 socket、协议适配器、mock renderer、真实 Electron 和安装包各证明不同层次；模型协议 fixture 不是实际 Codex/Claude 账号，不能证明真实 Jira/远端 Git、容器、其他平台安装器或签名公证。
- **仍为目标**：模块化通用工作流、统一 Interaction/Activity/Artifact、任意业务跨入口完整对等及迁移恢复协议，须按平台架构单独实施与验收。当前限制还包括无 ZIP/URL Skill 安装、无 Node 第三方依赖自动安装、Windows Shell 不支持、容器仅 Python。

本次是文档与源码一致性核对，不重新宣告端到端、外部服务或发布验收通过。接口/权限细节见 [IPC 契约](../contracts/ipc-protocol-spec.md)、[外部接口](../contracts/external-api-spec.md)与[统一 Skill 契约](unified-application-skills.md)。
