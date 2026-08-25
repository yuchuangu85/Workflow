// MCP 自然语言查询的提示词模板库。
//
// 每条文案都对齐 packages/app-main/src/jira-mcp-source.ts 里的 NL_INTENT_RULES，
// 保证点选后生成的是真实 JQL 子句而不是整句全文匹配。改动文案时同步核对规则，
// 否则模板会静默退化成关键词检索。
//
// 只收录检索类模板：创建工单、修改状态、加评论、生成周报、根因分析不在此列——
// MCP 查询最终落到 jira_search 的 JQL 检索，执行不了写操作和生成类任务。

export interface McpPromptGroup {
  /** i18n 键，同时作为分组标题。 */
  title: string;
  /** 模板原文，直接作为 i18n 键使用（与项目既有中文键风格一致）。 */
  prompts: string[];
}

export const MCP_PROMPT_GROUPS: readonly McpPromptGroup[] = [
  {
    title: "我的工作",
    prompts: [
      "查询我当前负责的所有 Jira 任务",
      "查看我还没有完成的 Jira",
      "有哪些任务等待我处理",
      "列出分配给我的所有任务",
    ],
  },
  {
    title: "未解决与优先级",
    prompts: [
      "查询我名下未解决的 Jira",
      "查询我名下高优先级未完成的任务",
      "查询我名下最高优先级的问题",
    ],
  },
  {
    title: "Bug 与缺陷",
    prompts: [
      "查询我的 Bug",
      "查询我名下未完成的缺陷",
      "查找和 Launcher 崩溃相关的问题",
      "查询 ANR 相关 Jira",
      "查找性能优化相关 Bug",
    ],
  },
  {
    title: "最近变化",
    prompts: [
      "查看最近一周有变化的 Jira",
      "最近两周我负责的 Jira",
      "今天有哪些 Jira 更新",
      "最近 30 天我名下的问题",
    ],
  },
  {
    title: "迭代",
    prompts: ["查看当前 Sprint 的任务", "当前迭代我负责的任务", "当前 Sprint 我还没有完成的任务"],
  },
  {
    title: "模块与关键词",
    prompts: [
      "查找和 Launcher 相关的问题",
      "查询 Launcher 崩溃相关的缺陷",
      "最近一周 Launcher 相关的更新",
    ],
  },
];

/** 弹窗顶部的写法建议。 */
export const MCP_PROMPT_FORMAT_HINT = "推荐写法：目标 + 对象 + 补充信息（时间、优先级、负责人）";

/** 组合示例，演示多个条件可以写在同一句里。 */
export const MCP_PROMPT_COMBINED_EXAMPLE = "查询最近两周我负责的 Launcher 性能相关 Jira";
