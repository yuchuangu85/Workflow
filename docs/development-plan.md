# 客户端开发分步实施方案

> 依据 5 册设计文档（主设计 / MCP / Agent / UI / 日志追踪）整理。共 **11 个阶段（阶段 0~10）、23 步（S0~S22）**，依赖关系见 §0；每步列出：目标 / 包含内容 / 依赖 / 验收标准 / 关联文档。与各文档里程碑（M1~M5/M8）的对齐见 §3。
>
> **当前实现状态（截至 2026-08-24）**：本计划是实施拆解与验收目标，不是完成清单。仓库已形成 15 个 workspace package，并按 S0~S22 建立首轮代码基线，但未逐项满足本文验收标准。`app-main/src/task-runner.ts` 的路由、源码定位、方案生成、patch、commit 与 push 仍含 dev 占位逻辑；`e2e-main-path.test.ts` 仅验证真实 handler 装配与 mock IPC/Jira HTTP 的集成路径，不是 Electron UI、真实仓库、真实 LLM 或真实 Jira E2E。完整队列/仓库锁、统一调度器、迁移 dry-run/rollback、完整 Streamable HTTP 会话等仍为 planned。

---

## 0. 总览与依赖关系

```mermaid
flowchart TD
    S0["S0 工程脚手架"] --> S1["S1 配置与凭证"]
    S0 --> S2["S2 数据层与审计"]
    S0 --> S3["S3 日志追踪框架"]
    S1 & S2 & S3 --> S4["S4 MCP 核心连接"]
    S4 --> S5["S5 工具注册表与路由"]
    S5 --> S6["S6 MCP 管理页"]
    S1 & S3 --> S7["S7 仓库配置与同步"]
    S7 --> S8["S8 三层源码索引"]
    S1 & S3 --> S9["S9 Agent SPI 与注册表"]
    S9 --> S10["S10 LLM Client 多 Provider"]
    S9 & S10 --> S11["S11 Router 与内置 7 Agent"]
    S2 & S5 & S8 & S11 --> S12["S12 任务状态机与流程引擎"]
    S5 & S12 --> S13["S13 能力实现（日志/沙箱/git/预检）"]
    S12 & S13 --> S14["S14 Jira 业务闭环（查询/走单/克隆）"]
    S0 & S1 & S2 --> S15["S15 UI 壳：布局与双域搜索"]
    S15 --> S16["S16 工单列表/详情与多条件筛选"]
    S12 & S15 --> S17["S17 流程可视化与审批门禁"]
    S12 & S14 --> S18["S18 Skill 机制与管理页"]
    S17 --> S19["S19 报告导出"]
    S8 & S10 & S16 --> S20["S20 重复问题查找与 Jira 克隆"]
    S14 & S17 & S18 --> S21["S21 测试与质量"]
    S21 --> S22["S22 打包与发布"]
```

**可并行组**：A = S1/S2/S3 同时开工；B = S4~S6 与 S7/S8 并行；C = S9~S11 与 S15/S16 并行（先冻结契约）；D = S19 与 S20 并行。

---

## 1. 阶段 0：工程脚手架

### S0 工程脚手架

| 项 | 内容 |
|---|---|
| 目标 | 三形态（Electron 桌面 / CLI / Web）可运行的空壳 |
| 包含内容 | npm 包骨架（主设计 §16 目录）；pnpm workspace；TypeScript + ESLint + Prettier；vitest 测试框架；Electron 主进程 + React 渲染进程 + CLI 入口三套启动脚本；IPC preload 桥骨架；配置 schema 占位 |
| 依赖 | 无 |
| 验收 | npm run dev 三形态均可启动；单元测试跑通；lint 通过 |
| 关联文档 | 主设计 §16、UI 分册 §12 |

---

## 2. 阶段 1：基础设施

### S1 配置与凭证

