# 错误码与错误信息规范（P3-15）

> 以 IPC 契约 §7 的 15 个错误码为准展开为完整规范：每码的触发域、用户文案模板、建议动作、日志/审计关联；补充 2 个运行时错误码（v1.1 纳入 IPC）。核心机制：**errId 贯穿**——每个错误实例生成唯一 ID，UI 展示、开发日志、诊断包三处同键，支持一键追溯。
>
> 状态：契约 v1　关联：IPC 契约 §7、日志分册 §5、UI 分册 §10 通知

---

## 1. 错误结构（用户可见三层）

```ts
interface UserError {
  errId: string;        // UUID，三处同键（UI/日志/诊断包）
  code: ErrorCode;
  title: string;        // 标题 ≤20 字：发生了什么
  message: string;      // 详情 ≤100 字：原因（脱敏）
  action: string;       // 建议动作：用户可以做什么
  causeChain?: UserError[];  // 根因链（连锁错误时）
}
```

| 文案规则 | 说明 |
|---|---|
| 说人话 | 说原因 + 给动作，禁止技术黑话与堆栈直接外露 |
| 脱敏 | token/路径/PAT 永不进 title/message；技术细节只进日志（脱敏后） |
| 长度 | title ≤20 字、message ≤100 字、action ≤30 字 |
| 语言 | 中文默认（i18n 预留 v2） |

---

## 2. 错误码全表（15 + 2 补充）

| code | 触发域 | title 模板 | action 模板 |
|---|---|---|---|
| E_CHANNEL_UNKNOWN | IPC 路由 | 操作通道不存在 | 更新客户端或重试 |
| E_TIMEOUT | 全局调用 | 操作超时 | 重试；长任务请查看进度 |
| E_VALIDATION | 配置/入参 | 输入不合法 | 按标红字段修正 |
| E_AUTH | Jira/LLM/git 凭证 | 凭证失效 | 重新授权 PAT/Token |
| E_PERMISSION | 远端拒绝 | 没有操作权限 | 联系管理员或换凭证 |
| E_NOT_FOUND | 对象缺失 | 内容不存在 | 刷新列表后重试 |
| E_CONFLICT | 状态冲突 | 内容已被修改 | 重新拉取后再操作 |
| E_TASK_STATE | 状态机 | 当前状态不可执行 | 查看流程页当前节点 |
| E_GATE_REQUIRED | 门禁 | 审批凭证缺失或过期 | 重新走审批确认 |
| E_SERVER | Jira/git 远端 | 服务器返回错误 | 查看详情；稍后重试 |
| E_CIRCUIT_OPEN | MCP 熔断 | 服务暂不可用（已降级） | 等待恢复或检查 MCP 页 |
| E_PAYLOAD_TOO_LARGE | 消息/附件 | 内容过大 | 改用流式/分页获取 |
| E_ABORTED | 任务中止 | 任务已中止 | 查看中止原因或重新开始 |
| E_INTERNAL | 未预期 | 发生内部错误 | 复制错误 ID 并导出诊断包 |
| E_SANDBOX_DENIED（补充） | 沙箱 | 写入被安全策略拒绝 | 检查目标路径范围 |
| E_DISK_FULL（补充） | 磁盘 | 磁盘空间不足 | 清理工作区或调整预算 |

- 补充码随 IPC 契约 v1.1 纳入（当前 IPC §7 表不含此两项）。

---

## 3. errId 贯穿机制（UI ↔ 日志 ↔ 诊断包）

```mermaid
flowchart LR
    A["错误发生（能力层）"] --> B["生成 errId + 写 error 日志<br/>{errId, code, logger, traceId, taskId}"]
    B --> C["UI 展示 UserError（含 errId）"]
    C --> D["用户点「错误 ID」→ 日志查看器按 errId 过滤"]
    C --> E["导出诊断包 → 支持侧按 errId 检索还原现场"]
```

| 关联 | 规则 |
|---|---|
| 日志 | 每次错误写 error 级日志：errId/code/logger/traceId/taskId + detail（脱敏） |
| 审计 | 错误发生写 error.occurred 事件（不含 detail 敏感项） |
| 诊断包 | errId 作为检索键；导出包附 errId 索引文件 |
| 根因链 | 连锁错误（如 429 重试失败触发 E_TIMEOUT）记录 causeChain，UI 折叠展示 |

---

## 4. UI 组件形态

| 形态 | 使用场景 | 内容 |
|---|---|---|
| ErrorToast | 后台操作失败 | title + action 按钮（如「重试」） |
| 行内红标 | 列表/表单字段级 | title（悬停显示 message） |
| 错误面板 | 流程节点失败 | 完整三层 + errId + 「查看日志」「导出诊断包」 |
| 错误抽屉 | 需要深究时 | errId/时间/根因链/关联审计事件 |

---

## 5. 验收标准

- [ ] 17 个错误码全表落代码常量并复用（禁止散落字符串）
- [ ] 每个错误实例生成 errId 且 UI/日志/诊断包三处可互查
- [ ] 文案长度与脱敏规则校验通过（title/message/action）
- [ ] 连锁错误展示 causeChain，根因链完整
- [ ] E_INTERNAL 兜底路径与诊断包导出按钮可用

---

*契约 v1。本文由 P3-15 任务产出，结论回填 refinement-backlog。*

