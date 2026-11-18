# 以 jira-agent 为内核的 GUI / CLI 设计

> 设计与实施记录 · 2026-11-19 · 原始方案依据仓库基线 `e276948`，细化 [ADR-020](../adr/0020-modular-workflow-platform.md)。M1、M2 已实现；M3 已有默认关闭、范围受限的本地实现，真实项目待验收；M4 已接入本机持久只读会话。不要求先建通用流程引擎。

**M1 实现增量**：`fix.start/list/snapshot/events`、CLI 的 start/list/show/watch、工单详情与任务中心已接入。[实际支持范围与配置](../contracts/external-api-spec.md#jira-fix-m1)。每个业务任务只有一次分析 AgentRun，任务 ID 与 AgentRun ID 分开；用该次持久序号投影进度，不建立第二份任务状态。后续多阶段才需要跨运行的任务级事件序列。

**M2 实现增量**：终端 `fix attach` 和 GUI 详情读取同一待办与事件，`fix.answer/permit/cancel` 进入宿主的版本校验与回执。待办限于读取前的可选询问，以及向已绑定本机模型发送证据前的原生许可。单独使用 M2 没有修复待办或 Jira/Git 写操作；自然语言会话也未开放。[控制参数、恢复和权限边界](../contracts/external-api-spec.md#jira-fix-m2)。

**M3 实现增量**：已分析任务不会自动修复。仅限接纳时已绑定可信写策略的任务，经 G1 隔离验证、G2 提交＋记录＋评论、G4 单独走单逐项推进。每步持久化发送回执，未知结果禁止跨任务重发。授权提案只来自宿主私有目录，走单另需独立发布系统签名。首版仅支持受限 Node/Java 验证和显式的单步 Jira Cloud 工作流，真实部署未放行。[精确使用说明](../contracts/jira-fix-controlled-writes.md)。

**M4 实现增量**：共享 owner 持久保存同一任务的会话、回合和命令回执；GUI 任务会话与终端 `chat select/show/send` 按同一 ID 接续。默认按证据解释，也可显式绑定无工具的本机模型选择已核实条目；没有原生线程或自由写入权限。[实际命令、授权与恢复边界](../contracts/jira-fix-conversations.md)。

## 1. 先定义用户能做什么

在终端发起某张工单的分析，半途打开桌面应用，能看到**同一份证据、当前阶段、下一步需要谁决定**；关闭窗口不取消工作。之后可在有相应授权的入口继续，也能用脚本取回结构化结果。反过来，GUI 发起的任务也能在终端找到。**工单号用来搜索，任务 ID 用来接续**，同一工单的两轮独立分析不能混为一轮。

建议把产品分成三种呈现：GUI 显示时间线、报告、diff 和待办；交互式 CLI 用文字显示同一份状态和可执行动作；非交互 CLI 输出 JSON，跟踪进度时输出 NDJSON。这里的“类似 Codex”是入口可互换，而不是复制它的桌面 UI、协议名称或云服务。首版支持本机同一宿主，不承诺跨设备、任意自然语言操控、模型 token 流。

## 2. 现状与关键决策

- **宿主已经有，不再新建服务器。** [桌面启动与附着](../../packages/app-main/src/main.ts#L142-L211)和 [headless 装配](../../packages/app-main/src/external-runtime.ts)让同一个 `MX_AGENT_HOME` 有一个 owner。GUI 可以附着 headless，CLI 通过本地私有连接访问；入口的授权与审计保持独立。关闭最后一个窗口不等于显式退出 owner，后者不能保证任务继续。现有 [CLI watch](../../packages/app-main/src/external-cli.ts#L539-L561) 是任务状态轮询，不是完整阶段事件流。
- **两个命令不是同一个 Agent。** Workflow 提供 [`jira-agent`](../../packages/app-main/package.json)；独立目录提供 [`jira-fix-agent`](../../jira-agent/package.json)，目前[直接调用](../../jira-agent/bin/jira-agent.mjs#L61-L78) `execute / repairRun / commitRun / transition`，按 runDir 读写文件。它[不在当前 workspace 范围内](../../pnpm-workspace.yaml)，也[不是宿主注册的生产适配器](../../packages/app-main/src/handlers.ts#L4423-L4455)。新产品选它作为 Jira 故障分析/修复的领域内核，不把两个命令改成同名。
- **已有执行基础，但不是长期聊天。** [AgentPort](../contracts/agent-port-spec.md)已有接纳去重、运行事件、游标、交互、取消及产物；[适配器接口](../../packages/app-main/src/agent-run-service.ts#L23-L42)尚无通用阶段进度回调。[独立 SkillRunner](../../jira-agent/src/skills.mjs#L26-L69)取单个结构化响应，并非逐 token 输出。[Conversation 设计](conversation-agent-architecture.md)定义的是可选的只读会话层，不是现成聊天页或第二执行器。

**选择：共享阶段实现，不共享第二套工作流状态机。** 不采用“Electron 启动独立 CLI 并解析 stdout”：它能快速演示报告，却会带入另一套 runDir、配置、授权及写入路径。也不在桌面或 TaskRunner 里重写 ANR、Crash、补丁与证据规则：那样两个入口会逐渐给出不同结论。

## 3. 目标架构与所有权

```text
桌面 GUI（Electron IPC）    终端交互 / 脚本（本地 socket 或 named pipe）
               \                      /
             同一个 Workflow owner：校验调用者、操作版本、授权
                   │
         任务服务：taskId + 固定流程 jira-fix@1
                   ├─ AgentPort → JiraFixAdapter → jira-agent 的领域阶段
                   │                              → 已声明的 Skill / 模型 / 校验器
                   ├─ 业务门禁、资源锁及副作用账本 → Git / Jira / 修复记录
                   └─ 公开查询：快照、游标事件、待办、产物引用、写入回执
                                ↑ 两端读取同一份事实
```

1. **Workflow host 管“这一单能否推进”。** 创建业务任务时固定 `flowId/version` 和执行后端；唯有它可以接纳下一阶段、持有工作区写锁、消费审批和发出有副作用的操作。为现有任务保留 legacy 路径；在 TaskRegistry 的创建/恢复处分流，不能先启动旧 N1–N16 再旁挂一个执行器。托管模式的业务事实来自宿主账本；独立 Agent 的阶段文件可作私有证据，不是第二套真相。
2. **jira-agent 管“这一阶段怎样做”。** 从[当前分析链](../../jira-agent/src/workflow.mjs#L68-L160)抽出接收已准备证据的分析函数；独立入口和托管适配器共用它。托管版由现有宿主授权获取证据一次，映射为该函数需要的、校验过来源和摘要的输入，不再嵌套调用整个 `execute()`。后续复用根因重建、补丁生成、验证规则、报告和各步骤结果校验。保留 `jira-agent.skill.v1` 为**内部** Skill 协议，不暴露给 GUI。缺 ANR/mapping/验证适配器就报告具体缺口，不回退到通用模型冒充成功。
3. **业务阶段和 AgentRun 分开。** `taskId` 跨整个工单流程；`agentRunId` 标识某个智能步骤的一次执行；一个任务可有多个 AgentRun。每个阶段的输入/产物绑定任务、尝试、提供方版本和证据摘要。确认消费、验证通过、Git commit、Jira 状态分别记录，不用“Agent 已完成”推导“工单已解决”。
4. **同一代码，两种装配。** 为独立内核导出小型、无 Electron 依赖的阶段 API；注入证据、受限产物目录、Skill/模型调用、进度与取消。托管装配不能获得独立 CLI 的直写适配器或隐式读取项目凭证。模型和验证命令不得继承 Jira 密钥；Vault 锁定或解释器、模型、脚本缺失时，两端显示同一原因。CLI bundle 和桌面包按清单分发同版本内核、prompt、schema 和必要脚本，不打包个人配置、缓存或凭据。

## 4. 两端如何接续

以下命令均已实现。`attach` 是终端呈现方式，不是执行操作。现有 `jira-agent task …` 和 stdio MCP 保持兼容；托管任务不能借用通用 Agent 命令来绕过业务校验。

```text
jira-agent fix start MX-123 --json        → 接纳后立即返回 taskId，不等模型完成
jira-agent fix list --ticket MX-123       → 区分多次运行、阶段、更新时间
jira-agent fix attach TASK_ID             → 先看快照，再跟随事件；退出仅断开
jira-agent fix watch TASK_ID --after 42 --json  → 从游标补读 NDJSON，供脚本使用
jira-agent fix show TASK_ID               → 报告、证据引用、待办和不可用原因
```

建议在现有操作目录定义三个业务操作，而不是公开独立 CLI 的 argv：`fix.start({ticketKey, commandId}) → {taskId, revision}`；`fix.snapshot({taskId}) → {phase, revision, highWatermark, pending, artifacts}`；`fix.events({taskId, after, limit}) → {events, nextCursor}`。每个公开事件包含版本、taskId、seq、类型及该类型的脱敏载荷。列表复用任务查询并按流程筛选；控制进入已有业务权威，新增阶段命令也按同一方式授权。不要把 `attach` 注册成执行命令。

例如到修复待办时，GUI 显示补丁摘要和批准/拒绝按钮；终端 attach 显示同一摘要和决定选项，脚本模式只返回待办 ID、版本及所需权限，不代用户选择。若 CLI 已断开，用户无需保持原终端在线。无宿主时首版给出已有的 `jira-agent host start` 引导，不隐式启动另一个 Agent；`start` 成功只表示“已接纳”，自动化应以最终状态/回执判定业务成功。

- **接纳和查询。** 命令由接收方按可信主体、`commandId` 和规范化载荷去重，先持久化再返回；同键不同载荷报冲突。增加可显式传入并复用的命令 ID，供脚本在响应丢失后安全重试。不能假定现有 `task.create` 已有这项保证。已知 taskId 时直接附着，不按“最近工单”猜测。
- **跟随进度。** 扩展宿主适配器上下文，内核在真实阶段边界报告 started/completed/blocked、证据/报告就绪等结构化事实。任务级投影保留来源事件 ID，给每条公开记录分配单调的 `seq`，不要拼接不同 AgentRun 的局部序号。快照返回同一读视图的高水位；客户端补读之后的分页事件并按序号去重。首版用有界轮询即可，无须 WebSocket；游标过期则读取新快照。脚本 stdout 只写协议数据，诊断写 stderr。产物用经授权的引用、摘要和分页读取，不传本机任意路径、秘密或原始模型思维链。
- **两端同时操作。** 两端均可观察，控制须当前入口有相应 grant；状态变化带 `expectedRevision`，审批另绑定 interaction/approval ID、版本、动作内容摘要与有效期。两边同时点“批准”，只能一次消费；另一端刷新真实结果。附着不是取得写权限，`--confirm`、TTY 或一条聊天消息也不是人类身份证明。需要原生人类确认而 headless 无回调时，保留待办、指出可用确认方式；没有可用方式时保持阻塞。不把 CLI 默认提权来凑“对等”。
- **断线不是取消，恢复不是重跑。** GUI 退出或 CLI 断连只移除订阅，显式取消只作用于指定任务或运行；取消中不能显示为已回滚。owner 崩溃后查询持久事实，未结算的 AgentRun 标记 interrupted；已有精确检查点的阶段按其契约恢复，不能恢复的用显式新尝试及输入绑定。写入结果不明时只读对账，不因换客户端、新尝试或新任务解除屏障。
- **多轮自然语言放在业务接续之后。** 沿用 [Conversation](conversation-agent-architecture.md)：`conversationId → turnId → taskId / agentRunId` 是引用，不是同一个 ID。两端可在同一会话里追问“依据哪段日志？”，宿主只读引用真实证据；“提交这个补丁”只能形成待授权业务命令。一个会话内序列化写入回合，过期输入明确冲突。模型不支持原生线程恢复时，允许用户显式以历史摘要开新回合，不冒充恢复旧模型现场。

## 5. 保住独立 Agent 的四个停止点

以 [独立执行契约](../../jira-agent/AGENT.md)及[宿主现有写账本](../../packages/app-main/src/task-effects.ts#L11-L64)为准。新流程不继承传统任务可能有的自动 push。

1. **分析 → `analyzed`。** 输出证据、根因与未知项；不创建修复 worktree、不提交、不评论、不走单。
2. **确认修复 → `verified_local`。** 依据已确认原因生成补丁；实际应用前，由宿主检查精确 patch 摘要、目标仓库/文件及 G1。只在隔离工作区应用并运行明确配置的验证，列出未验证项。失败不进入提交。
3. **确认交付动作 → `completed_local`。** 审阅界面必须明说一次业务确认包含“本地 commit → 写修复记录 → Jira 评论”，不包含 push 或走单。commit 绑定 G2 和已验证补丁；记录、评论各自有精确范围、权限、请求摘要和回执。**新增这两个效果的宿主授权/发送/对账契约前，整组动作禁用**；不能把旧 G2 当成任意评论许可。上一步成功才执行下一步；如评论响应丢失，显示“提交和记录已完成，评论结果未知”，不重发，也不隐瞒已发生的动作。
4. **单独确认走单。** 校验真实交付前提、目标工单与状态、必要的提测单及 G4；有多次外部写时，每一步记录并读回真实结果。没有交付证明则两端都不可走单。本地 SHA 和测试通过不是发布证明；本流程不提供 G3/push。

## 6. 实施顺序、验收与退路

| 阶段 | 主要改动 | 放行条件 |
| --- | --- | --- |
| **M1：一单两端，只做分析** | 提取共享分析阶段；宿主注册只读 JiraFixAdapter，新增 opt-in `jira-fix@1` 业务入口、脱敏进度及产物投影；GUI 先用现有任务/Agent 组件，CLI 先给 start/list/show/watch。沿用现有 host start，不把 daemon 自启动作为前置。 | 同一 fixture 走独立与托管两个入口，比对证据和结论结构。CLI 创建、GUI 接入及反向场景均只下载/调用分析一次；两端 taskId、报告摘要、终态一致，写适配器调用为零。离开 GUI 后 headless 任务完成。 |
| **M2：交互与恢复** | 增加终端 attach、待办展示、游标断线补读、revision 冲突、显式取消；复用 AgentPort，不把 `task watch` 快照仿作事件日志。 | 两端并看，丢响应重投不建第二任务；两端同时回答只消费一次；无权方不能批准；无原生确认的 headless 不假成功。杀掉客户端可接续，杀掉 owner 不自动重跑。 |
| **M3：逐项开放受控写** | 分别接通修复+验证、提交组合、独立走单；为记录/评论建立宿主回执及跨尝试未知写屏障，迁移前默认关闭。 | 在隔离临时仓库/假 Jira 注入验证失败、补丁变化及每次发送前后的故障；证明不推送、不越权、已完成不重复、未知不重发。先分别闸控能力，再用获授权的真实 Jira 测试项目验收，绝不以 fixture 代替。 |
| **M4：持久多轮会话** | 按既有 Conversation 设计落地共享的会话/回合、证据引用和命令投影；GUI 会话页与 CLI 会话选择器共用。 | GUI 发问、CLI 在同一会话追问，反向亦可；丢失提供方线程时明确提示。归档会话不取消任务，模型文字不能代批或触发写入。 |

迁移按**新建任务**开关灰度，老任务按创建时固定的版本完成；出问题时停接新流量，已有任务按原后端查询、对账或终止，不回退到旧引擎重做。旧 `jira-fix-agent` 可保留独立安装，但不与宿主共管同一活动工单/工作区；托管运行不要导出成可被独立 CLI 直接推进的 runDir。历史 runDir 如需导入，仅导入经授权的只读报告/证据摘要，不能导入旧确认作为新许可。独立安装对同一真实 Jira 的写入不受本机 owner 锁保护；无法排除竞争时不开放并行写。

验证入口：[独立工作流回归](../../jira-agent/test/workflow.test.mjs)、[宿主并发/附着](../../packages/app-main/test/external-host.test.ts)、[Agent 交互与重启](../../packages/app-main/test/agent-run-adversarial.test.ts)、[Electron / CLI 接口 smoke](../../packages/app-main/e2e/external-api-smoke.ts)。新增双端测试必须走真实入口而非仅直接调 handler；源码 fixture、本机打包 GUI/CLI、真实模型/Jira 和不同平台安装分别取证。**第一交付止于 M1，两端能验证同一项真实工作，而不是先交付一个聊天壳。**

### M1 本机验收记录（2026-11-19）

- 构建后运行 `pnpm --filter @jira/app-main test:fix-smoke`。测试使用真实 Electron、CLI 和 headless 宿主，使用临时目录/Vault 与本机模拟 Jira，不访问个人配置或线上工单。
- CLI 发起、GUI 接入；GUI 发起后在附件读取中关闭窗口，CLI 继续跟踪，重新打开 GUI 核对报告。两个独立任务均停在 `analyzed`，每项 9 条连续事件，报告和证据摘要一致；共 2 次附件正文读取、0 次 Jira 写、0 次 Git 调用。同一命令 ID 重投未增加任务。
- 可重定位 CLI 安装及未签名 macOS arm64 桌面包中的**只读内核**已分别验证。这不等于线上 Jira、真实模型效果、Windows/Linux 安装或签名发布验证。
- 工作区测试与独立旧套件分开：`pnpm test` 覆盖 workspace 及新托管内核；独立 `jira-agent/test/run.mjs` 另有 5 个在改前源码可复现的失败（旧下载器 2 项、Skill 路由/模板 3 项）。不把它们算作 M1 通过，也不把它们误归为新增回归。

### M2 本机验收记录（2026-11-19）

- 构建后运行 `pnpm --filter @jira/app-main test:fix-interaction-smoke`：真实 Electron 和 CLI 连接同一临时 headless owner。GUI 和 CLI 在相同 revision 作答，只恢复一次；杀掉 attach 客户端后从游标 3 补读 8 条连续事件，报告与 GUI 一致。
- 本机另用伪终端驱动构建后的 CLI：输入 `detach` 后任务仍在等待读取确认，重新 attach 输入 `answer no <revision>` 后任务停在 `blocked / E_FIX_STOPPED`。没有配置个人凭证。
- 分别在等待回答和在途下载时取消，后者实际中止 HTTP。强杀 owner 后重新启动，原先运行中及等待中的任务按原 ID 显示 `interrupted`，未重读附件。配置模拟本机模型后，即使 CLI 有 `approve`，headless 仍不能代批。整个场景中模拟 Jira 附件正文共读取 4 次，模型请求、Jira 写入、Git 调用均为 0。M1 双向接续 smoke 也已重跑。
- 原生弹窗的决定绑定、默认不消费、迟到或取消的处理另有自动化测试；这不等于真人点击、真实 Jira / 模型、打包签名或跨平台发布验收。

### M3 本机验收记录（2026-11-19）

- `pnpm --filter @jira/app-main test:fix-write-smoke`：真实构建的 Electron、CLI、本机 Git、临时应用目录、模拟 Jira Cloud。依次验证原生确认拒绝、GUI 执行 G1、CLI 执行 G2、缺少外部发布回执时两端不能走单、获得签名 fixture 后 GUI 单独执行 G4。分别测试正常响应和评论已保存后断开 HTTP 连接：后者两端保留同一未知回执，重复命令没有触发第二次 POST；作者不符不结算，恢复精确读回后原回执才更新为完成。两个场景各产生五个完成回执、一次评论 POST 和一次状态转换；源仓库 HEAD / 工作区不变。测试进程模拟原生对话的选择与系统密钥保护，不是无人值守生产审批通道。
- Git / 内核测试覆盖基线或补丁变化、策略中额外验证项失败、隔离依赖或目录被替换、提交对账、只读源工作区，以及独立 Agent 既有 unified diff。写服务故障测试对五种操作逐一注入发送前/发送后未落回执的崩溃，检查跨任务屏障和分步回执；运行时测试模拟评论已创建但响应丢失，其他作者的同文评论不能解除屏障，精确读回才结算，期间没有第二次 POST。
- 工作区 `pnpm test`：3489 通过、15 跳过；构建、类型检查、lint、文档/脚本与出站审计检查通过。独立 `jira-agent/test/run.mjs` 在提供 Python 3.12 的同一环境中为 57 通过、1 跳过、5 失败；这 5 个下载器和 Skill 路由/模板失败在改前基线 `a1824cb` 也逐项复现。
- 只交付[受限配置档](../contracts/jira-fix-controlled-writes.md)。真实 Jira 测试项目写入、组织发布系统对接、真人原生确认、签名安装和跨平台验收均未据此通过；没有测试站点明确授权，不做真实写入。

### M4 本机验收记录（2026-11-19）

- 构建后运行 `pnpm --filter @jira/app-main test:fix-conversation-smoke`：真实 Electron 与 CLI 在同一个会话中双向追问。共验证 4 个会话、6 个回合；GUI 能自动看到 CLI 的新回合，重启宿主后按原 ID 找回历史。另用伪终端选择会话，能读到该会话的回答，没有产生业务写回执。
- “提交这个修复”只投影为需单独审阅的交付阶段。归档会话后，等待确认的任务仍是 `needs_input`。模拟 Jira 附件正文读取 1 次，Jira 写入 0 次。本机模型使用回环测试服务：拒绝后 0 次 POST，单独批准后共 1 次 POST，实际请求体摘要与确认内容一致。测试替代了系统密钥保护和弹窗选择，不代表真人确认、真实 Jira/模型服务或安装包验收。
- 工作区 `pnpm test`：3521 通过、15 跳过；构建、类型检查、lint、文档/脚本和出站审计检查通过。独立 `jira-agent/test/run.mjs`：62 通过、1 跳过、5 失败；改前基线 `7db4e10` 在相同环境复现了同样的 5 个下载器和 Skill 路由/模板失败。