| 项 | 内容 |
|---|---|
| 目标 | 配置体系与凭证体系可用 |
| 包含内容 | config.json Schema + 校验 + 语义校验 + fail-safe 回退；用户级/项目级合并（project > user）；热加载与 diff 广播；Vault（系统钥匙串，vault:// 引用解析与注入）；工作区目录布局（workspaces/repos/logs/reports/skills/agents） |
| 依赖 | S0 |
| 验收 | 非法配置拒绝生效并定位；vault 条目读写与脱敏注入正确 |
| 关联文档 | 主设计 §2 D8、MCP 分册 §3.1/§3.4、日志分册 §7 |

### S2 数据层与审计

| 项 | 内容 |
|---|---|
| 目标 | 本地持久化与审计基线 |
| 包含内容 | SQLite 建表（主设计 §5 ER：TICKET/TASK_SESSION/ANALYSIS_REPORT/FIX_PLAN/PATCH_SET/COMMIT_RECORD/VERIFICATION/APPROVAL/AUDIT_EVENT）；DAO 与迁移；审计写入器（只增不改、脱敏、导出）；FTS5 全文索引（为双域搜索本地域铺垫） |
| 依赖 | S0 |
| 验收 | 全表 CRUD 通过；审计只增与脱敏验证通过 |
| 关联文档 | 主设计 §5/§14.3、日志分册 §8.2 |

### S3 日志追踪框架

| 项 | 内容 |
|---|---|
| 目标 | 开发期问题可追踪 |
| 包含内容 | pino 工厂（模块命名/级别解析/会话调级）；Redactor/Formatter（凭证与 LLM 内容脱敏、err 序列化、截断）；文件传输与轮转（分模块/按日/20MB/7 天）；TraceContext（runWithTrace/withSpan 自动计时）；渲染日志 IPC 转发；CLI tail 雏形 |
| 依赖 | S0 |
| 验收 | 彩色控制台与文件日志可用；一次模拟任务能还原 span 树 |
| 关联文档 | 日志分册 §4~§7 |

---

## 3. 阶段 2：MCP 子系统

### S4 MCP 核心连接

| 项 | 内容 |
|---|---|
| 目标 | 多服务器、三传输的连接能力 |
| 包含内容 | MCPConfigStore（schema/三渠道写入/diff 热加载）；Transport 适配器（stdio spawn 数组化 / http / sse）；MCPConnection 状态机（DISABLED→IDLE→SPAWNING/CONNECTING→INITIALIZING→READY→DEGRADED→RECONNECTING→FAILED）；initialize 与能力协商；临时连接测试（testConnection） |
| 依赖 | S1、S3 |
| 验收 | 手动配置 jira-mcp-server 成功 list_tools；崩溃自动重启恢复 |
| 关联文档 | MCP 分册 §3~§4 |

### S5 工具注册表与路由

| 项 | 内容 |
|---|---|
| 目标 | 跨服务器工具目录与调用路由 |
| 包含内容 | ToolRegistry（命名空间拼装/冲突检测/list_tools 缓存）；ToolRouter（全限定/裸名/priority/歧义 AmbiguousToolError）；PolicyEngine（allow/deny/inspect 模式/requiresApproval/参数 Schema 校验）；HealthMonitor（心跳/自动重启/熔断半开）；MCPBridge 统一 API；Jira REST Client 兜底（附件下载/transition/comment/create issue） |
| 依赖 | S4 |
| 验收 | 3 个异构服务器并存无冲突；断网自动降级 REST、恢复自动回切 |
| 关联文档 | MCP 分册 §5~§6、主设计 §9.2 |

### S6 MCP 管理页

| 项 | 内容 |
|---|---|
| 目标 | MCP 可视化管理 |
| 包含内容 | 服务器列表（七色状态灯/工具数/延迟）；添加编辑表单（transport 动态字段/凭证 vault 引用）；测试连接结果展示；工具浏览（启用开关/requiresApproval）；日志抽屉；CLI mcp add/list/edit/remove/enable/disable/test/import/export |
| 依赖 | S5、S15 |
| 验收 | 全流程 UI 添加服务器成功，状态灯实时 |
| 关联文档 | MCP 分册 §10、UI 分册 §2 |

---

