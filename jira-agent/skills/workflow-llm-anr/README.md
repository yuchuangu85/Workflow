# Workflow 只读 ANR 适配器

Workflow 复用固定版本 `llm-anr`（见 `upstream.json`）的 `build_ai_context` 和事件重建。宿主在私有进程中通过 stdin 传递 `workflow.llm-anr.v1` 请求，只包含工单号、证据 ID、已核验文本和 SHA-256。Python 不联网、不写工单、不读取 Git，stdout 仅回传分类、带日期的 ANR 锚点、可归属的时间线和原始行坐标；不会输出原始日志或本机路径。主进程复核坐标、日期和每组锚点。缺少唯一可归属的线程栈时，报告标证据缺口；缺少可信 ANR 锚点或原始坐标时不降级成 Crash 成功。

- 入口：`scripts/anr_adapter.py`，Python 3.12+。生产只使用打包的适配器和库；`--engine-root` 是开发者本地验证选项，不接受 IPC 传入。
- 打包：`node scripts/prepare-llm-anr.mjs` 校验 `jira-agent/skills/llm-anr` 中每个声明文件。完整 Git 工作树使用子模块；当前版本见 `upstream.json`，不跟随远端 HEAD。在 Windows 上使用已有的固定提交重新装配时，不需要重新拉取日志或修改原始日志。
- Python 契约测试：`python -B jira-agent/skills/workflow-llm-anr/scripts/test_anr_adapter.py jira-agent/skills/llm-anr`。
- Electron 测试：先构建主进程和渲染器，然后 `pnpm --filter @jira/app-main test:task-jira-analysis-smoke --mixed`。
- 非独立 CLI 的 `skills.anr.command`，不能将两种 stdin 契约互换。此期不运行 ANR 的自由文本模型分析槽位，不进行根因验证或真实设备回放。
