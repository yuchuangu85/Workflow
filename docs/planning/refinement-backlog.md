# 待细化与补充清单（Refinement Backlog）

> 对 docs/ 全部文档的设计与实现缺口进行跟踪。优先级沿用 P0~P3；工程管理项贯穿始终。
>
> **复选框语义**：本文件原有 `[x]` 仅表示“对应设计文档已产出”，不表示代码已经实现或验收通过。代码实现和验证状态以对应文档的“当前实现状态”以及自动化测试证据为准。

---

## P0 接口契约层（开发前必须补齐）

- [x] 1. IPC 通道与消息协议规范：main↔renderer channel 清单、请求/响应/事件 envelope 格式 → 见 **docs/contracts/ipc-protocol-spec.md**
- [x] 2. Toolbox 只读工具全集：jira/source/logs/git/memory 16 个工具的参数 Schema 与返回结构（Agent 提示词依赖）→ 见 **docs/contracts/toolbox-tools-spec.md**（已确认：纳入 memory.caseSearch、提供 jira.search）
- [x] 3. 配置 Schema 契约：5 个逻辑面，当前载体为 config.json / mcp-servers.json 两个 JSON Schema 文件与 Skill Manifest 内联校验器 → 见 **docs/contracts/config-schema-spec.md**（固定结构拒绝未知字段，显式 map 允许动态键）
- [x] 4. 外部 REST 目标端点清单：区分当前 Jira 实现基线与 planned GitLab / GitHub / Gerrit 端点，并记录字段映射 → 见 **docs/contracts/rest-api-endpoints.md**
- [x] 5. Skill 变量目录全集：9 组 60 个变量（$ticket/$task/$analysis/$evidence/$plan/$commit/$verify/$transitions/$runtime）完整定义 → 见 **docs/contracts/skill-variable-catalog.md**（已确认：未知变量渲染为空+告警）

---

## P1 运行时细节（开发中会踩坑）

- [x] 6. 任务队列与并发：批量开始排队策略、并发上限、同仓库互斥锁 → 见 **docs/design/task-queue-concurrency.md**（已确认：并发上限 3、FIFO+手动置顶）
- [x] 7. 暂停/中止/恢复的精确语义：哪些节点可暂停、中止如何清理半成品 → 见 **docs/design/task-pause-abort-resume.md**（2 项默认已确认：ADR-011 保留现场、ADR-012 不可恢复）
- [x] 8. 定时任务调度：增量拉取定时器、健康检查与任务的调度关系 → 见 **docs/design/task-scheduler-design.md**
- [x] 9. 大文件与资源预算：日志体积上限、索引构建耗时/内存、LLM 上下文量化预算 → 见 **docs/design/resource-budgets.md**

---

## P2 AI 质量（M2 前）

- [x] 10. 内置 7 Agent 的 Prompt 模板正文与工具集声明 → 见 **docs/architecture/builtin-agents-prompts.md**
- [x] 11. 评测集与评测方法：路由准确率、幻觉率（evidenceRefs 真实性）、仲裁一致性 → 见 **docs/quality/evaluation-benchmark.md**
- [x] 12. 案例库冷启动与治理：无历史数据策略、案例过期与污染清理 → 见 **docs/governance/case-library-governance.md**（默认采用推荐：内置种子、降权不删除）

---

## P3 质量与发布

- [x] 13. 测试用例清单细化（development-plan S21）：FSM 全路径表、MCP mock 场景 → 见 **docs/quality/test-case-catalog.md**
- [x] 14. 性能预算与兼容性矩阵：OS / git 版本 / Jira 版本 / MCP 协议版本 → 见 **docs/quality/performance-compatibility.md**
- [x] 15. 错误码与错误信息规范：UI 展示与日志关联 → 见 **docs/contracts/error-code-spec.md**（errId 三处贯穿机制）
- [x] 16. 升级与迁移策略：SQLite schema 版本、配置文件迁移 → 见 **docs/design/upgrade-migration.md**

---

## P3 安全合规

- [x] 17. 威胁模型（STRIDE）：MCP 服务器投毒、prompt 注入、供应链风险 → 见 **docs/security/threat-model.md**（产出 6 项缺口待办见下）
- [x] 18. 数据生命周期：日志 / 报告 / 案例库的保留与删除策略 → 见 **docs/design/data-lifecycle.md**

---

## 安全缺口（P3-17 威胁模型产出）

- [x] S-1 项目级配置加载：`config.get/set/test`、workspace-root project scope、首次指纹确认、Settings 来源展示和更新审计已接入；`electron-smoke.ts` 已用临时项目目录完成 production `file://` IPC/UI 验收
- [x] S-2 prompt 注入测试用例纳入 P2-11 评测集：L1/L2 governed fixtures 含脱敏 `prompt-injection` tags、攻击文本和 expected ignore prediction；L1 同时由生产 P2-10 match 规则验证 200 个样本全部命中正确域
- [x] S-3 诊断包上传端点端到端加密不适用 v1：产品不暴露远程诊断上传端点，`diag.export` 固定为本地 0600 脱敏 ZIP，manifest/回归测试强制 `remoteUpload.enabled=false`
- [x] S-4 出网流量审计：LLM、MCP connect/test/health/tool、Jira REST、通用/附件直链下载均记录脱敏目标；`pnpm egress:check` 静态门禁覆盖全部 6 个生产 fetch owner，真实外部目标资格仍属发布矩阵
- [x] S-5 渲染进程 CSP 加固：Electron renderer 已启用 self-only script、禁止 object/frame/media、限制 form-action，并对开发 origin 使用显式 connect-src；由 `renderer-security.test.ts` 覆盖
- [ ] S-6 MCP 服务器/插件签名校验（v2 预留）

---

## 工程管理（持续）

- [x] 19. 待评审项汇总 + ADR 决策日志：各文档末尾待评审项统一清单与决策记录 → 见 **docs/adr/README.md**
- [x] 20. 编码规范：命名 / 目录 / 错误处理约定 → 见 **docs/quality/coding-conventions.md**
- [x] 21. 文档一致性校验：链接、标题层级、错误码、Skill 变量数量 → `pnpm docs:check`
- [x] 22. planned 能力落地：任务队列/仓库锁、Scheduler、案例治理、AI 评测 CLI 已有本地实现与回归证据；真实生产恢复和 Hosted 资格另行跟踪
- [ ] 23. 外部验证矩阵：三平台安装、Jira Cloud/Server/DC、MCP 协议版本与真实端点验证
- [x] 24. 升级能力闭环：迁移 dry-run、rollback、快照保留与失败恢复验证已接入本地主机层；目标安装环境验证仍属于外部矩阵

---

_优先级建议：P0（1-5）→ P1（6-9）→ P2（10-12）→ P3（13-18）；19-24 为持续治理与实现缺口。_