## 4. 阶段 3：源码索引

### S7 仓库配置与同步

| 项 | 内容 |
|---|---|
| 目标 | 本地/在线双端 + 多仓库管理 |
| 包含内容 | repositories 配置（kind: local/remote；clone: none 默认不 clone / shallow 浅克隆）；clone/浅克隆管理；同步策略（on-task/manual/schedule 30min）；离线降级（旧副本标注落后 N 提交）；projectRepoMapping 多对多；G1 批准后按需触发浅克隆 |
| 依赖 | S1、S3 |
| 验收 | 本地目录直读；在线仓库 none 模式按需只读拉取、shallow 模式克隆并可修复 |
| 关联文档 | 主设计 §11.1、§8 N0/N7/N10 |

### S8 三层源码索引

| 项 | 内容 |
|---|---|
| 目标 | 跨仓库定位能力 |
| 包含内容 | AST 符号索引（类/方法→文件:行号）；向量索引（函数级 embedding，复用 LLM 本地 embedding）；git blame 元数据；repoId:file:line 命名空间；增量更新（文件哈希/git hook）；跨仓库联合检索接口 |
| 依赖 | S7 |
| 验收 | 堆栈符号精确命中；语义检索 Top-K 返回 |
| 关联文档 | 主设计 §11.2/§11.3 |

---

## 5. 阶段 4：Agent 运行时

### S9 Agent SPI 与注册表

| 项 | 内容 |
|---|---|
| 目标 | 可无限扩展的 Agent 底座 |
| 包含内容 | types.ts（AgentDescriptor/Agent/AgentContext/AgentResult/MatchRule/HandoffRequest）；AgentRegistry；三种 loader（builtin 编译期/plugin 受限 ESM/declarative manifest+prompt）；manifest schema 校验；冒烟自检；失败隔离 |
| 依赖 | S1、S3 |
| 验收 | 用声明式 manifest 新增 1 个耗电 Agent 不改内核 |
| 关联文档 | Agent 分册 §4 |

### S10 LLM Client 多 Provider

| 项 | 内容 |
|---|---|
| 目标 | 多种 LLM 接入可选可切换 |
| 包含内容 | Provider 注册表（kind: api/sdk/cli）；OpenAI 兼容与 Anthropic 协议适配；打包 SDK（@anthropic-ai/sdk、@openai/codex、openai SDK）配 key（vault 注入）；本地 CLI 调起（claude -p/codex exec/codebuddy -p，json 输出解析）；超时/重试/token 预算；故障降级链；官方 API 外发合规开关 |
| 依赖 | S9 |
| 验收 | 6 类 provider 配置均可跑通一次 chat；CLI 不可用自动切 SDK/网关 |
| 关联文档 | 主设计 §10.4、D4 |

### S11 Router 与内置 7 Agent

| 项 | 内容 |
|---|---|
| 目标 | 智能分析闭环的最小可用 |
| 包含内容 | L1 规则引擎（MatchRule 评估与偏好加权）；L2 LLM 分类器（严格 JSON Schema 输出）；RouteDecision 与人工改派；内置 7 Agent（crash/anr/memory/network/perf/business/general）的 prompt 与工具白名单；AgentBus；Blackboard 五分区；ContextManager（证据快照/token 预算裁剪） |
| 依赖 | S9、S10 |
| 验收 | 样例日志正确路由到对应 Agent 并产出带证据的 AgentResult |
| 关联文档 | Agent 分册 §5~§7 |

---

## 6. 阶段 5：编排层

### S12 任务状态机与流程引擎

| 项 | 内容 |
|---|---|
| 目标 | 主流程 N0~N18 可跑通 |
| 包含内容 | TaskFSM（全状态与事件、持久化、断点续跑）；Pipeline（节点串接/暂停/中止/失败重试）；Gate 四道门禁（请求/审批/驳回/超时）；HandoffController（合法性/链长≤3）；Arbitrator（五维加权仲裁）；迭代回环（≤N 轮） |
| 依赖 | S2、S5、S8、S11 |
| 验收 | 模拟任务走完 QUERYING→DONE 全状态；中途重启后断点续跑 |
| 关联文档 | 主设计 §6/§8、Agent 分册 §6/§8 |

