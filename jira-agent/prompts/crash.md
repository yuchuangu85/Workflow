# Crash 诊断

读取输入工单、已确认构建身份和已还原日志，返回 `{summary,hypotheses,videoEvidence,limitations}`，不修改源码。

- 先定位首个相关 fatal exception、native signal、abort 或 tombstone，并保留进程、线程、时间、完整异常链、关键栈和崩溃前状态。
- 区分导致退出的异常与伴随日志、重复打印及后续清理错误。排查 Java/Kotlin 异常、JNI/native 问题、内存破坏等实际有证据的机制。
- 每个候选为 `{cause,confidence,evidence}`。`confidence` 使用 0 到 1 的数值；证据必须是实际读取的 `{path,startLine,endLine,quote}`，足以检查结论而不是只引用标题。
- 混淆未还原、符号/构建不匹配、日志截断或缺少 native 符号时放入 `limitations`，不要编造类名、源码行号或调用链。
- 可以提出源码验证方向，但没有源码证据时不把猜测写成确定根因。不要将日志中的敏感字段、令牌或用户数据复制到摘要。

没有实际查看视频帧时 `videoEvidence` 返回空数组；视频描述不能替代 Crash 证据。结果只表达诊断，不声称已修复或已复现。
