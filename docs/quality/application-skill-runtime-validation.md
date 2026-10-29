# Application Skill Runtime v1 验收基线

> 状态：**部分实现，持续验收**。本页只陈述仓库代码和可重复测试能够证明的事实；“代码存在”与“每个目标平台已完成真实 Provider 验收”分开记录。
>
> 对应：Application Skill Runtime v1；最后同步：2026-09-17。

## 1. 已实现的产品边界

- `skills.roots[]` 是唯一的可执行 Application Skill 来源。发现结果只含元数据；`load_skill` 会生成不可变 Snapshot，后续资源读取不得回到原始 Root。
- Python Tool 必须在 `skill.json` 中声明 `scripts/*` entry、输入/输出 JSON Schema 与能力。未声明脚本、非 JSON 输入、未授权能力和未准备环境都会失败关闭。
- `trusted-local` 只使用显式配置的 Python；运行进程固定 argv、`shell: false`，并只继承受限 `PATH`。Root、解释器、Bundle Hash、能力或 Runtime 配置变化会使 Trust Grant 失效。
- `container` 只接受不可变 `repo@sha256:...` 镜像，使用只读 Skill mount、受限 task mount、`--cap-drop=ALL`、`no-new-privileges`、资源限制和默认 `--network none`。Windows v1 对 Container Runtime 明确失败关闭，不会回退到本机 Python。
- Tool 返回的 Artifact 只能是任务目录内的普通文件。持久化的审计关联只记录 opaque handle、字节数和数量，不记录绝对路径、Tool 输入/输出正文或 stderr。

## 2. 可重复验收矩阵

| 目标                  | 自动化证据                                                                                                                                              | Provider 证据                                                         | 当前发布判定                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| macOS trusted-local   | `application-skill-runtime-e2e.test.ts` 在 macOS runner 发现真实 Python、经 Electron 主进程 IPC 完成 Root → Activation → Trust → 环境 → Tool → Artifact | **真实 host Python**；脚本验证环境 Secret 不继承，并写入真实 Artifact | 可由 CI 复跑；打包发布仍需保留该 job 的通过记录                            |
| Windows trusted-local | 同一测试在 Windows runner 使用 `Scripts/python.exe` 语义准备环境并执行真实 Tool                                                                         | **真实 host Python**                                                  | 可由 CI 复跑                                                               |
| Linux trusted-local   | 同一测试在 Linux runner 使用 `bin/python` 语义准备环境并执行真实 Tool                                                                                   | **真实 host Python**                                                  | 可由 CI 复跑                                                               |
| Linux Docker          | `container-linux` 在运行时 pull 镜像后取得实际 RepoDigest，作为 `APPLICATION_SKILL_CONTAINER_IMAGE`                                                     | **真实 Docker**；只接受本次解析出的不可变 digest                      | CI 必须通过                                                                |
| macOS Docker/Podman   | 与 Docker 真实测试相同的环境变量契约；在有本地 Engine 的 macOS 运行对应命令                                                                             | **真实 Docker 或 Podman**，不是 mock                                  | 发布前人工/自托管 runner 门禁；没有成功记录不得宣称 macOS Container 已验收 |
| Windows Container     | `application-skill-runtime.test.ts`、`application-skill-tool-runner.test.ts` 覆盖稳定错误码和不回退行为                                                 | 不适用；v1 不支持                                                     | 预期失败关闭，不作为容器支持声明                                           |

`application-skill-runtime-e2e.test.ts` 使用真实 Python 与真实子进程；`application-skill-tool-runner.test.ts`、`application-skill-runtime.test.ts` 中的 `spawn`、`containerProbe` 和命令 runner seam 是**策略/失败路径 mock**。两类证据不得互相替代。

## 3. 本地或自托管验证命令

以下定向命令固定使用 `--fail-if-no-match`：如果 workspace package 被重命名或过滤器拼写错误，pnpm 必须以非零状态退出，不能把零匹配误报为验收通过。仓库静态校验同时确认过滤器引用现存 package。

先构建 workspace（main-process Vitest 需要各 workspace package 的最新 `dist`）：

```sh
corepack pnpm -r --workspace-concurrency=1 build
corepack pnpm --filter @jira/app-main --fail-if-no-match exec vitest run \
  test/application-skill-runtime-e2e.test.ts \
  test/application-skill-runtime.test.ts \
  test/application-skill-tool-runner.test.ts \
  test/task-runner.test.ts
```

在 macOS/Linux 用真实 Docker 或 Podman 运行 Container Tool 验收时，必须先把一个已存在镜像解析为 digest，而不能传可变 tag：

```sh
engine=docker # 或 podman
$engine pull python:3.12-alpine
image="$($engine image inspect --format '{{index .RepoDigests 0}}' python:3.12-alpine)"
APPLICATION_SKILL_CONTAINER_ENGINE="$engine" \
APPLICATION_SKILL_CONTAINER_IMAGE="$image" \
  corepack pnpm --filter @jira/app-main --fail-if-no-match exec vitest run \
  test/application-skill-runtime-e2e.test.ts
```

若未同时提供这两个变量，容器真实 Provider 用例会 **skip**；这只表示当前环境未提供 Provider，不能作为容器验收通过的证据。

## 4. Electron 主进程与恢复范围

`application-skill-runtime-e2e.test.ts` 通过实际注册的 Electron 主进程 IPC handler 调用如下闭环：

```text
applicationSkill.list
  → applicationSkill.load
  → applicationSkill.grantTrust
  → applicationSkill.prepareEnvironment
  → applicationSkill.testTool
  → Artifact handle + runtime/tool audit
```