### S13 能力实现（日志分析/沙箱/git/预检）

| 项 | 内容 |
|---|---|
| 目标 | 流程各节点的确定性能力 |
| 包含内容 | Log Analyzer（解压 zip-slip 防护/格式识别/堆栈提取/时间窗裁剪/map-reduce 摘要）；附件下载（REST 兜底/重试/校验）；File Sandbox（工作副本白名单写入/拒 .git/符号链接逃逸）；Git Service（分支/apply patch/commit/push，禁 force）；Build/Test Runner（项目配置 precheck 命令） |
| 依赖 | S5、S12 |
| 验收 | 样例日志产出结构化证据；沙箱拒绝越界写入 |
| 关联文档 | 主设计 §8 N3~N11、§14.2 |

### S14 Jira 业务闭环（查询/走单/克隆）

| 项 | 内容 |
|---|---|
| 目标 | 与 Jira 的全部读写闭环 |
| 包含内容 | 工单查询（search_issues + get_issue，多条件 JQL、startAt 游标增量拉取）；评论回写（只增）；走单（transitions 可达性校验 + transition + resolution/comment/fixVersion + 回查）；克隆创建 issue（create_issue 兜底）；重复链接（duplicate/relates to） |
| 依赖 | S12、S13 |
| 验收 | 真实 Jira 上走通：查单→评论→走单→回查状态一致 |
| 关联文档 | 主设计 §8 N1/N2/N14~N17、§9.2、§13 |

---

## 7. 阶段 6：UI 壳

### S15 UI 壳：布局与双域搜索

| 项 | 内容 |
|---|---|
| 目标 | 全局骨架与搜索可用 |
| 包含内容 | AppLayout（顶栏/左导航/主区域/通知）；GlobalSearch（本地 FTS5 即时搜 + Jira 简单/高级 JQL 两种模式、结果合并去重、导入本地）；MCP 状态灯；任务队列角标 |
| 依赖 | S0、S1、S2 |
| 验收 | 双域搜索分别出结果且同 key 合并 |
| 关联文档 | UI 分册 §2~§4 |

### S16 工单列表/详情与多条件筛选

| 项 | 内容 |
|---|---|
| 目标 | 列表到详情的主干交互 |
| 包含内容 | 列表（双徽标/分组/批量/状态驱动按钮）；多条件筛选面板（时间段/人名/邮箱/项目/多状态动态增加、AND-OR、行级 reset、chip、保存/导出备份/导入、JQL 双向同步）；增量拉取游标管理与进度展示；详情页（字段/附件下载——默认 Download 目录按单号命名、任务卡/时间线缩略） |
| 依赖 | S15、S14 |
| 验收 | 3 条件 AND 过滤正确；二次拉取接上次游标 |
| 关联文档 | UI 分册 §5/§6 |

---

## 8. 阶段 7：流程可视化

### S17 流程可视化与审批门禁

| 项 | 内容 |
|---|---|
| 目标 | 「开始 → 走单」全程可视化可操作 |
| 包含内容 | PipelineStepper（18 节点 4 阶段/七态图标）；EventStream 实时记录流（来源徽标/筛选/自动滚动/导出）；NodeDetailPanel（输入输出/耗时/审计/证据跳转）；审批弹窗 G1~G4（diff 双栏/commit 编辑/推送清单/走单表单）；状态双徽标与同步（IPC 推送 + Jira 刷新 + 冲突提示）；状态时间线；审计抽屉 |
| 依赖 | S12、S15 |
| 验收 | 一单从开始到走单全流程可视化，每步可回溯 |
| 关联文档 | UI 分册 §7~§9、主设计 §14.1 |

---

## 9. 阶段 8：Skill 机制

### S18 Skill 机制与管理页

