# Skill 命令协议 v1

每次调用一个进程，cwd 默认当前运行目录。stdin 是单 JSON：

```json
{
  "protocol": "jira-agent.skill.v1",
  "role": "mapping",
  "ticketKey": "LAUNCHER-123",
  "ticket": {"key":"LAUNCHER-123","title":"...","description":"..."},
  "artifacts": [],
  "outputDir": "/absolute/current-run/derived/mapping/unique-id",
  "responseSchema": {},
  "build": {
    "id":"app-123","packageName":"com.example.app","versionName":"1.2.3",
    "versionCode":"123","buildId":"exact-build-id",
    "logPaths":["/absolute/current-run/raw/10--main.log"],
    "mappingRequired":true,"decodeRequired":true,"evidence":[]
  }
}
```

完整实际 `responseSchema` 由程序附带，不是示例中的空对象。额外输入按阶段提供。命令适配器自己读取用户现有 Skill 的真实 API/工具契约并转换；程序不会仅凭 `SKILL.md` 猜测 Python 参数或窃取 Workflow 宿主工具。没有隐式脚本扫描与执行。

## 输出

### download

```json
{
  "ticket":{"key":"LAUNCHER-123","title":"标题","description":"实际描述"},
  "files":[
    {"path":"/absolute/current-run/raw/10--main.log","kind":"log","attachmentId":"10"},
    {"path":"/absolute/current-run/raw/11--capture.mp4","kind":"video","attachmentId":"11"}
  ],
  "unavailable":[]
}
```

宿主重算 SHA-256/大小，拒绝目录逃逸、符号链接及空文件。只接受本次 `outputDir` 下的实际原始文件；无 URL 回执代替下载。不要覆盖或删原始附件。若外链、归档缺少安全处理、部分下载失败，明确说明，不自动声称完成。

### inspect / 专家 / video / reconstruct / repair / bugfix

以 `src/schemas.mjs` 和 `prompts/<role>.md` 为准：

- inspect 将每个日志唯一分配给实际 APK build，引用身份原文；选 crash/anr/general，可同时包含多种故障。
- 专家 `hypotheses[].evidence` 使用 `{path,startLine,endLine,quote}`，行号从 1 开始，quote 等于完整行范围的原文。日志有两条相似记录也不能混用文件或行号。
- 视频 `videoEvidence` 使用 `{videoPath,framePath,seconds,observation}`。优先用输入 artifacts 中已提取的 frame；引用的秒数必须与采样记录一致。没有帧不能成功返回视频验收。
- 时间线 `evidenceRefs` 使用 `绝对日志路径:起行-止行` 或 `绝对视频路径@秒数`，必须已经存在于已核验分析结果。
- repair 仅返回 unified diff、原因、注释与测试说明，**不直接修改任何源码**。宿主在隔离 worktree 应用并执行实际验证。
- bugfix 只整理资料，不执行 commit/push、修改代码或走单；应陈述设备/签名/线上未验证事项。

### mapping

```json
{
  "identity":{"packageName":"com.example.app","versionName":"1.2.3","versionCode":"123","buildId":"exact-build-id"},
  "mappingPath":"/absolute/current-run/derived/mapping/id/mapping.txt",
  "provenance":"mapping 服务版本/构建记录或真实回执"
}
```

只获取与该 build 精确匹配的 mapping，四个身份字段与日志提取值必须相等。适配器负责认证和可信版本绑定；宿主可以检查字符串和产物，不能独立证明私有 mapping 服务的真实性。不得把别的 APK 或“最新版本”当匹配。

### decode

```json
{
  "logs":[{
    "path":"/absolute/current-run/derived/decode/id/restored.log",
    "originalPath":"/absolute/current-run/raw/10--main.log",
    "method":"retrace",
    "lineMap":[{"decodedStart":1,"decodedEnd":20,"originalStart":1,"originalEnd":20}]
  }]
}
```

同一个 build 的所有原日志都需要对应输出，保留原文件与哈希，不覆盖。method 为 retrace/decrypt/unpack/plain。R8/ProGuard mapping 反混淆不等于解密，真正加密需要实际算法/密钥和明确授权；密钥不得输出。行映射必须真实，宿主只检查结构与最终原文引用，不独立证明解密/映射算法正确。

### transition

额外输入包含持久化的 `commandId`、`verification`、`bugfix`、`patchSha256`、`source`。适配器必须使用实际 Jira API/既有走单 Skill，遵守项目的审批与提交/推送/设备验收要求，并将 commandId 用于幂等关联。

```json
{"status":"completed","receiptId":"real-service-operation-id","summary":"实际操作及远端结果"}
```

允许 status 为 completed/unknown/rejected。completed 需要非空真实回执；不能从模型自然语言声明成功。pending/unknown 无自动重发恢复命令，必须对账；本地记录不能当 Jira 已完成的独立证明。不得通过此新入口绕过 Workflow 现有 TaskEffects/Gate；需要复用其业务时应使用原宿主授权接口，而不是直接写它的数据库/伪造审批。

## 通用约束

- 命令必须是可信本地程序；它继承显式进程环境，可能含 Jira/模型认证变量，不对恶意脚本提供沙箱。
- stdout 单 JSON；debug/进度只写 stderr，不能夹杂 Markdown/code fence。错误用非零 exit，宿主不会把原始 stderr 拼进异常，避免泄密。
- 不自动重试模型、下载、修复或走单。进程有 timeout、输出上限和取消；原始附件由下载适配器流式写，不走 JSON。
- 逐阶段留存输出和摘要供审阅。不要把凭据、授权头或原始签名 URL 放进结果、provenance、报告及日志。
