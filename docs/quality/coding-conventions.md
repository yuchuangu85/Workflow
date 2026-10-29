# 编码规范（持续-20）

> 统一的编码约定：命名、目录、错误处理、异步追踪、契约同步、日志审计与提交规范。目录结构以各契约文档为准（IPC §11、MCP §11、Agent §11、UI §12、日志 §11），本文只补约定不重复结构。
>
> 状态：v1　关联：error-code-spec、日志分册 §5、ADR 决策日志

---

## 1. 语言与工具

| 项   | 约定                                                                              |
| ---- | --------------------------------------------------------------------------------- |
| 语言 | TypeScript strict（noImplicitAny/strictNullChecks 全开）                          |
| 格式 | ESLint + Prettier 统一配置，提交前 lint --fix；禁止跳过规则（确需除外用注释说明） |
| 测试 | vitest；测试文件与被测同目录 *.test.ts                                            |
| 禁止 | 禁止 any（确需用 unknown + 类型收窄）；禁止 console.log 直出（一律 logger）       |

---

## 2. 命名规范

| 对象         | 规则                                                           | 示例                                      |
| ------------ | -------------------------------------------------------------- | ----------------------------------------- |
| 文件/目录    | kebab-case；组件文件 PascalCase.tsx                            | task-queue.ts / ApprovalModal.tsx         |
| 变量/函数    | camelCase                                                      | nextCursor / getIssue()                   |
| 类/接口/类型 | PascalCase；接口不加 I 前缀                                    | TaskSession / AgentDescriptor             |
| 常量/枚举值  | UPPER_SNAKE_CASE                                               | E_GATE_REQUIRED / "INSPECT"               |
| 契约标识     | 沿用契约：channel <域>.<动作>；工具 <域>.<动作>；变量 $域.字段 | ticket.pull / source.locate / $ticket.key |
| 测试         | 与被测同名 + .test.ts                                          | task-fsm.test.ts                          |

---

## 3. 错误处理约定

```ts
// 分层：能力层抛带码错误 → 编排层转 UserError（errId）→ UI 只消费 UserError
class TypedError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public detail?: string,
  ) {
    super(message);
  }
}
// 禁止裸 throw；禁止 throw new Error("xxx") 无码
```

| 约定     | 规则                                                   |
| -------- | ------------------------------------------------------ |
| 错误码   | 一律使用 error-code-spec 的 17 码；新增码走 ADR        |
| 兜底     | 未预期异常 → E_INTERNAL + errId（P3-15 机制）          |
| 日志     | error 级日志必须带 errId/traceId/taskId；detail 先脱敏 |
| 用户文案 | 只经 UserError 三层结构输出，不在 UI 层拼字符串        |

---

## 4. 异步与并发约定

- 所有跨模块异步入口包 withSpan（日志分册 trace 契约）；禁止裸 Promise 池越过 AsyncLocalStorage 边界（手写池必须显式传递 context）。
- 定时任务 job 必须实现不重叠互斥（P1-8）；长任务必须支持 abort 信号。
- Promise 错误必须被处理（no-floating-promises）；事件订阅必须返回 Unsubscribe。

---

## 5. 契约同步约定

- 目标规范：JSON Schema 与 TS 类型应**同源生成**（schema 为唯一事实源，types 由脚本生成）。当前配置 Schema 与 `packages/core-config/src/types.ts` 仍为手工同步，生成脚本尚未落地；在迁移完成前，契约变更必须同时修改二者并补一致性测试，禁止假定自动生成已经生效。
- 契约变更（IPC/Toolbox/配置 Schema/变量目录）必须先提 ADR 再改文档再改代码。
- 交叉引用文档同步（README §3 清单）。

---

## 6. 日志与审计约定

- 写操作（文件/git/Jira 写）执行前后必须审计（主设计 §14.3）。
- 敏感数据先 Redactor 再落任何出口（日志分册 §10）。
- logger 模块名遵守日志分册 §5.2 命名表，禁止自造。

---

## 7. 提交规范

- 前缀：docs: / feat: / fix: / refactor: / test: / chore:；单提交聚焦一个主题。
- body 逐条列变更点；关联 backlog/ADR 编号（如「ADR-005 落地」）。
- 客户端自身代码的 commit 遵循 commit skill（主设计 §12.2），本仓库文档提交沿用 docs: 惯例。

---

## 8. 模块化组织

- **每个独立功能一个 module**：pnpm workspace packages/*，独立 package.json / tsconfig / README / 测试 / 契约引用。
- **分层单向依赖**：shared → core → domain → app；禁止跨层上跳与循环依赖（实际依赖以各 package 的 `package.json` 为准；历史步骤见[开发依赖图](../architecture/development-dependency-diagram.md)）。
- **跨模块只走契约**：IPC envelope / Toolbox 只读面 / Agent SPI / 配置 Schema；模块内部实现自由；模块接口变更 = 契约变更 → ADR。
- 每个 module 的 README 必须写明：职责、依赖、对外契约、测试入口。

---

## 9. 验收标准

- [ ] ESLint/Prettier 配置落仓且全绿
- [ ] 禁止 any 与裸 throw 的规则配置生效
- [ ] schema→types 生成脚本可用
- [ ] 新代码无测试不合并（CI 门禁）

---

_v1。本文由持续-20 任务产出，结论回填 refinement-backlog。_
