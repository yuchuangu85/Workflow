// 日志骨架（S1 最小版）：S3 补 Redactor/轮转/trace 上下文。
// logger 模块命名遵守 docs/client-logging-tracing-design.md §5.2。
import { pino, type Logger } from "pino";

export type { Logger };
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

const level = (process.env.MX_AGENT_LOG_LEVEL ?? "info") as LogLevel;

const root = pino({
  level,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
});

export function createLogger(moduleName: string): Logger {
  return root.child({ logger: moduleName });
}
