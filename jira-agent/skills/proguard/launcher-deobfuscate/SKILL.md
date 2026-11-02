# Launcher 崩溃日志反混淆（launcher-deobfuscate）

## 功能

输入一个 Launcher 版本号（或直接给提测单号）和一段崩溃日志，自动完成端到端反混淆：

1. 用 JQL 在 Jira 找到该版本对应的「应用提测单(Jenkins)」；也可用 `--from-defect <单号>` 跳过查询直接指定；
2. 读取该单的「预发布路径」字段（`customfield_11106`）；
3. 从预发布路径下载 `tclWithQuickstepPhoneRelease_mapping.zip`（可换名）；
4. 解压出 `mapping.txt`，按 R8 风格解析（支持行号区间、内联帧展开和合成 lambda 类名）；
5. 反混淆传入的日志，输出反混淆结果。

## 触发场景

- 「用 v10.xxxx 版本的映射文件反混淆这段日志」
- 「这个 Launcher 版本崩溃了，帮我还原堆栈」
- 「根据版本号下载映射文件并还原崩溃堆栈」

## 使用方式

脚本为本技能目录下的 `deobfuscate.py`，只依赖 Python 标准库。
凭据从项目根目录 `local.properties` 的 `remote.sign.username` / `remote.sign.password`
读取（Jira 与 teleweb 域账号共用同一套）。

```bash
# 从文件读取日志（按版本号查提测单）
python3 jira-agent/skills/proguard/launcher-deobfuscate/deobfuscate.py \
    v10.2634.01.1701.G01.1 --log-file crash.log

# 直接指定提测单号，跳过版本查询
python3 jira-agent/skills/proguard/launcher-deobfuscate/deobfuscate.py \
    --from-defect LAUNCHER-22999 --log-file crash.log

# 直接传入日志文本
python3 jira-agent/skills/proguard/launcher-deobfuscate/deobfuscate.py \
    v10.2634.01.1701.G01.1 --log "	at oy0.run(...:170)"

# 从标准输入读取日志，结果写入文件
python3 jira-agent/skills/proguard/launcher-deobfuscate/deobfuscate.py \
    v10.2634.01.1701.G01.1 --out result.log < crash.log
```

## 参数

| 参数 | 说明 | 默认 |
|------|------|------|
| `version`（位置参数） | Launcher 版本号，如 `v10.2634.01.1701.G01.1` | 与 `--from-defect` 二选一 |
| `--from-defect` / `--issue` | 直接指定提测单号（如 `LAUNCHER-22999`），跳过版本查询 | 与 `version` 二选一 |
| `--log-file` | 崩溃日志文件路径 | 三选一 |
| `--log` | 直接传入的日志文本 | 三选一 |
| （标准输入管道） | 无 `--log-file/--log` 时从标准输入读取 | 三选一 |
| `--out` | 反混淆结果输出文件 | 标准输出 |
| `--mapping-name` | 映射归档文件名 | `tclWithQuickstepPhoneRelease_mapping.zip` |
| `--out-dir` | 映射文件下载与解压目录 | `<cwd>/mapping/<version>` |
| `--cwd` | 项目根目录（读 local.properties） | 当前目录 |
| `--project` | Jira 项目 | `TclLauncher` |
| `--issue-type` | Jira 工单类型 | `应用提测单(Jenkins)` |
| `--force` | 强制重新下载映射文件（默认复用已下载的文件） | 关 |
| `--user` / `--password` | 覆盖凭据（默认读 local.properties） | — |

## 实现要点

- **查单**：`summary ~ "<带点版本串>"` 会因全文索引分词而失效，脚本改用
  `text ~ "<version>"` 全文匹配，再对结果做本地精确子串过滤，命中多个时取最新并告警。
- **下载**：teleweb 返回 `401 Basic realm="Entry Domain account"`，需域账号 Basic 认证；
  用 `OP_LEGACY_SERVER_CONNECT` 兼容旧版 Apache 的 TLS 重新协商。已下载且 zip 有效则复用。
- **堆栈还原**：
  - 行号落入成员 `obf_start:obf_end` 区间时映射回源码行；
  - 同一（方法、行号）的多条映射即 R8 内联链，逐帧展开（如 lambda 函数体与真正的崩溃点）；
  - 合成 lambda 类（`$$ExternalSyntheticLambda`，无成员映射）只还原类名并标注；
  - 帧行支持 logcat 前缀（`... E AndroidRuntime: \tat ...`），原样保留前缀；
  - 异常消息行只反混淆「带包名的完整混淆类名」，不动 `null`/`on`/`invoke` 等普通词。
  - 为节省内存，只对日志中出现的候选混淆类建立成员索引（类名映射仍全量）。

## 依赖

仅 Python 标准库（urllib / ssl / zipfile / base64 / json / re），无需 pip 安装。
