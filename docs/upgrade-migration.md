# 升级与迁移策略（P3-16）

> 定义客户端升级、SQLite schema 迁移、配置文件迁移、工作区兼容与回滚的全流程。核心原则：**先备份、事务迁移、失败回滚、未知版本不猜测**。
>
> 状态：目标契约 v1（部分实现）　关联：config-schema 契约 §7、主设计 §16 升级、development-plan S22
>
> **当前实现状态（截至 2026-08-24）**：`core-storage` 已通过 `PRAGMA user_version` 顺序执行 v1/v2 SQLite 前向迁移，并在单个事务中失败回滚；已有幂等打开测试。升级前快照、最近三版备份、破坏性迁移 dry-run、逐版本 rollback 函数、配置迁移、自动更新失败回滚和队列/锁恢复尚未实现。以下未特别标注的内容是目标契约。

---

## 1. 版本对象清单

| 对象 | 版本载体 | 规则 |
|---|---|---|
| 客户端 | package.json semver | 升级入口 |
| SQLite schema | PRAGMA user_version | 迁移脚本索引 |
| 配置文件 | 各文件 version: const（config-schema §7） | 升级触发 migrate |
| IPC 协议 | protocol.version 握手 | 不匹配禁用写通道 |
| MCP 服务器 | 兼容矩阵随发布说明（README 约定） | 不匹配提示升级服务器 |

---

## 2. 客户端升级

| 形态 | 升级方式 | 回滚 |
|---|---|---|
| 全局 CLI | npm update -g；npx 每次拉新 | 手动重装旧版 |
| 安装包（planned） | electron-updater 自动更新（内网源，opt-in） | 保留上一版本包，失败自动回滚 |

- **升级前快照**：自动备份配置 + SQLite（最近 3 版，位于 ~/.mx-jira-agent/backups/）。
- **升级检查**：启动时检查内网源新版本（opt-in）；CLI：jira-agent version / upgrade check。
- **升级顺序**：先迁移数据（§3/§4）→ 再切换二进制；任何一步失败 → 回滚快照并提示。

---

## 3. SQLite schema 迁移

| 项 | 规则 |
|---|---|
| 索引 | PRAGMA user_version；迁移文件 migrations/NNN_*.sql + TS 迁移函数成对 |
| 原则 | **只增不改**（加列/加表/加索引）；破坏性变更必须走「新表 + 数据转换 + 干跑报告」三步 |
| 流程 | 当前已实现：事务内逐版本执行并更新 `user_version`，失败整体回滚；备份及迁移后行数/示例查询校验为 planned |
| 干跑（planned） | 破坏性迁移先 dry-run 输出影响行数，用户确认后执行；当前迁移器没有 dry-run API |
| 审计数据 | 当前 `audit_event` 与业务表位于同一 SQLite，并随 schema 事务迁移；目标规则为只追加兼容字段，不重写或丢弃既有审计记录 |

---

## 4. 配置文件迁移

| 项 | 规则 |
|---|---|
| 触发 | 文件 version 低于客户端支持的最低版本 → 依次执行 migrate 函数 |
| 函数表（planned） | 目标为每版本一对 migrate/rollback；当前仅有前向 SQL 数组 `MIGRATIONS`，没有逐版本 rollback。`budgets` 尚未进入当前配置 Schema，不应作为已存在迁移示例 |
| 未知新版本 | 文件 version 高于客户端支持 → **拒绝加载并提示升级客户端**（绝不猜测/丢弃字段） |
| fail-safe | 迁移失败 → 回退旧配置继续启动（主设计约定） |
| 迁移记录 | 每次迁移写审计（from/to/结果） |

---

## 5. 工作区与数据兼容

| 对象 | 兼容规则 |
|---|---|
| 工作区目录 | repos/workspaces/reports/skills/agents 结构跨版本稳定；新增目录走迁移创建 |
| 队列与锁状态（planned） | 目标为升级时随 SQLite 保留并恢复；当前没有完整队列/锁调度器，数据库 `queue_state` 也仅保存任务控制状态 |
| 案例库/向量索引 | 向量模型更换 → 标记需重建索引（后台任务），旧索引只读降级 |

---

## 6. 验收标准

- [ ] 升级前快照自动生成且保留 3 版
- [ ] schema 逐版本迁移在事务内执行，失败回滚无残留
- [ ] 破坏性迁移有 dry-run 报告与人工确认
- [ ] 未知新版本配置拒绝加载并提示升级
- [ ] 迁移全事件入审计；`audit_event` 随同一 SQLite 的 schema 事务迁移，迁移过程不得破坏性重写或丢弃既有审计记录

---

*契约 v1。本文由 P3-16 任务产出，结论回填 refinement-backlog。*