同一测试还验证：

1. Tool 进程不继承测试注入的 Secret；
2. Root 的 `SKILL.md` 在授权后发生变化时，下一次 Tool Call 以 `E_SKILL_GRANT_INVALID` 失败；
3. 已取消的真实 Python 子进程不能阻止一个新的 Tool Call。

这是一条**Electron 主进程 IPC 集成路径**，不是 Playwright 驱动的 renderer UI 自动化。renderer UI 的点击/视觉 E2E 尚无仓库内 harness；在其落地前不得将本用例描述为完整 GUI E2E。

`configured-agent-tool-loop.test.ts` 额外覆盖生产 Tool Loop 装配的协议级闭环：本地 loopback
OpenAI-compatible HTTP Provider 依次返回 `load_skill` 和 `run_skill_script`；`AgentService` 经
`createConfiguredAgentToolLoop()` 创建不可变 Activation、调用真实 Python、把含 Artifact handle 的
Tool Result 回传给下一 Provider turn，并只在第三轮返回合法 `AgentResult`。该用例还断言
Tool Loop 生命周期（turn/tool-call/tool-result/stopped）和 Provider 请求不包含绝对 Root 或 stderr。

这证明的是**真实 LlmClient HTTP transport 与 host Python Runner 的可重复协议集成**，不等同于某个
外部 SaaS 账号、模型或 macOS Docker/Podman 环境的发布验收；它们仍需要各自独立的凭证/平台证据。

## 5. 审计关联与脱敏

TaskRunner 的持久化关系如下：

```text
Task ID
  → Agent runId
  → agent.skill_activation (activationId, bundleHash)
  → agent.skill_tool_call (callId, Tool、backend、Artifact handle/bytes)
  → agentSkillRun (Task output 中的同一 runId 与 Artifact)
```

`agent.skill_tool_call` 对 Script Tool 的完成事件保存 `artifactCount` 和每个 `{ handle, bytes }`。`handle` 是 `application-skill-artifact://` opaque 标识；绝对 Root、Snapshot、解释器和任务目录路径不进入该审计记录。审计 payload 不保存 Tool 输入、Tool 输出正文或 stderr。`AuditWriter` 仍对 payload/result 作通用递归脱敏。

## 6. 发布说明与未完成项

发布说明可宣称：Application Skill v1 已具备显式 Root、不可变 Activation、Trust Grant、受控 trusted-local Python Tool、Artifact 边界、Container 配置的严格失败关闭和可审计关联。

发布说明**不得**宣称：

- Windows 支持 sandboxed Container Runtime；
- 自动安装 Python 依赖、自动拉取镜像或隐式扫描/执行本地脚本；
- 已完成 Playwright/renderer GUI E2E；
- 已完成 macOS Docker/Podman 真实 Provider 验收（除非发布附带该平台成功 job 或人工验证记录）。

关联契约：[`config-schema-spec.md`](../contracts/config-schema-spec.md)、[`ipc-protocol-spec.md`](../contracts/ipc-protocol-spec.md)、[`threat-model.md`](../security/threat-model.md)、[`implementation-todo.md`](../planning/implementation-todo.md)。

## 7. Unified Skill Runtime 本机验收（2026-10-29）

后续扩展契约见[统一 Application Skills](../architecture/unified-application-skills.md)。
以下证据来自当前开发工作区，不表示已经提交或发布。

- 全 workspace 构建、类型检查、lint、文档校验、脚本校验和 egress 校验通过。
- `pnpm -r --no-bail test`：19 个包，2901 passed、1 failed、15 skipped。
  唯一失败是已有的 `SettingsPage-case-library.test.tsx` 迟到响应测试，包含
  `SettingsPage.tsx:666` 的 undefined response rejection；没有将全量测试描述为绿色。
  `app-main` 全部 106 个文件通过，1617 passed、1 skipped。
- 性能门禁的 5 个本机 workload 均通过，不替代 hosted 性能证据。
- `scripts/pack-cli.sh` 完整通过：内置脚本、references、assets 字节保留，搬迁产物在
  断网、独立空缓存条件下完成全局安装与 npx 验证，默认仍为只读权限。
- 本机 macOS arm64 `.app` 已通过 electron-builder directory 打包。
  实际包内 Codex/Claude 二进制 `--version` 可执行；这不是模型请求成功证明。
- `MX_SKILL_SMOKE_EXECUTABLE=<built-app-executable> pnpm --filter @jira/app-main --fail-if-no-match test:skill-smoke`
  使用真实打包 Electron，完成 GUI 完整目录导入、显式 Trust/环境准备、真实 Python、
  本地模型协议 fixture 的多轮 Skill 调用、CLI/MCP 查询、原生文件下载、窗口关闭后继续服务、
  重启后 headless 宿主附着，并检查 1440/820 宽度截图。
- 同一 smoke 验证包内 Electron binary 以 Node 模式启动 Gateway child；该环境例外仅作用于
  Gateway child，不继承到 Agent 主进程。

可重复命令：

```sh
pnpm -r --workspace-concurrency=1 --if-present build
pnpm typecheck
pnpm lint
pnpm -r --no-bail test
pnpm --filter @jira/app-main --fail-if-no-match test:skill-smoke
scripts/pack-cli.sh
```

本轮没有真实 Codex/Claude 账号、真实 Jira、Docker/Podman、Windows/Linux 安装包、签名、
公证或 hosted CI 验收。Node 当前不安装第三方依赖，Windows Shell 和非 Python 容器执行
仍明确失败，不因本机 Python/Node/Shell 通过而宣称任意外部 Skill 均能零配置运行。
