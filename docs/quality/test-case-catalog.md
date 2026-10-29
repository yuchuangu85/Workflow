# 测试用例清单（P3-13，S21 质量验收）

> 四层测试：单元（FSM/路由/规则引擎/脱敏/筛选编译/Skill 渲染/队列/调度器）、集成（本地 MCP/Jira/Git fixture、LLM mock）、E2E（主路径 + 异常）、AI 评测（P2-11，独立运行）。每类列关键用例、前置 mock、预期结果。
>
> 状态：单元/集成用例已实现并持续回归；完整业务 E2E 仍待发布验收　关联：[开发依赖与验收 S21](../architecture/development-dependency-diagram.md)、主设计 §6/§8/§15、P1-6/7/8、P2-11
>
> 实现校准（2026-09-17）：仓库以 Vitest 为主，已有本地 MCP stdio、Jira WireMock-equivalent 与 Git fixture，并新增 Playwright `_electron` production-renderer smoke。该 smoke 从构建目录启动 `file://` Electron，验证 built renderer、`protocol.version` preload IPC、主导航和设置页；它不等价于主流程 E2E、安装包升级、三平台验收或真实远端协议认证。案例清理另有 storage / main-process / Settings 三层定向回归：备份取消或失败不创建 plan、digest 漂移拒绝删除、`builtin` / active 受保护、renderer 仅显示候选 ID 与状态；生命周期存储摘要也验证 totals/decision 聚合及 renderer 不接收资源 ID、metadata 或路径；attachments / tickets / audit / preferences inventory-only adapter 另覆盖 logical/filesystem byte basis、写入失效缓存与批次间漂移重算、同大小/同 mtime 内容变化 generation、root/file symlink 拒绝、生产 IPC 装配及无参 `storageSummary` 时间默认值。应用托管 diagnostics / repository-clones / 默认 reports root 清理覆盖 opaque handle、绑定 generation fingerprint / root identity 的 exact inventory digest、重复/畸形确认载荷拒绝、确认前备份、同大小 generation drift 与符号链接根拒绝，以及审计路径脱敏；用户配置的外部 reports root 不进入清理 inventory，默认报告候选只显示受管目录树的最近更新日期与体积，并有“不是可重建缓存”的专门确认提示；主进程从 fresh preview 生成无路径 aggregate 并要求原生授权。source-index 另覆盖单仓共享 snapshot clear、跨仓保留、重启后不复活、未知仓库拒绝和 clear/build 串行；真实 Codex/Claude provider E2E 只会在专用 opt-in 开关与专用凭据同时提供时运行，默认跳过。

---

## 1. 测试分层与运行位置

| 层      | 框架                   | 运行                       | 前置 mock / 当前边界                                                                                                                                                                      |
| ------- | ---------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单元    | vitest                 | 每次提交 CI                | 无（纯函数）。                                                                                                                                                                            |
| 集成    | vitest + 本地 fixture  | 当前按 package 测试执行    | MCP stdio fixture 覆盖协商、分段/畸形响应、429、crash/restart；Jira fixture 覆盖顺序响应、429、畸形 JSON、断流和 same-port restart；Git fixture 覆盖 clone、commit、hook/push rejection。 |
| E2E     | Playwright `_electron` | CI Linux/Xvfb；本地可运行  | 构建目录的 `file://` renderer smoke：首窗口、`mxBridge`、主导航、设置页、临时项目配置指纹审批、生命周期 IPC、Skill 创建/渲染/删除/恢复；审批/任务主路径、安装包和三平台完整场景仍 planned。                                                                                           |
| AI 评测 | eval CLI + fixture     | 当前 CI 的 evaluation gate | 确定性 builtin fixture；不代表真实 provider 评测。                                                                                                                                        |

---

## 2. 单元用例（按模块）

### 2.1 TaskFSM（主设计 §6）

| #        | 用例                                     | 预期                 |
| -------- | ---------------------------------------- | -------------------- |
| U-FSM-01 | QUERYING→…→DONE 主路径                   | 全迁移合法           |
| U-FSM-02 | 各失败分支（附件失败/预检失败/走单失败） | 进入 FAILED/回退节点 |
| U-FSM-03 | REVIEWING 驳回 → 回 N6                   | 状态回退且证据保留   |
| U-FSM-04 | 非法迁移（如 PUSHED→FIXED）              | 拒绝 + E_TASK_STATE  |
| U-FSM-05 | PAUSED/ABORTED 迁移（P1-7）              | 全组合合法           |
| U-FSM-06 | 断点恢复：序列化→反序列化→续跑           | 状态与黑板一致       |

### 2.2 Router（Agent 分册 §5）

| #       | 用例                         | 预期                      |
| ------- | ---------------------------- | ------------------------- |
| U-RT-01 | L1 规则命中唯一 Agent        | 直接路由 source=l1        |
| U-RT-02 | L1 偏好记忆加权              | 改派偏好优先              |
| U-RT-03 | L2 JSON 非法/含目录外 id     | 重试 1 次后回退 General   |
| U-RT-04 | 低置信多候选                 | parallel 并列 + 触发仲裁  |
| U-RT-05 | ToolRouter 裸名歧义/priority | AmbiguousToolError / 直连 |
| U-RT-06 | 降级链（mcp→rest）与熔断跳过 | fallbackUsed 记录正确     |

