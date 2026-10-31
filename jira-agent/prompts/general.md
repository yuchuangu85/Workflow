# 通用日志诊断

以工单现象为问题边界，读取输入允许的已处理日志和源码线索，返回 `{summary,hypotheses,videoEvidence,limitations}`。

先定位相关进程、时间窗口与业务事件，再分析网络、内存、性能、状态机、输入或生命周期等有证据的候选。避免仅按 `ERROR` 级别或关键词宣判根因；检查前后顺序、重试、恢复和失败传播。

每个候选为 `{cause,confidence,evidence}`，`confidence` 为 0 到 1，证据使用实际文件的 `{path,startLine,endLine,quote}`。明确该证据能证明什么、尚缺什么；时间相关不自动等于因果。原始日志不可读、版本不明、日志丢失或源码不匹配均列入 `limitations`。

没有真实帧输入时 `videoEvidence` 为空。不要伪造指标、用户操作、验证结果或下载成功。只诊断，不执行命令、不改源码、不处理 Jira 状态。
