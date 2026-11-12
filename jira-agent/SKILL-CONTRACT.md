# Skill 命令协议 v1

每个阶段调用一个可信进程，stdin 单 JSON，stdout 单 JSON；诊断写 stderr。真实文件和远端回执由宿主核验，不以模型文字代替。响应 schema 见 `src/schemas.mjs`，宿主在 request.responseSchema 提供完整定义。

```json
{"protocol":"jira-agent.skill.v1","role":"crash","ticketKey":"LAUNCHER-123","ticket":{"key":"LAUNCHER-123","title":"...","description":"..."},"artifacts":[],"outputDir":"/absolute/current-run/derived/crash/id","responseSchema":{}}
```

## 阶段

- `download`：[skills/jira-log-downloader/SKILL.md](skills/jira-log-downloader/SKILL.md)，使用 `skills/jira-log-downloader/scripts/jira_log_downloader.py` 的无位置参数 JSON 入口。校验 protocol/role，只通过环境变量接收宿主凭据；返回 `{ticket,files,unavailable}`，files 为本次 raw 下的真实日志/视频。HTTPS 同源、拒绝重定向、预算、不覆盖/链接、不解压；不使用其他下载实现，不回退位置参数 CLI。`legacyCli` 不参与协议选择；外链和空附件如实登记，工单读取成功不等于分析完成。
- 分类前宿主 `src/prepare.py` 解包 ZIP/TAR/GZIP 到派生目录，登记来源/哈希，raw 不变。7z/嵌套/加密不支持时阻塞，不伪造可读行。
- `inspect`：builds/categories/videoPaths。每个日志唯一归属构建，自身身份逐字引用，混合版本不能借用另一日志证据。mapping 需要四字段精确身份。
- `mapping`：[proguard](skills/proguard/SKILL.md) 的 `mapping_adapter.py`，输入 build、limits、proguard.manifest；输出 `{identity:{packageName,versionName,versionCode,buildId},mappingPath,provenance}`。可信清单唯一命中、原文件 SHA-256、明确来源；远端 HTTPS 白名单、单独 MAPPING_TOKEN、无重定向，不猜最新版本。
- `decode`：同包 `decode_adapter.py` 复用 R8Retracer，输出 `{logs:[{path,originalPath,method,lineMap}]}`，method 为 retrace/decrypt/unpack/plain；需要 mapping 时不接受 plain/unpack 冒充。逐行/内联展开范围映射真实且不覆盖 raw。反混淆不等于解密或 native symbolication。
- `crash`：默认 [jira-crash](skills/jira-crash/SKILL.md)。`anr` 使用已填充的 [llm-anr](skills/llm-anr/README.md) 证据分析组件，但仍必须绑定真实 `skills.anr.command`；源码目录或提示路径不能冒充 JSON 适配器。general/video 使用对应阶段提示。
- 专家返回 `{summary,hypotheses,videoEvidence,limitations}`。hypotheses 为 `{cause,confidence,evidence:[{path,startLine,endLine,quote}]}`，逐字完整端点行，行号从 1 开始。videoEvidence 使用登记的 `{videoPath,framePath,seconds,observation}`，没有真实帧不能成功。
- `reconstruct`：scenario/reproduction；时间线引用只能来自已核验专家证据。日志/录屏观测不证明设备已复现，仍为 hypothesis。
- `repair`：加载 [jira-bugfix](skills/jira-bugfix/SKILL.md) 与 `prompts/repair.md`，只返回 `{patch,summary,rootCause,comments,tests}`；模型不编辑、不执行测试、不 commit/push、不写 Jira。宿主在隔离命名分支应用 diff 并执行配置验证。
- `bugfix`：`prompts/bugfix.md` 只准备资料 `{summary,commitMessage,verificationSummary,remainingRisks}`，不自行写入；设备/线上未验收如实陈述。

## 人工确认后的提交动作

`run` 只到 reconstruct；`repair <run> --confirm` 执行 repair、验证、bugfix；`commit <run> --confirm` 才顺序执行 commit、record、comment。没有对应 `--confirm` 时宿主拒绝，不调用任何阶段。以下都是 command-only，不能仅配置 SKILL.md 或让模型声称成功。

