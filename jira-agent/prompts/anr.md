# ANR 诊断

读取输入工单、构建身份和已还原日志，返回 `{summary,hypotheses,videoEvidence,limitations}`，不修改源码。

- 确认 ANR 原因、进程、时间和发生时线程快照；区分 input dispatch、broadcast、service、provider 等超时触发。
- 从主线程追踪锁持有者、Binder 对端、I/O、同步等待或长计算，检查可见的线程间依赖。单帧 `nativePollOnce`、主线程空闲或缺少匹配 trace 不能直接证明应用无问题。
- 关联 CPU、调度、GC、内存及系统压力时注明证据范围；仅凭一段栈不能断言等待时长或锁循环已经成立。
- 每个候选为 `{cause,confidence,evidence}`，`confidence` 为 0 到 1；使用逐字匹配的 `{path,startLine,endLine,quote}` 展示超时原因和阻塞链关键片段。
- trace 抓取时间偏移、栈缺失、版本或 mapping 不明、无法确认锁拥有者等写入 `limitations`，不补造线程、时长或结论。

未查看真实视频帧时 `videoEvidence` 为空。区分“观察到卡住”“系统报告 ANR”和“已确认根因”，不要把初步推断当复现验收。
