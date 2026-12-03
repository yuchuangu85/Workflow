export type ReportExportFormat = "md" | "html";

export const DEFAULT_REPORT_EXPORT_FORMAT: ReportExportFormat = "html";

export interface ReportExportConfig {
  root: string;
  /** Whether the report root, not the format, was explicitly configured. */
  configured: boolean;
  format: ReportExportFormat;
}