### 2.3 确定性组件

| #       | 用例                                                       | 预期                    |
| ------- | ---------------------------------------------------------- | ----------------------- |
| U-DT-01 | Redactor：PAT/token/headers/vault 条目/手机号              | 全部脱敏                |
| U-DT-02 | 筛选条件 → JQL/SQL 编译（AND/OR、时间段、多状态）          | 语法正确 + 非法字段拒绝 |
| U-DT-03 | Skill 渲染：变量注入/未知变量空+告警/{{}}与$等价/数组 join | 符合 P0-5 规则          |
| U-DT-04 | Skill rules 校验（pattern/required/in）                    | 失败重试 1 次后交人工   |
| U-DT-05 | 报告模板渲染 md/html + 默认文件名                          | 文件名 <KEY> 可改       |

### 2.4 队列/锁/调度（P1-6/7/8）

| #      | 用例                                   | 预期               |
| ------ | -------------------------------------- | ------------------ |
| U-Q-01 | 并发上限 3、第 4 个 QUEUED、结束后放行 | 调度正确           |
| U-Q-02 | 同 key 重复入队                        | E_CONFLICT 拒绝    |
| U-Q-03 | 置顶/移除/暂停/恢复                    | 队列序正确 + 审计  |
| U-Q-04 | 同仓写锁互斥 → WAITING_LOCK → 补位     | 锁按申请序         |
| U-Q-05 | 任务中止释放锁/槽                      | 无泄漏             |
| U-Q-06 | 调度器不重叠/失败退避/catch-up         | 跳过计数与补跑正确 |
| U-Q-07 | 队列与锁重启恢复                       | RUNNING 续跑占槽   |

---

## 3. 集成用例目标（MCP mock / Jira WireMock / git fixture / LLM mock）

| #            | 场景                                        | 前置              | 预期                            |
| ------------ | ------------------------------------------- | ----------------- | ------------------------------- |
| I-MCP-01     | stdio 服务器崩溃自动重启恢复                | MCP mock 随机退出 | 重启→READY，期间调用降级 REST   |
| I-MCP-02     | list_tools 同 namespace 冲突                | 双 mock 同名工具  | 冲突报告，其余正常              |
| I-MCP-03     | 连续失败熔断→半开→恢复                      | mock 可控失败     | OPEN 拒绝→HALF_OPEN 探测→CLOSED |
| I-MCP-04     | 凭证 vault 缺失                             | 无 PAT            | AUTH_ERROR + 引导               |
| I-JIRA-01    | transition 409 冲突                         | wiremock          | 重新拉 transitions 重试         |
| I-JIRA-02    | 429 + Retry-After                           | wiremock          | 退避重试 ≤3 次                  |
| I-JIRA-03    | 附件下载 2GB 硬拒 / zip 炸弹                | 大文件 fixture    | 拒绝 + 提示（P1-9）             |
| I-GIT-01     | patch 上下文漂移                            | git fixture 预改  | 回方案态重新生成                |
| I-GIT-02     | commit hook 拒绝 / push 被拒                | fixture hook      | 展示 hook 输出，转人工          |
| I-LLM-01     | LLM 超时/重试/降级 provider                 | LLM mock          | 退避重试→降级链→记录用量        |
| I-SANDBOX-01 | 越界写入（工作副本外/.git 内/符号链接逃逸） | 临时目录          | 全部拒绝（P1 安全）             |

---

## 4. E2E 场景（Playwright，planned）

| #      | 场景                  | 步骤                                                          | 预期                    |
| ------ | --------------------- | ------------------------------------------------------------- | ----------------------- |
| E2E-01 | 主路径全流程          | 双域搜索→选定→开始→流程可视化→G1 批准→G2/G3 确认→验证→G4 走单 | DONE + 状态时间线完整   |
| E2E-02 | 多条件筛选 + 增量拉取 | 3 条件 AND → 拉取 → 二次拉取续游标                            | 列表正确、进度显示      |
| E2E-03 | 驳回重分析            | G1 驳回附意见                                                 | 回 N6 且意见注入可见    |
| E2E-04 | 中止与清理            | 分析中中止                                                    | ABORTED + 清理清单审计  |
| E2E-05 | 报告导出              | 完成页导出 md/html                                            | 两种格式文件 + 命名正确 |
| E2E-06 | 重复问题查找与克隆    | 按单号查找→确认→克隆                                          | 重复组展示 + 新单创建   |
| E2E-07 | Skill 管理            | 创建→测试渲染→删除内置→恢复                                   | 全操作生效              |
| E2E-08 | 断点续跑              | 流程中途杀客户端重启                                          | 节点状态与记录流恢复    |

