---
name: proguard
description: >-
  按 Launcher 版本号或提测单下载并使用 ProGuard/R8 mapping 还原混淆后的 Launcher 崩溃日志。
  用户要求反混淆、还原崩溃堆栈、按版本下载 mapping 或执行 retrace 时使用。
---

# ProGuard/R8 堆栈反混淆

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

脚本为本技能目录下的 [deobfuscate.py](deobfuscate.py)，只依赖 Python 标准库。当前包名为 `proguard`，目录展平不扩大脚本的实际能力，当前仍面向 Launcher 版本和提测单流程。
凭据从项目根目录 `local.properties` 的 `remote.sign.username` / `remote.sign.password`
读取（Jira 与 teleweb 域账号共用同一套）。

```bash
# 从文件读取日志（按版本号查提测单）
python3 jira-agent/skills/proguard/deobfuscate.py \
    v10.2634.01.1701.G01.1 --log-file crash.log

# 直接指定提测单号，跳过版本查询
python3 jira-agent/skills/proguard/deobfuscate.py \
    --from-defect LAUNCHER-22999 --log-file crash.log

# 直接传入日志文本
python3 jira-agent/skills/proguard/deobfuscate.py \
    v10.2634.01.1701.G01.1 --log "	at oy0.run(...:170)"

# 从标准输入读取日志，结果写入文件
python3 jira-agent/skills/proguard/deobfuscate.py \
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

## 自动宿主适配器

新增 `mapping_adapter.py` / `decode_adapter.py` 实现 stdin/stdout 单 JSON。mapping 使用明确配置的构建清单（四字段精确身份、SHA-256、真实 provenance、path 或白名单 HTTPS URL），不自动挑最新。decode 复用 R8Retracer，逐行保留内联展开来源，只写派生文件。默认 TLS 校验、映射凭据独立 MAPPING_TOKEN、不转发 Jira 密码；来源不足会阻塞。此适配器不执行真正解密或 native 符号化。

## Agent 接入边界

- 当前脚本是位置参数 Python CLI，不是 `jira-agent.skill.v1` 单 JSON 适配器；不能直接替代 `mapping` 或 `decode` 阶段，也不因移动目录自动获得执行权限。
- 使用与故障构建精确匹配的映射文件。脚本按版本或提测单查询到的文件不能单独证明 APK 包名、版本号与构建身份均已匹配，身份不明时停止，不使用邻近版本代替。
- 原始日志保持不变，`--out` 和 `--out-dir` 指向独立派生目录，不覆盖宿主 `raw/` 中的证据。仅在明确授权的可信项目环境中读取凭据、访问 Jira 和下载映射，凭据不得写入输出。
- 保留原脚本的 TLS 与归档处理行为，目录调整不代表这些路径已完成安全强化、真实服务或跨平台验收；脚本当前默认不校验 TLS 证书，不自动作为受控下载器失败后的回退。
- 内置解析器采用 R8 风格映射，不等于官方 retrace 的完整兼容性保证，也不执行真正加密日志的解密。模型说明或局部测试不能代替实际构建匹配、远端下载及还原结果核验。

## 依赖

仅 Python 标准库（urllib / ssl / zipfile / base64 / json / re），无需 pip 安装。
