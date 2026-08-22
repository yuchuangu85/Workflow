# ADR 决策日志与待评审项汇总（持续-19）

> 汇总全部设计文档末尾的待评审项，并建立 ADR（Architecture Decision Record）决策日志：已确认决策归档，待确认项登记为 proposed 待评审。决策后回写对应文档正文。
>
> 状态：v1　关联：全部设计文档末尾「待评审项」段落

---

## 1. ADR 规范

| 项 | 规则 |
|---|---|
| 编号 | ADR-NNN 三位递增 |
| 格式 | 标题 / 状态 / 日期 / 背景 / 决策 / 理由 / 影响 / 关联文档 |
| 状态机 | proposed → accepted → superseded（被新决策取代时标注取代者） |
| 存放 | 本文件起步；超过 50 篇后拆分为 docs/adr/ 独立文件 |
| 回写 | 决策 accepted 后，更新对应文档「待评审项」为「已决策见 ADR-NNN」 |

---

## 2. 已确认决策归档（accepted）

| 编号 | 标题 | 决策 | 关联文档 |
|---|---|---|---|
| ADR-001 | MCP 配置三渠道同源 | UI/CLI/文件三渠道落同一 ConfigStore，保存即热加载 | MCP 分册 §3.5 |
| ADR-002 | 配置 Schema 严格度 | additionalProperties 一律 false，扩展必须升 version | config-schema-spec §1 |
| ADR-003 | 配置文件组织 | 保持现状：config.json 内嵌 llm/repositories + mcp-servers.json 独立 + skill manifest 独立 | config-schema-spec §1 |
| ADR-004 | Skill 未知变量策略 | 渲染为空 + 告警，测试渲染标红 | skill-variable-catalog §1 |
| ADR-005 | 队列并发与顺序 | 并发上限 3（可调 1~5）；FIFO + 手动置顶 | task-queue-concurrency §3 |
| ADR-006 | Toolbox 扩展 | 纳入 memory.caseSearch；提供 jira.search（JQL 白名单） | toolbox-tools-spec §6 |
| ADR-007 | 案例库治理默认 | 内置种子案例；过期案例降权不删除 | case-library-governance §2/§5 |
| ADR-008 | LLM 合规开关 | 官方 API 直连默认关闭需显式同意；内网/本地默认可用 | 主设计 §10.4 |
| ADR-009 | 报告命名默认 | 文件名默认 <JIRA-KEY>，可手动修改（时间戳后缀待定，见 §3 待评审） | 主设计 D12 |
| ADR-010 | 客户端首发形态 | Electron 首发 + 三形态（桌面/CLI/Web）同构骨架 | 主设计 D1、development-plan S0 |
| ADR-011 | 中止后未提交改动 | 保留现场（分支与改动原样保留，提供手动清理按钮），不自动 reset | task-pause-abort-resume §4.1 |
| ADR-012 | ABORTED 后恢复 | 不可恢复；ABORTED 为终态，继续须「重新开始」建新任务 | task-pause-abort-resume §4 |
| ADR-013 | MCP 默认策略 | 新服务器 inspect 强制（工具默认禁用）；bareToolResolution=priority | MCP 分册 §3.2/§6 |
| ADR-014 | 日志下载目录 | 默认系统 Download 文件夹（~/Downloads），以 Jira 单号为子目录命名；设置界面可指定路径 | 主设计 §8 N4、config-schema workspace.downloads.root |

---

## 3. 待评审项汇总（proposed）

### 3.1 主设计（jira-agent-client-design.md）

| 项 | 内容 | 推荐方案 |
|---|---|---|
| ~~D1 客户端形态~~ | **已决策 ADR-010**：Electron 首发 + 三形态同构 | — |
| D4 LLM Provider 默认 | 默认 provider 选择 | 内网网关 gw-internal |
| D4 外发开关默认 | allowExternalApi 默认值 | false（已按 ADR-008） |
| commit 模板规范 | 团队统一模板细节（footer/coauthor） | 按团队规范补 |
| transition 目标状态与字段要求 | 走单默认目标与必填字段 | 按 Jira 工作流实测补 |
| 报告命名规则 | 单号+时间戳 vs 仅单号 | 仅单号（重复导出覆盖提示） |

### 3.2 MCP 分册

| 项 | 内容 | 推荐方案 |
|---|---|---|
| ~~inspect 是否强制~~ | **已决策 ADR-013**：强制 | — |
| ~~bareToolResolution 默认~~ | **已决策 ADR-013**：priority | — |
| SSE 支持 | 是否随 MCP 协议 v2 下线 | 保留至生态迁移完成 |

### 3.3 UI 分册

| 项 | 内容 | 推荐方案 |
|---|---|---|
| 列表默认分组与排序 | 默认视图 | 分组「我的待办」+ 更新时间倒序 |
| Jira 状态刷新频率 | 定时刷新默认值 | 5min（已有默认，确认即可） |
| 流程页三栏可收起 | 记录流/详情面板布局 | 可收起，默认全开 |
| 明暗主题首期 | 首期是否支持 | 跟随系统 + 手动切换 |

