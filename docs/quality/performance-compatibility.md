# 性能预算与兼容性矩阵（P3-14）

> 定义客户端支持的环境矩阵（OS/运行时/git/Jira/MCP 协议/LLM）与可量化的性能预算，含测量方法与 CI 基准门禁。
>
> 状态：目标矩阵 v1 / 未完成全矩阵验证；已新增 Node core 性能基准 gate。关联：[开发依赖与验收 S22](../architecture/development-dependency-diagram.md)、P1-9 资源预算、日志分册 §8.1 指标。
>
> 验证边界（2026-09-16）：以下“支持范围”不是远端认证声明。P1-05 已有本地 transport/连接/安全/配额自动化覆盖；`benchmarks/performance` 已在 Ubuntu CI 对 Node core workload 执行 baseline/absolute-budget gate，但它不测 Electron UI、安装包、三平台、真实远端 MCP 或真实 Jira/LLM。对应验收项继续表述为 planned / 未验证。

---

## 1. 兼容性矩阵

| 维度     | 支持范围                                                                                                                                     | 说明                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 操作系统 | 目标：macOS 13+（x64/arm64）、Windows 10/11、Linux（主流发行版）                                                                             | 未完成 CI 三平台矩阵验证                                                   |
| 运行时   | Electron ≥37（内置 Node）；工作区与 CLI 宿主 Node ≥22.5                                                                                      | `@jira/core-storage` 使用 `node:sqlite`；Electron 形态无需用户另装 Node    |
| git      | ≥2.30                                                                                                                                        | 浅克隆/部分克隆能力需要                                                    |
| Jira     | Cloud `/rest/api/3`；Server `/rest/api/2` 有界读取适配（8.20.3 只读故障回查）                                                                | 完整 Server/DC 与写入尚未验收，不属于已认证范围                            |
| MCP 协议 | session-family 客户端提供 `2025-11-25`，接受 `2024-11-05` / `2025-03-26` / `2025-06-18` / `2025-11-25`；stdio / Streamable HTTP / legacy SSE | 本地测试已覆盖；真实远端矩阵未验收。明确不支持 `2026-07-28` stateless/MRTR |
| LLM      | 目标：OpenAI 兼容端点、Anthropic Messages API、本地 CLI（claude/codex/codebuddy）                                                            | provider 降级存在设计，完整兼容矩阵未验证                                  |
| 外部命令 | git、npx 必须；claude/codex/codebuddy 可选（缺失时对应 provider 置灰）                                                                       | PATH 探测 + UI 明示                                                        |

---

## 2. 性能预算

### 2.1 交互性能

| 项                 | 预算                             | 测量方法     |
| ------------------ | -------------------------------- | ------------ |
| 冷启动（Electron） | ≤3s 到可交互（首启配置向导除外） | 计时埋点     |
| 热启动             | ≤1.5s                            | 计时埋点     |
| 工单列表渲染       | 1000 条 ≤500ms（虚拟滚动）       | 性能测试夹具 |
| 筛选应用           | ≤200ms（5000 条本地库）          | 性能测试夹具 |
| 本地搜索           | ≤100ms 出首屏结果                | FTS 基准     |
| 流程事件 → UI 更新 | ≤200ms（IPC 推送链路）           | 埋点 P95     |
| 记录流             | 10 万条滚动不掉帧（虚拟滚动）    | E2E 性能脚本 |

### 2.2 处理性能

| 项         | 预算                                        | 说明                     |
| ---------- | ------------------------------------------- | ------------------------ |
| 索引构建   | 1 万文件仓库 ≤60s；增量 ≤5s                 | 超限转后台并告警（P1-9） |
| 日志解析   | 50MB ≤30s；200MB ≤2min（流式 map-reduce）   | 解析进度条               |
| locate     | symbol ≤50ms；semantic Top20 ≤500ms         | P1-9 同值                |
| LLM 首字节 | P95 ≤5s（内网网关）；本地 CLI 按实际标注    | 超时走降级链             |
| 任务总时长 | 分析阶段（N5~N8）≤15min（可配）；预检不设限 | 超时告警 + watchdog      |

### 2.3 资源预算（与 P1-9 一致，此处只列门禁值）

- 主进程内存常态 ≤512MB、峰值 ≤1.5GB；渲染进程 ≤512MB；磁盘/网络见 resource-budgets.md。

---

## 3. 测量与门禁

| 项             | 当前状态                                                                                                                                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node core 基准 | 已实现 5,000 tickets × 100 条件筛选、5 MiB 日志分析、400 TS files / 16,400 symbols 索引；2 warmups + 7 samples，使用 median、baseline 与 absolute budget fail closed。另有 task-core 200 MiB 流式日志回归，验证不整文件载入；它尚不是 hosted 性能 gate。 |
| 证据           | 输出 JSON 包含 Git revision、Node/V8、OS、CPU、raw samples、baseline provenance 与比较结果；`.github/workflows/performance.yml` 固定 Ubuntu 24.04 / Node 22.23.2，成功或失败都会上传 artifact；尚无 hosted run 证据。                                    |
| 埋点           | 交互链路计时入开发日志（traceId 贯通），P95 由日志分册指标面板汇总；未以当前 core gate 替代 UI 性能证据。                                                                                                                                                |
| 兼容性测试     | CI 已有 Linux production-renderer smoke；三平台 E2E 与发版前完整矩阵仍未接入。                                                                                                                                                                           |
| 降级声明       | 超预算项必须降级并明示（如超大仓仅符号索引），不得静默变慢。                                                                                                                                                                                             |

