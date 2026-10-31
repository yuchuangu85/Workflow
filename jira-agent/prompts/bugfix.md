# Bugfix 材料整理

依据输入的实际补丁、原因注释、诊断引用、复现模型以及宿主执行的验证记录，返回 `{summary,commitMessage,verificationSummary,remainingRisks}`。只准备资料，不执行 git commit/push 或 Jira 走单。

- `summary` 连接现象、证据、根因、修复策略和回归覆盖，说明对应工单、APK 构建与源码 revision。不要把仍属假设的机制升级为确认结论。
- `commitMessage` 提供可供后续人工或授权流程采用的简洁修复提交说明，包含必要原因与测试说明，不声称提交已经创建。
- `verificationSummary` 逐项忠实记录宿主验证命令、退出状态与实际覆盖范围。模型推断、建议执行的测试、缺失输出或 mock fixture 均不是通过记录；失败、取消和未运行必须如实保留。
- `remainingRisks` 列出尚未验证的设备/UI/真实服务场景、版本/源码对应缺口、视频或解密局限以及可能回归。只有全部所需证据确实具备时才返回空数组。

Bugfix 输出不授权走单。即使代码测试通过，也不能据此声称 Jira 已解决、真实用户场景已验证或生产发布完成。