### 3.4 Agent 分册

| 项 | 内容 | 推荐方案 |
|---|---|---|
| L1/L2 阈值默认 | 命中差阈值与置信度阈值 | L1 差 ≥0.2、L2 ≥0.7 |
| 并行 Agent 上限 | 默认值 | 3 |
| handoff 链长上限 | 默认值 | 3 |
| 仲裁权重可配 | 五维权重是否按项目可配 | 默认固定，v1.1 可配 |

### 3.5 日志分册

| 项 | 内容 | 推荐方案 |
|---|---|---|
| 生产默认级别 | renderer 是否升 info | 保持 warn |
| 保留期与容量默认 | 7 天/500MB | 确认即可 |
| 远程上报端点规范 | 内网端点格式与鉴权 | 按公司日志平台定 |
| LLM 摘要长度默认 | 截断长度 | 500 字符 |

### 3.6 运行时语义（P1-7 已确认：ADR-011 / ADR-012）

| 项 | 内容 | 推荐方案 |
|---|---|---|
| ~~中止后未提交改动~~ | **已决策 ADR-011**：保留现场 | — |
| ~~ABORTED 后恢复~~ | **已决策 ADR-012**：不可恢复 | — |

---

## 4. 决策流程

```mermaid
flowchart LR
    A["待评审项（本表 §3）"] --> B["评审会逐项决策"]
    B --> C["写 ADR（proposed→accepted）"]
    C --> D["回写对应文档正文"]
    D --> E["backlog 勾选关闭"]
```

---

## 5. 决策触发日历（开发步骤映射）

> 每项待评审 → 最迟决策时机（development-plan 步骤）。开发到对应步骤时照表触发决策，不阻塞、不遗漏。

### 5.1 第一档：开工前必须定（避免返工）

| 待评审项 | 影响步骤 | 推荐方案 |
|---|---|---|
| ✅ D1 客户端形态（ADR-010） | S0（骨架） | Electron 首发 + 三形态同构 |
| ✅ P1-7 中止保留现场 / ABORTED 不可恢复（ADR-011/012） | S12（FSM） | 保留现场 + 不可恢复 |
| ✅ MCP inspect 强制（ADR-013） | S5（PolicyEngine） | 强制 |
| ✅ bareToolResolution 默认（ADR-013） | S5（ToolRouter） | priority |

### 5.2 第二档：里程碑前触发（不阻塞）

| 待评审项 | 最迟决策时机 | 推荐方案 |
|---|---|---|
| D4 LLM Provider 默认 | **S10 前** | 内网网关 gw-internal |
| L1/L2 阈值默认 | **S11 前**（先用 0.2/0.7，S21 评测调参） | 差 ≥0.2 / 置信 ≥0.7 |
| 并行 Agent 上限 / handoff 链长上限 | **S11 前**（默认 3/3） | 3 / 3 |
| 仲裁权重可配 | **S12 前**（默认固定） | v1.1 可配 |
| transition 目标状态与字段要求 | **S14 前**（接真实 Jira 工作流实测） | 实测后定 |
| commit 模板规范细节 | **S18 前** | 团队规范补齐 |
| UI 默认分组排序 / 刷新频率 / 三栏可收起 / 明暗主题 | **S15~S17 前** | 我的待办+时间倒序 / 5min / 可收起默认全开 / 跟随系统 |
| 生产默认级别 / 保留期容量 / LLM 摘要长度 | **S3/S7 前**（默认值开工即可） | warn / 7天500MB / 500 字符 |
| 远程上报端点规范 | **S22 前** | 按公司日志平台定 |
| 报告命名规则 | **S19 前** | 仅单号（重复导出覆盖提示） |
| SSE 支持去留 | **S4 前**（低成本，随 MCP 适配器实现一起定） | 保留至生态迁移完成 |
| D4 外发开关默认 | **S10 前** | false（已按 ADR-008） |

### 5.3 第三档：安全缺口（不阻塞主线）

| 缺口 | 时机 | 说明 |
|---|---|---|
| S-1 项目级配置首次确认 | **随 S1 实现** | 改动小，与配置加载一起做 |
| S-2 注入测试入评测集 | **随 S21** | 与评测集建设同批 |
| S-3 诊断包上传加密 / S-4 出网审计 / S-5 CSP 加固 / S-6 签名校验 | **v1.1** | 排期另立 |

---

## 6. 验收标准

- [ ] 全部文档末尾待评审项在本表 §3 有登记（无遗漏）
- [ ] 14 篇已确认决策归档为 accepted
- [ ] 每项待评审附推荐方案
- [ ] 决策触发日历（§5）覆盖全部待评审项与安全缺口
- [ ] 决策后回写文档流程可执行


---

*v1。本文由持续-19 任务产出，结论回填 refinement-backlog。*