- `commit`：[git-commit](skills/git-commit/SKILL.md) 的 scripts/commit.py，输入 source、paths、bugfix、runDir。输出 `{status,commitSha,branch,files,summary}`，实际 HEAD/parent/差异/范围核验。只本次源码/测试/必要配置，保留 hooks/签名，不提交文档、日志、秘密、修复记录，不 push。
- `record`：[bugfix-record](skills/bugfix-record/SKILL.md) 的 scripts/adapter.py，复用 scripts/bugfix_records.py。输入真实 commitSha、ticket、repair、recordOptions（user/file）、source.root；输出 `{status,bugfixFile,commitSha,summary}`。文件锁、UTF-8 八列、精确重复/冲突检查，不访问 Jira/密码、不 Git 提交记录。目标路径遵循用户名与显式文件规则。
- `comment`：[jira-comment](skills/jira-comment/SKILL.md) 规定提交后评论正文与边界，由 `jira-bugfix/scripts/comment_adapter.py` 执行；输入 ticketKey、repair、真实 commitSha、testReport、commentServer，且只能在 `commit` 与 `record` 成功后调用。环境 JIRA_TOKEN/JIRA_USERNAME 由宿主从项目根目录 local.properties 的 remote.sign.password/username 注入（download、transition 同样）。输出 `{status,commentId,summary}`。必须真实 comment ID/正文 readback，包含 AI 署名；不硬编码 Test Report OK。旧 `skills/jira-bugfix/scripts/bugfix_actions.py` 继续独立 CLI，不在自动路径通过 argv 传密码。

状态 completed/duplicate/rejected；宿主预先持久化 commandId/pending，调用异常保存 unknown，禁止自动重发。中断后重新执行 `commit <run> --confirm` 会跳过已完成步骤，只继续未调用的步骤；pending/unknown 先只读对账。commandId 不是 Jira 原生幂等证明。提交成功后的 HEAD 变化必须同时有验证内容一致证据，不能仅重算新哈希便假定通过。

## 独立走单

`transition` 角色由 [jira-ready-to-release](skills/jira-ready-to-release/SKILL.md) 的 scripts/transition_adapter.py 实现。仅 `transition <run> --confirm` 触发，run/repair/commit 都不调用。输入既有 state 证据、source、commitSha、repair、record、comment、testIssue、release 与 commandId；输出 `{status:completed|unknown|rejected,receiptId,summary}`。

使用 `skills/jira-ready-to-release/scripts/presets.json` 和 `skills/jira-ready-to-release/scripts/jira_actions.py` 的本地提测单回写，不调用 submit-resolve。实际查询类型/工作流/allowedValues，逐步 `Defect_new -> READY TO RELEASE` 或普通 `Opened,Resolve,Verified_SW`。release.deliveryVerified 必须确认组织真实交付条件，不能由本地 commit 推断；每单字段由 release.fields/stepFields 明确，未补齐占位不发送请求。

核验真实评论并复用、不重复添加；流转、标签、Sync to Main、原处理人恢复/读回、本地提测单写入分别记录。HTTP 204 不是 operation ID，回执用真实 issue ID 和读回，逐步日志存 release-<commandId>.json。部分结果 unknown 不允许整链重跑。任何 unknown/pending 不自动重发。

## 通用约束

- download/mapping/decode/commit/record/comment/transition 均要求真实 command；instructions 可额外加载只读技能规范，不扩大权限。
- 命令无 shell 拼接，超时/取消/输出有界。可信命令继承环境，属于本机代码，不是 OS 沙箱。
- 原始证据保持哈希，所有派生文件仅在本次 outputDir，拒绝逃逸/链接/空产物；引用必须登记且与原文一致。
- 不输出凭据、授权头、签名 URL、原始敏感日志到摘要或回执。文件/报告仅本地保留，不自动上传或清理。
- 保留 Workflow TaskEffects/Gate；独立 --confirm 不替代真实宿主审批，不直接改数据库。