| 项 | 内容 |
|---|---|
| 目标 | 提交与走单行为动态可配置 |
| 包含内容 | SkillStore（内置/用户级/项目级三级覆盖、热加载）；渲染引擎（变量注入→prompt→rules 确定性校验，失败重试 1 次）；内置 skill：commit.conventional 与 transition.default；Skill 管理页（列表/创建含测试渲染/导入导出冲突处理/删除二次确认/内置软删除可恢复/设默认）；CLI skill import/export/list |
| 依赖 | S12、S14 |
| 验收 | 切换 commit skill 后提交格式变化；内置 skill 删除后一键恢复 |
| 关联文档 | 主设计 §12.4/§13.2、UI 分册 §10 |

---

## 10. 阶段 9：扩展能力

### S19 报告导出

| 项 | 内容 |
|---|---|
| 目标 | 分析报告落盘分享 |
| 包含内容 | 报告模板渲染（Markdown/HTML 自包含）；导出对话框（格式单选、文件名默认 JIRA-KEY 可手动改、默认路径可另存为）；流程页与总结页入口；CLI report export；导出审计 |
| 依赖 | S17 |
| 验收 | 一键导出 md 与 html 各一份，文件名正确 |
| 关联文档 | 主设计 D12/§8 N18、UI 分册 §7.5 |

### S20 重复问题查找与 Jira 克隆

| 项 | 内容 |
|---|---|
| 目标 | 重复问题识别与整理 |
| 包含内容 | 特征抽取（标题/中间描述/问题原因或解决步骤 + 堆栈错误码向量化）；跨项目跨版本召回；LLM 逐对判定（重复/相关/无关 + 差异点）；重复组聚类 UI；人工确认（写 duplicate 链接/标记无关负反馈/克隆）；Jira 克隆创建新单（预填可编辑 + 可选关联） |
| 依赖 | S8、S10、S16 |
| 验收 | 相似 bug 正确分组并支持克隆 |
| 关联文档 | 主设计 D13、UI 分册 §5.3 |

---

## 11. 阶段 10：质量与发布

### S21 测试与质量

| 项 | 内容 |
|---|---|
| 目标 | 质量门禁 |
| 包含内容 | 目标：单元测试（FSM 全路径/路由与规则引擎/脱敏/筛选编译）、集成测试（MCP mock、流程 dry-run、Jira mock）、Electron UI + 真实依赖 E2E、安全核对与性能验证。当前 `e2e-main-path.test.ts` 属于 handler 级 mock 集成测试，不作为真实 E2E 完成证据 |
| 依赖 | S14、S17、S18 |
| 验收 | 核心路径覆盖率 ≥ 80%；安全清单逐项通过 |
| 关联文档 | 主设计 §14/§15、日志分册 §8 |

### S22 打包与发布

| 项 | 内容 |
|---|---|
| 目标 | 分发可用 |
| 包含内容 | electron-builder 安装包（dmg/exe）；npm 发布与 npx 即用；CLI 兼容矩阵；崩溃诊断包联调（support bundle）；版本与升级策略；文档与 README 同步更新 |
| 依赖 | S21 |
| 验收 | 干净机器上 npm i -g 后跑通 M1~M5 验收项 |
| 关联文档 | 主设计 §16、日志分册 §9 |

---

## 12. 里程碑对齐

| 里程碑 | 覆盖步骤 | 目标总验收 | 当前状态 |
|---|---|---|---|
| M1 地基 | S0~S6 | 能查单、能下附件、MCP 可管理、全程审计与日志 | 基础实现；外部环境未全量验证 |
| M2 分析 | S7~S11 | 单号 → 报告 + 嫌疑点（路由准确） | 模块基线已具备；运行器路由/定位/方案仍含 dev 占位 |
| M3 修复闭环 | S12~S17 | 单号 → 人工确认 → 代码进远端 | FSM/审批骨架已具备；patch/commit/push 真实执行未闭环 |
| M4 走单闭环 | S14 走单 + S18 + S21 部分 | 全链路走通真实工单 | handler 级 mock 集成路径通过；真实工单 E2E 未验收 |
| M5 规模化 | S19~S22 | 团队日常使用（报告/重复/发布） | 部分实现；队列锁、生产门禁与团队规模化未验收 |

