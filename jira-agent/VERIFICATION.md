# 本地验证记录

日期：2026-11-01，macOS，本机 Node / Git / ffmpeg，Claude CLI 版本只读探测为 2.1.308。

## 新增目录范围

本次实现仅新增 `jira-agent/`，既有 GUI/LLM/日志下载修复的未提交文件保持原样；未 commit、未 push。`config.json` 已通过 init 本地创建且被忽略，不含凭据；未填写用户实际源码和私有 Skill。

## 已执行

```bash
cd jira-agent
JIRA_AGENT_REAL_FFMPEG=1 node --test test/*.test.mjs
../node_modules/.bin/eslint bin src skills test
# bin/src/skills/test 内所有 .mjs 均逐个 node --check
node bin/jira-agent.mjs --help
node bin/jira-agent.mjs doctor
```

- 38 项测试通过，无失败/跳过（显式启用本机 ffmpeg 测试）。
- 独立命令行子进程链路：临时 Jira fixture -> 真正创建证据文件 -> 分析 JSON 校验 -> 隔离 Git worktree -> 实际 git apply -> 真实 Node 验证命令 -> bugfix 资料。
- 下载：16 项 mock fetch 测试，覆盖日志/视频、Bearer/Basic、同源、HTTPS、重定向拒绝、大小限额、partial 保留、目录逃逸/符号链接及不覆盖。
- 视频：实际 ffmpeg 生成合成视频并抽出 3 张真实图片，核验帧与时间戳绑定；这不是用户故障视频的分析。
- 多 APK build 分别 mapping/decode；版本串与原文行绑定；拒绝交叉引用、伪造摘录、重用原件冒充解码、plain 冒充 retrace、无效行映射和无帧视频。
- 实际失败验证阻塞 bugfix；验证后新文件/源码变动阻塞走单；prompt-only 走单被拒绝；远端响应丢失记 unknown 并拒绝重发。
- 超时后直接子进程退出、孙进程忽略 SIGTERM 的真实进程组 fixture：升级 SIGKILL 并等待，不遗留测试孙进程。
- 复制目录到仓库外且无 node_modules：CLI help/doctor 正常，证明不依赖 Electron/父 workspace 模块。
- ESLint、JavaScript 语法检查通过；父项目 docs validator 65 份文档通过。新增独立目录不在父 validator 的扫描清单内，其相对链接另行检查。
- doctor 明确 `ready:false`：实际 `sourceRoot`/验证命令未配置；mapping/decode/transition 未接入，未谎报可生产运行。

## 未证明

没有请求真实模型账户、真实 Jira、私有 mapping/解密服务、真实 APK、用户视频或设备。未测试 Windows 进程树强终止、组织级发布/签名/安装矩阵。可信本地 Skill/验证命令与 CLI 工具限制不构成 OS 沙箱。原始 SHA、行引用和 frame 文件检查不独立证明模型因果判断、视频语义或第三方服务回执真实性。