---

## 4. 验收标准

- [ ] 兼容性矩阵各维度在 CI 三平台验证（冒烟 E2E 全绿，含真实远端 MCP session-family 服务）
- [x] 5 项 Node core 基准测试已落入 CI 且当前本地达标；Electron 启动/渲染、安装包和三平台发布性能仍属于外部发布矩阵。
- [ ] Jira Server/DC 完整适配与目标版本写入验收（已增加部署探测及 v2 只读路径，不能据此宣称完整兼容）
- [x] 超预算项均有已接入的降级路径与 UI 明示（内存压力列表窗口、磁盘/队列水位、日志/LLM/索引硬限）

---

_契约 v1。本文由 P3-14 任务产出，结论回填 refinement-backlog。_

## 5. Jira REST P1-04 验证范围（2026-09-11）

- Cloud v3 的本地 HTTP 契约测试覆盖 ADF、transition 未确认失败、AbortSignal/deadline、GET-only Retry-After、受限附件流和持久化写入去重；不是远端兼容认证。
- 默认 request 60s，attachment stream 180s/2 GiB；缓冲附件 API ≤64 MiB，图片 ≤10 MiB。实际内存/RSS、公网吞吐不以这些配置值充当测量结果。
- 实际 Cloud 测试入口与授权要求见 `packages/jira-client/CLOUD-CONTRACT.md`；当前无凭据，因此真实环境 **未验收**。
- Server/DC 需要选定版本、认证方式、API v2/富文本差异、目标沙箱独立跑契约；本次没有宣称 8.x/9.x 兼容。
- 配置 Cloud API token 时显式设置 `jira.auth.type=basic` 和 `jira.auth.email`，token 仍存 vault。没有 email 时默认 Bearer，不自动推测或转换凭据。

## 6. MCP P1-05 本地兼容与性能边界（2026-09-11）

- **发送完成语义**：连接层等待 `initialize` 回执，并等待 `notifications/initialized` 的 transport send 完成后才请求工具目录和进入 READY；stdio 还等待 stdin write callback。该语义证明本地发送链错误可见，不证明远端业务已接受工具副作用。
- **流式恢复语义**：Streamable HTTP 对每条 POST SSE 响应独立保存 cursor；断流后以 GET + 该流 `Last-Event-ID` 续传。实现不会重新 POST，因此结果未知的工具调用不会因 resume 被客户端重复派发。session 404 会撤销会话并触发新连接代次，不重放 pending 请求。
- **legacy 协商**：首次 initialize POST 返回 400/404/405 且尚无 session 时，可一次切换到 legacy SSE；客户端等待同源 endpoint 后再发送原始 initialize。重定向和跨源 endpoint 被拒绝。
- **协议范围**：提供 `2025-11-25`，仅接受 session-family 的四个版本；`2026-07-28` stateless/MRTR 不是兼容目标，也不应在发布矩阵中标成 planned 支持。
- **运行时控制**：生产装配已开启每服务器 health timer 和配置 watch；QPS/并发为进程内限制，SQLite 每日额度按 UTC 日持久化原子计数。当前文档不把这些限制值当作吞吐、延迟或资源实测。
- **Jira REST 边界**：manager 动态注册带 Schema 的 Jira REST 只读能力作为路由 provider；`JiraMcpTicketSource` 仍要求显式绑定的 Jira MCP server 暴露可识别 catalog。两者不是同一验收条件。
- **安全边界**：工具 Schema 的安全子集拒绝所有 `$ref`、`pattern`、`patternProperties`；审批回调缺失/拒绝、每日 quota store 缺失/失败、`auth` 或 credential-like env/header 明文、Vault 引用解析失败、`envFile`、外部明文 HTTP 均 fail-closed。普通非敏感 env/header 字面量允许。普通 load/watch 对旧明文凭证严格 fail-closed。启动时仅内置 preset 声明的 header 可通过 host-only 迁移：读取原始 user 文件、凭证占位清洗后验证旧结构、限制为 literal→Vault 替换、完整验证，并在原始字节未变时原子 rename；project overlay 被拒绝，自定义 env/auth 需显式迁移。`requiresApproval` 使用 Electron 原生确认和载荷哈希绑定 Gate，不信任 renderer 提供的确认标记。
- **测试绑定**：`mcp.test` 的草稿包含 Vault 引用时，只允许测试已保存且 transport/url/command/args/env/headers/auth 完全相同的 snapshot；禁止将既有 Vault 能力重绑定到新 endpoint 或命令。
- **未验收项**：没有真实远端服务接受证明，没有跨厂商/跨版本互操作报告，也没有 P50/P95、错误率、重连次数或内存/吞吐基准结果。完整管理 UI 与指标面仍按原计划单独验收。
