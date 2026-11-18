# Jira Fix M4：GUI / CLI 持久只读会话

**用同一个 taskId 找会话，用 conversationId 接续对话。** 一个任务可以有多个独立会话。创建会话不会启动新分析；归档只让这段对话变为只读，不取消正在运行的任务，也不处理原任务的审批。GUI 的入口是任务中心 → 具体 Jira Fix 任务 → **打开任务会话**。

## CLI 示例

两个客户端使用同一 `MX_AGENT_HOME` 和同一个运行中的 owner。以下步骤无需模型；headless owner 可用 `jira-agent host start --allow control` 让 CLI 创建和提问。

```sh
jira-agent chat create TASK_ID --command-id open-01
jira-agent chat list TASK_ID                      # 列出该任务的会话，不按工单号猜最近一次
jira-agent chat select TASK_ID                    # 交互终端按编号选择；只读，不发送消息
jira-agent chat show CONVERSATION_ID --text
jira-agent chat send CONVERSATION_ID --revision 1 --question '报告引用了哪段日志？' --command-id question-01
jira-agent chat show CONVERSATION_ID --json       # 等到指定 turnId 为 completed/failed/interrupted
# 从最新 session.revision 取 N；--use-history 表示同意用有限的已记录历史开启新回合
jira-agent chat send CONVERSATION_ID --revision N --question '它还有什么局限？' --use-history --command-id question-02
jira-agent chat archive CONVERSATION_ID --revision LATEST_REVISION --command-id archive-01
```

- `send` 返回接纳回执，不是回答。脚本匹配 **turnId** 读终态；早期的回执重投仍返回原 acceptedRevision，而不是较新的会话版本。回答中不能再发送/归档；发生冲突先看新回合，不能自动拿新 revision 重发旧意图。同一个命令 ID 换内容会被拒绝。不要通过换 ID 重试一次结果不明的发送。
- `list/show` 默认最新一页；用服务返回的 `nextBefore` 配合 `--before` 读更早页，`--limit` 为 1–20。`show --text` 适合人读，默认或 `--json` 适合脚本。若不希望问题出现在 shell 历史或进程 argv，可用 `jira-agent call conversation.send --input - --json` 从标准输入传 JSON。
- 单独的 `jira-agent fix attach` 仍跟随分析状态，不是聊天；`fix write-status` 仍读取业务回执；会话中的“提交这个补丁”至多给出应当另外审阅的阶段名称，不调用写入、审批或取消接口。

## 实际回答能力

**默认 evidence 模式**不调用外部模型、Jira 或 Git。独立 jira-agent 内核从宿主已有的公开分析快照选择报告条目、状态、限制或已登记的附件证据。追问可重新定位上一轮提及的主题及仍匹配的引用；报告引文绑定原文 SHA-256，附件只给出已登记的 ID 和摘要，不宣称重新读取过原始文件。没有匹配证据时不能据此断定根因。它不是通用问答或自由生成的聊天机器人。

**可选 local-model 模式**只让指定的 OpenAI-compatible 本机接口从已列出的事实条目中选择；宿主校验返回的键，并据原快照生成可显示答案。模型不能填充自由正文、伪造引用、发起工具调用或批准写入。这是新的无工具 HTTP 数据接口，不使用 Agent SDK 的 task 路径，也不改变 SDK 的严格 conversation guard。

1. 仅在获准的机器配置 `llm.providers` 中的 API provider，使用具体模型名称、本机 literal loopback baseUrl（例如 `http://127.0.0.1:1234/v1`）和独立的 `apiKey: "vault://jira-conversation-local-model"`。若配置了 allowedExternalOrigins，则该 origin 也必须在清单内。
2. 桌面 owner 启动前设置 `MX_AGENT_CONVERSATION_MODEL_PROVIDER` 为该 provider 的 id、`MX_AGENT_CONVERSATION_MODEL_ORIGIN` 为准确 origin（例如 `http://127.0.0.1:1234`，不含路径）。在可信 Vault 配置入口设置对应条目，不把密钥写在命令行或项目文件。M1/M2 的分析模型配置不会自动启用会话模型。
3. 显式选择 GUI 的“本机模型”或 `chat create TASK_ID --mode local-model`。会话固定这一绑定；不自动更换模型、降级到离线或重试。真正发送数据的每一轮都需要 `read + control + approve` 和**桌面 owner 的原生确认**；CLI 需要桌面 owner 显式授予 `MX_AGENT_CLI_GRANTS=control,approve`。这些授予同时影响其他外部命令。headless 即使附着 GUI 也不能自动同意。仅投影写意图时无须发起模型请求。
4. 发送的是此轮问题、显式带入的有限历史问题和候选公开事实，不发送原始日志、源码、审批凭据或完整工作目录。授权只绑定此回合目标及请求体摘要。使用本机 URL 不是对该服务后端行为的保证，必须信任运营该端点的人。

## 数据、恢复及授权

- `conversation.list/get` 需要 read；`create/send/archive` 还需要 control。两端按宿主可信身份操作，不能从 IPC 指定身份、绑定、历史数组、引用、工具或原生线程。当前为本机同一用户模型，获相同读取权限的入口（包括获准的外部工具）可读取这段对话，不是多租户私聊。
- owner 独立 SQLite 账本保存会话、回合与命令回执。事务接纳后才开始回答；同一会话一次一个活动回合。每轮使用绑定任务的当时快照，记录其 taskRevision。跨进程重启可按原 ID 重读；未完成的回合标为 interrupted，不会重新调用模型。
- 此版本两种模式都**没有原生 provider thread**。有历史就要勾选 GUI 提示或用 `--use-history` 明确同意新上下文；即使刚重启、上次失败或没有可带入的已完成回合，也不伪称恢复。最多带入最近 8 个已完成回合，按 24 KiB 边界截取。归档仍可读取，不等于删除或擦除历史。在会话里不要粘贴凭证、私有路径或原始日志。
- 此次只交付本机 Jira Fix 任务的 M4 子集。通用跨任务聊天、原生 SDK 线程接续、token 流式输出、源码浏览器、归档后的物理删除/保留策略和跨设备同步不在本次实现中。
