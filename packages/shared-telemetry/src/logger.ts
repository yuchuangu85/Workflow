// 日志工厂（日志分册 §5）：级别解析、会话调级、trace 字段注入、console+file 双 sink。
import { pino, type Logger } from "pino";
import { currentTrace } from "./trace";
import { formatForLog } from "./format";
import type { FileSink } from "./file-sink";

export type { Logger };
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface LoggerOptions {
  level?: LogLevel;
  fileSink?: FileSink;
  consoleStream?: NodeJS.WritableStream;
}

export function resolveLevel(opts?: LoggerOptions): LogLevel {
  if (process.env.MX_AGENT_LOG_LEVEL) return process.env.MX_AGENT_LOG_LEVEL as LogLevel;
  return opts?.level ?? "info";
}

export function createLogger(moduleName: string, opts?: LoggerOptions): Logger {
  const sink = opts?.fileSink;
  const level = resolveLevel(opts);
  const root = pino(
    {
      level,
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime,
      mixin: () => {
        const ctx = currentTrace();
        return ctx ?? {};
      },
      hooks: {
        logMethod(args, method) {
          const wide = args as unknown[];
          if (wide.length > 0 && typeof wide[0] === "object" && wide[0] !== null) {
            wide[0] = formatForLog(wide[0]);
          }
          if (wide.length > 1 && wide[1] instanceof Error) {
            wide[1] = formatForLog(wide[1]);
          }
          method.apply(this, wide as Parameters<typeof method>);
        },
      },
    },
    opts?.consoleStream ?? process.stdout,
  );
  const child = root.child({ logger: moduleName });
  if (sink) {
    // 双写：pino 输出到控制台的同时写文件（单一路径）。
    const writeFile = (levelName: string, args: unknown[]): void => {
      const obj: Record<string, unknown> = {
        ts: new Date().toISOString(),
        level: levelName,
        logger: moduleName,
      };
      const ctx = currentTrace();
      if (ctx) Object.assign(obj, ctx);
      let msg = "";
      for (const a of args) {
        if (typeof a === "string") msg += (msg ? " " : "") + a;
        else if (a instanceof Error) obj.err = formatForLog(a);
        else if (typeof a === "object" && a !== null)
          Object.assign(obj, a as Record<string, unknown>);
      }
      obj.msg = msg;
      sink.write(moduleName, obj);
    };
    for (const lv of ["trace", "debug", "info", "warn", "error", "fatal"] as const) {
      const origFn = child[lv].bind(child);
      child[lv] = ((...args: unknown[]) => {
        writeFile(lv, args);
        (origFn as (...a: unknown[]) => void)(...args);
      }) as Logger[typeof lv];
    }
  }
  return child;
}