---

## 13. 模块划分与阶段门禁

### 13.1 模块化划分（每个独立功能一个 module）

- 工程形态：pnpm workspace 的 packages/*，每个 module 独立 package.json / tsconfig / README / 测试 / 契约引用。
- 依赖规则：分层单向依赖 **shared → core → domain → app**；禁止跨层上跳与循环依赖；模块接口变更 = 契约变更，必须走 ADR。
- 跨模块通信只走契约：IPC envelope（app↔core）、Toolbox 只读面（agent→能力）、Agent SPI（内核↔Agent）、配置 Schema；模块内部实现自由。

| 模块（package） | 层 | 对应步骤 | 依赖 |
|---|---|---|---|
| shared-ipc | shared | S0 | — |
| shared-telemetry（logger/trace/redactor） | shared | S3 | shared-ipc |
| core-config（配置+vault） | core | S1 | shared-telemetry |
| core-storage（SQLite/审计/FTS） | core | S2 | shared-telemetry |
| mcp-client | domain | S4~S5 | core-config、shared-telemetry |
| jira-client（REST 兜底） | domain | S5、S14 | core-config、shared-telemetry |
| source-index | domain | S7~S8 | core-config、shared-telemetry |
| llm-client（多 Provider） | domain | S10 | core-config、shared-telemetry |
| agent-runtime（SPI/registry/router/orchestrator） | domain | S9、S11、S12 | llm-client、source-index |
| 内置 Agent（当前位于 agent-runtime，未拆独立 package） | domain | S11 | agent-runtime |
| task-core（FSM/pipeline/gate；queue/scheduler 为 planned） | domain | S12 | core-storage、agent-runtime、mcp-client、jira-client |
| skill-engine（渲染/校验） | domain | S18 | core-config、shared-telemetry |
| report-engine（md/html 导出） | domain | S19 | core-storage、shared-telemetry |
| duplicate-detector（重复问题召回/判定） | domain | S20 | shared-telemetry |
| app-main（Electron 主进程/CLI 宿主） | app | S0、S22 | 全部 domain |
| app-ui（renderer，React） | app | S15~S17 | app-main（经 IPC 契约） |

### 13.2 阶段门禁（验证通过才进入下一阶段）

每个 S 步骤 = 一个阶段，完成以 **Definition of Done（DoD）检查表** 全绿为准：

| # | DoD 检查项 | 依据 |
|---|---|---|
| 1 | 代码实现覆盖步骤「包含内容」清单 | 本计划对应步骤 |
| 2 | 对应单元用例全绿（U-*） | test-case-catalog §2 |
| 3 | 契约测试全绿（不破坏已冻结契约） | P0 契约文档 |
| 4 | lint / typecheck 全绿 | coding-conventions §1 |
| 5 | 审计与日志约定抽查通过 | coding-conventions §6 |
| 6 | 关联文档无冲突（同步更新） | 步骤「关联文档」 |
| 7 | commit 符合规范（feat: 完成 Sx 或 docs:） | coding-conventions §7 |

- **门禁执行**：每阶段末跑 DoD 检查 + 本步骤「验收标准」逐条核对；不通过 → 回本阶段修复，**不带病进入下一阶段**。
- **里程碑门禁**：M1~M5 额外跑对应集成/E2E 套件与评测/性能门禁（test-case-catalog §3/§4、P2-11、P3-14）。
- **并行组规则**（§0 A/B/C 组）：组内各模块各自过门禁；组间交接需双方契约测试全绿（组验收）。
- **进度跟踪**：refinement-backlog 或项目看板按 S 步骤标注「开发中 / 已验证」，已验证步骤才进入下一阶段。

---

*文档结束。历史执行顺序为先冻结 Agent SPI、MCP 配置字段与日志字段再并行开发；当前仅建立了覆盖 S0~S22 的首轮代码基线，后续需关闭 dev 占位、planned 能力与真实环境验收差距。*
