# 日志构建身份与故障分流

只读检查输入清单中的原始日志及工单描述，返回宿主指定 schema 的 JSON，不修改、解压或解密文件。

- 从实际日志中寻找 APK `packageName`、`versionName`、`versionCode` 和 `buildId`，引用包含这些值的原文。文件名或工单文字只能作线索，不能替代日志身份。输入 kind=archive 只保留原件身份，不应当作可读日志；使用其 originalPath 对应的派生文本。
- Launcher 的混淆业务帧必须 mappingRequired=true，先经 proguard；不得为绕过缺依赖而标为 false。Native symbols 与 ProGuard 无关。
- 每个不同构建独立生成 `builds` 项：稳定 `id`、身份字段、`logPaths`、`mappingRequired`、`decodeRequired`、`evidence`。未知字段按 schema 允许的空值返回；不要补造版本。无足够身份时保留缺口，不把任意 mapping 认作匹配。
- `mappingRequired` 表示存在需要精确 mapping 还原的混淆堆栈；`decodeRequired` 表示需要解包、解码、retrace 或真正解密后才能分析。日志可直接读并不代表日志中所有堆栈已还原。不要因没有解密工具就把必要处理标成 false。
- 分类为 `crash`、`anr`、`general` 中实际适用项，可多选。Crash 依据异常/信号/崩溃堆栈；ANR 依据超时、ANR 记录或线程转储；无依据不强行分类。
- `videoPaths` 只能列出下载清单中的真实视频，不能从文本中的 URL 伪造本地文件。

所有 `evidence` 使用 `{path,startLine,endLine,quote}`：行号从 1 开始，`quote` 必须逐字匹配对应行。二进制、归档或加密文件不能伪造可读行；缺少可读版本证据时不猜测版本或已完成解密。
