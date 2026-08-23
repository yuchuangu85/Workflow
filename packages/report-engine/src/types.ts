// 报告数据模型（主设计 §8 N18）：工单信息/证据/根因/方案/验证/commit/走单/审计摘要/时间线。
export interface ReportData {
  ticketKey: string;
  generatedAt: string;
  task: {
    id: string;
    phase: string;
    status: string;
    updatedAt: string;
    lastError?: string;
  };
  ticket?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  hypotheses?: string[];
  suspects?: unknown[];
  plan?: Record<string, unknown>;
  fileChanges?: unknown[];
  diffStat?: string;
  verification?: Record<string, unknown>;
  commit?: Record<string, unknown>;
  walkOrder?: Record<string, unknown>;
  route?: Record<string, unknown>;
  timeline: Array<{ ts: string; action: string; text: string }>;
  auditSummary: { total: number; actions: Array<{ action: string; count: number }> };
}

/** 默认文件名（UI §7.5：文件名默认 <JIRA-KEY>）。 */
export function defaultReportFileName(ticketKey: string, format: "md" | "html"): string {
  return ticketKey + "-analysis-report." + format;
}
