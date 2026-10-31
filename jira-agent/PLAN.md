# 独立 Jira Agent 实施清单

## 范围与边界

- 新增内容只放在 `jira-agent/`，不修改既有 GUI、TaskRunner 或未提交修复。
- Node.js 内置模块实现独立 CLI，不需要 Electron、Workflow owner host 或新增 npm 依赖。
- 输入 Jira 单号，原始日志和视频保存到 `download/<KEY>/<run-id>/raw/`，不覆盖历史下载。
- 显式配置真实 Skill：download、inspect、mapping、decode、crash、anr、general、video、reconstruct、repair、bugfix、transition。
- Skill 可使用 `SKILL.md` + Claude CLI，或可信本地命令的 JSON stdin/stdout 适配器。工具许可不是 OS 沙箱；不复制桌面凭据、不绕过 CLI 权限。
- 版本/包名/build 与 mapping 精确匹配；混合版本分别处理；反混淆与真正加密解密分开，不臆造算法。
- 分析必须引用可核验的日志行/视频帧，区分事实、假设、已验证复现与待验证复现。
- 修复与原因注释在隔离 worktree 完成；宿主应用补丁并运行配置的回归/验证命令，不能仅信任模型声称测试通过。
- 默认不 commit、不 push、不修改 Jira。后期走单单独调用已配置 Skill，显式确认一次；未知写结果禁止自动重发。

## 工作项

- [x] CLI/config/Skill 进程契约与 doctor。
- [x] 下载清单、大小/路径/hash/日志引用校验。
- [x] 版本识别 -> mapping -> 解码 -> 专家/视频分析 -> 场景/复现模型的编排及契约。
- [x] 隔离 worktree、补丁与注释、真实命令验证、bugfix 产物。
- [x] 独立运行目录、持久状态、走单排他锁、失败状态及延后走单。
- [x] fixture 全链路与拒绝路径回归测试。
- [x] README、示例配置、Agent 指令、可执行用法和验证记录。

## 待用户实际环境接入（不以 fixture 替代）

- [ ] 实际源码 Git 目录、对应 APK revision 和项目验证命令。
- [ ] 用户现有下载（尤其评论/网盘链接）、mapping、解密、bugfix、走单 Skill 路径及输入输出适配。
- [ ] 真实 Jira/私有 mapping 服务/模型账户端到端。
- [ ] 真实故障录屏、设备复现、修复 APK 的验收。
- [ ] 组织要求的 commit/push、设备验收及 Jira 工作流前置条件；本实现不自动执行提交/推送。

## 验收

使用本地 fixture Skill 和临时 Git 仓库执行从工单到补丁/验证/报告的端到端测试，覆盖多版本、证据伪造、目录逃逸、失败验证、隔离与未知走单结果。对真实 Jira、私有 mapping 服务、真实 APK/设备/视频解码与模型账户的验证单独记录，不用 fixture 代替。
