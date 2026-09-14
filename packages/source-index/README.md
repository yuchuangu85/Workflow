# @jira/source-index

- 职责：仓库固定快照、符号扫描、正文向量检索、跨仓库定位和 blame。
- 依赖：已有 workspace 包 `@jira/core-config`、`@jira/shared-ipc`、`@jira/shared-telemetry`；无新增外部依赖。
- 符号扫描仍是多语言正则，不是完整 AST；`HashEmbeddingProvider` 是确定性测试/降级实现，不代表语义模型质量。

## 快照与重建

`RepoManager.status()` 返回真实本地 HEAD（支持 linked worktree）。本地索引读取当前工作树，包括未提交内容，不能仅凭 HEAD 跳过构建：每次扫描内容 SHA-256，复用未变文件的符号和未变正文的 embedding；发布前再次枚举并校验文件集/内容指纹，发现构建期间变更则拒绝发布。

远程 `clone=none` 和 `shallow` 都通过固定 commit 的 regular blobs 建索引；源码首尾空白保留，排除 symlink/submodule。同步成功记录来源身份、commit 和时间；同步失败只有完整可读旧快照才可降级，`staleReason/staleSince/lastSuccessAt` 持久化并在设置页显示。首次离线、缺失对象和来源 repoint 不会伪装成成功快照。

`SourceIndexService.build()` 先构建私有候选代，再将 symbols、vector metadata/docs 和文件指纹写入同一个 `index.json`（同目录临时文件、fsync、rename），最后同步交换内存引用。相同仓库请求 single-flight，不同仓库发布串行。读取、embedding、预算、持久化或取消失败都保留旧代；删除/重命名的旧记录随新代一起替换。

持久化含 embedding 的 model/version/dimensions，加载时全量校验文档、数值、维度和相对路径。损坏、旧格式或模型不兼容不加载半份数据；联合服务在下一次 locate 自动从已配置的可读源码重建（不隐式网络 fetch），也可显式 build。模型兼容性迁移在独立 staging 中构建所有仓库，只在全部成功后发布一次；任一配置仓库无法构建（包括远程固定快照缺失）时保留原索引文件，不发布局部仓库集合；大型向量确认仅适用于被确认的仓库。配置移除、禁用或 repoint 会经 `reconcile()` 原子清除对应数据，重启后同 ID 重加不能复活已清除记录；即使向量模型不兼容，移除配置也会持久失效化旧缓存，并保留后续重建标记。旧 `vectors.json` 不作为联合索引的可信来源。

远程索引查询仅在索引 HEAD 与当前可用固定快照匹配时返回命中；同步推进 HEAD 后需要重建。远程 `blame()` 对已取得的旧证据仍优先采用已发布索引的 commit，避免同步到新 HEAD 后对旧定位结果进行错误归因。本地 blame 使用当前工作树；本地未提交内容的身份以内容指纹为准，HEAD 只是基准 commit。

## 资源边界

`SourceIndexServiceOptions.budgets` 为 Host 注入的运行时选项，**不是** config.json 的新 `budgets` 字段。

- 超过 200,000 文件默认仅建符号索引；`build(id, { allowLargeVectors: true })` 显式确认后才尝试向量构建，仍受其他硬限保护。
- 默认单文件 2 MiB、源码累计 256 MiB、最多 1,000,000 文件/500,000 符号/100,000 vector docs、向量正文累计 64 MiB，embedding batch 64。
- 默认索引文件最大 256 MiB；构建期间采样进程 RSS，超过 1 GiB 停止发布并保留旧代。该检查不是 OS 级内存沙箱，不能保证任意第三方 embedding 不会瞬时超限。
- 10 分钟构建告警、索引/源码体积超过 30% 告警；构建期间查询仍使用旧代。
- symbol 50 ms 软目标；semantic 超过 500 ms 返回符号兜底，不把迟到向量结果发布给调用方。超时将 AbortSignal 传至 embedding。对忽略取消的 provider，保留共享查询槽位直至实际结束，期间新查询明确拒绝，不无限堆积后台请求。
- 正文使用有界源码窗口，并非完整函数 AST；超大正文会按窗口截取。

## 主进程入口

app-main 装配 RepoManager/SourceIndexService，注册 `repo.sync`、`index.build`、`index.status`；设置页可同步、构建并查看 HEAD、stale 和预算告警。现有任务的受限源码工具仍保持其权限边界，不因索引接入而扩大工具/文件权限。

## 验证

```sh
cd packages/source-index
../../node_modules/.bin/vitest run
WORKFLOW_SOURCE_INDEX_SCALE=1 ../../node_modules/.bin/vitest run test/resource-acceptance.test.ts
```

普通回归使用真实临时 Git/bare 仓库，覆盖 HEAD、clone 失败、可读旧代、cache/shallow 正文、blame、增量、重启恢复、并发/失败发布、corruption、metadata 兼容性和预算。

2026-09-11 macOS/Node 24.19.0 规模验收：200,001 个真实源码路径（多数空文件以 hardlink 构造）默认 symbol-only，embedding 调用 0；构建约 32.0 s，单次符号查询约 0.14 ms，结束时 RSS 431,243,264 bytes。这是路径规模/策略验收，不是 20 万大型真实源码文件或生产语义模型质量/峰值内存证明。
