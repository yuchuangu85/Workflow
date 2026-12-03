# 技能与适配器

本目录技能正文使用中文；技能名、命令、JSON 字段、日志原文保持原样。宿主协议见 [SKILL-CONTRACT.md](../SKILL-CONTRACT.md)。

## 执行链

1. [jira-log-downloader](jira-log-downloader/SKILL.md)：默认由 `jira-log-downloader/scripts/jira_log_downloader.py` 的无位置参数 JSON 入口下载工单描述、日志和视频。同源 HTTPS、拒绝重定向、流式预算、不覆盖、不解压；外链留在 `unavailable`，不会自动回退位置参数 CLI 或不安全下载器。
2. 宿主 `src/prepare.py`：ZIP/TAR/GZIP 解到派生目录，保留原始归档。拒绝路径穿越、链接、超限、嵌套归档及不支持的 7z。
3. [proguard](proguard/SKILL.md)：`mapping_adapter.py` 用精确构建清单获取 mapping；`decode_adapter.py` 复用 R8Retracer 并保留逐行来源。反混淆不等于解密；原 `deobfuscate.py` CLI 保留，但其旧 TLS/自动选择行为不作为自动宿主入口。
4. [jira-crash](jira-crash/SKILL.md)：Java/Kotlin、native signal/abort/tombstone 分析；根因必须带可核验日志引用。混淆必须先还原，缺 symbols 不猜源码位置。
5. [llm-anr](llm-anr/README.md)：当前副本已包含固定版本的 ANR 证据提取、分类、专项分析、过程重建、测试和文档。使用 `scripts/anr_to_ai.py` 生成独立 `anr_ai_context/`，填写各分组分析槽位后用 `scripts/reconstruct_anr.py` 刷新重建产物；专项技能位于 `llm-anr/skills/`。宿主自动流程仍需配置固定 `anrRoot` 和符合 JSON 契约的真实 `skills.anr.command` 适配器；未配置时不能把 `prompts/anr.md` 或脚本帮助输出冒充 Agent 结果。
6. [jira-bugfix](jira-bugfix/SKILL.md)：`repair` 阶段加载此规范及 `prompts/repair.md`，只产出最小 diff，由宿主校验、应用并实际验证。其历史 frontmatter `name: bugfix` 保留兼容。
7. [git-commit](git-commit/SKILL.md)：`scripts/commit.py` 提交隔离分支中本次源码/测试/必要配置，排除文档、记录、日志、秘密和产物；保留 hooks/签名，不推送。
8. [bugfix-record](bugfix-record/SKILL.md)：`scripts/adapter.py` 复用 `scripts/bugfix_records.py` 的路径、UTF-8 八列格式与追加能力。文件加锁，精确重复不重写，冲突保留旧行并失败。
9. [jira-comment](jira-comment/SKILL.md) 规定提交代码、保存 bugfix 记录后的独立评论阶段；宿主随后由 `jira-bugfix/scripts/comment_adapter.py` 执行，使用环境凭据、TLS、超时和真实 comment ID/正文 readback。旧 `jira-bugfix/scripts/bugfix_actions.py` CLI 继续独立提供 `add-comment`。
10. 用户明确要求走单时才用 [jira-ready-to-release](jira-ready-to-release/SKILL.md) 的 `scripts/transition_adapter.py`。包内 `jira-ready-to-release/scripts/jira_actions.py` 和 `scripts/presets.json` 保留；适配器复用预设和本地提测单回写，不调用 `submit-resolve`。

Workflow 任务中心的只读 ANR 节点使用 [`workflow-llm-anr`](workflow-llm-anr/README.md) 的固定版本本地 JSON 适配器。这不改变上述独立 CLI 的 `skills.anr.command` 契约。

## 人工确认

`run` 只分析不改源码；用户确认原因后 `repair <run> --confirm` 修改并验证，不提交；用户确认修改后 `commit <run> --confirm` 才按提交、记录、评论顺序执行，其中评论遵循 [jira-comment](jira-comment/SKILL.md)。任何一步都不 push，也不自动走单。

模型资料阶段 `bugfix` 仍只返回四字段 JSON，写动作由三个独立 command 执行。独立交互式 Skill 的局部授权不会扩大宿主阶段权限。每个写阶段先持久化 pending，未知结果标 unknown，禁止自动重发。

## 兼容资源

- 日志过滤工具 `log_filter.py`/`.bat` 仅用于后续日志处理，不负责下载。
- [jira-comment](jira-comment/SKILL.md) 生成提交后的 Jira comment 正文并定义评论边界；生成文本不等于发出请求或完成验证。
- 原独立 Python 包仍可按各自 SKILL.md 使用；新 JS 适配器需要本目录的宿主 `src/`，不宣称可脱离 Agent 单独复制。
- 不绕过 Workflow TaskEffects/Gate；需要主应用业务时仍走真实宿主授权接口。`--confirm` 不是其替代。