当前新增的 `packages/app-main/e2e/electron-smoke.ts` 是独立的 build-tree smoke，不是上表的任一完整业务场景：它不设 `MX_WEB_URL`，经 Playwright `_electron` 启动 `packages/app-main/dist/main.js`，在临时 `HOME` / `MX_AGENT_HOME` 中验证 production `file://` renderer、`window.mxBridge` 的 `protocol.version` roundtrip、主导航和“设置”导航，最后关闭应用并删除测试拥有的临时目录。CI 使用 Linux 的 `xvfb-run` 运行该脚本。

案例治理的定向回归位于 `packages/core-storage/test/case-lifecycle.test.ts`、`packages/app-main/test/case-{cleanup-handlers,library-metrics-handlers,library-backup-drill}.test.ts`、`packages/app-ui/test/SettingsPage-case-{cleanup,library}.test.tsx` 与 `scripts/case-library-backup-drill.ts`：覆盖 aggregate-only 指标闭区间、IPC 字段投影、迟到响应隔离、隔离 export/import 的完整案例字段、manifest、敏感 DB 声明、supported-import-surface、碰撞保留、no-follow source snapshot、SQLite/journal/fsync/commit-marker rollback 与中断恢复、幂等及负向隐私验证，以及 durable cleanup plan、backup gate、exact inventory digest、取消/重复确认、`builtin` / active 保护和 renderer 隐私边界。drill 明确标记 production qualification 未执行。应用托管数据清理的回归位于 `packages/app-main/test/data-lifecycle-runtime.test.ts`、`packages/app-main/test/data-lifecycle-report-root-registration.test.ts` 与同一 Settings 测试：仅 diagnostics / repository-clones / 默认 reports root 可见，确认使用 opaque handle + digest；默认报告候选只显示受管目录树的最近更新日期与体积，确认提示其不是可重建缓存；生产 IPC wiring 验证用户配置的外部 reports root 不会进入 inventory，并验证主进程以 fresh preview 的无路径 aggregate 请求原生授权。同大小的内部文件变化、符号链接根和路径逃逸均会拒删，生命周期审计不含绝对路径。`packages/core-storage/test/lifecycle-inventory.test.ts` 与 `packages/app-main/test/data-lifecycle-aggregate-{adapters,registration}.test.ts` 覆盖 tickets / audit 的分批异步 aggregate 与缓存失效、preferences allowlist 普通文件及内容哈希 generation、跨 IPC 隐私和所有 inventory-only owner 的 selected/all 零副作用 fail-closed。`packages/source-index/test/generation.test.ts`、`packages/app-main/test/{data-lifecycle-source-index,source-index-handlers,source-index-registration}.test.ts` 与 Settings 回归覆盖 source-index：expected generation CAS 位于串行 clear 临界区、generation 删除与 operation tombstone 同 snapshot 原子发布、durable receipt/claim 可恢复 post-clear journal 失败、source-only 免备份、mixed plan 仅备份文件资源、大小未知不宣称释放空间，并保留直接 `index.clear`、源码目录、配置和 clone。

---

## 5. 测试数据与 fixtures

| 项               | 内容                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 合成日志集       | 7 域各 5 份特征日志（与 P2-11 L1 评测集共用）。                                                                         |
| 小源码仓 fixture | `test-fixtures/git` 可创建临时 repo、bare remote、clone、commit 与 hook/push rejection。                                |
| Jira fixture     | `test-fixtures/jira` 是无额外依赖的 WireMock-equivalent：路由、顺序响应、429、畸形 JSON、chunk、断流与同端口重启。      |
| MCP fixture      | `test-fixtures/mcp` 提供 stdio stub：协议版本、tool catalog、partial 输出、畸形 JSON、429、crash/restart 与持久 state。 |
| LLM mock         | 确定性回复 + 延迟/失败注入；真实 Codex/Claude E2E 必须显式 opt-in 并提供独立凭据。                                      |

---

## 6. 覆盖率与门禁

| 项         | 门禁                                               |
| ---------- | -------------------------------------------------- |
| 单元覆盖率 | 整体 ≥80%；FSM/路由/脱敏/Skill 渲染 **100%**       |
| 集成       | 全绿方可合并                                       |
| E2E        | 冒烟 3 条（E2E-01/03/04）每次提交；全量 8 条发版前 |
| AI 评测    | 按 P2-11 阈值 CI 门禁                              |

---

## 7. 验收标准

- [x] 2.1~2.4 四组单元用例（24 条）全部落代码并绿（workspace 全量测试与覆盖率门禁通过）
- [x] 集成用例（11 条）全部落代码并绿（MCP/Jira/Git/LLM/Sandbox fixture 回归通过）
- [ ] E2E用例（8 条）均落 Playwright 脚本；当前只完成 production-renderer smoke 并接入 Linux CI。
- [x] 本地 MCP/Jira/Git fixture 与 LLM mock 基础设施已覆盖；真实远端/Provider fixture 仍需独立授权。
- [x] 覆盖率门禁接入 CI（`.github/workflows/ci.yml` 执行 workspace `test:coverage`）

---

_契约 v1。本文由 P3-13 任务产出，结论回填 refinement-backlog。_
