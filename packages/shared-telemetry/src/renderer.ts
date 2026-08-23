// 渲染进程日志转发占位（日志分册 §6.3 跨进程关联）：
// renderer 侧 console 劫持后调用本函数，主进程以 logger=renderer.<模块> 落盘。
import { createLogger } from "./logger";
import type { LogLevel } from "./logger";

export function forwardRendererLog(
  moduleName: string,
  level: LogLevel,
  message: string,
  meta?: Record<string, unknown>,
): void {
  const log = createLogger("renderer." + moduleName);
  if (level === "fatal") log.fatal(meta ?? {}, message);
  else log[level](meta ?? {}, message);
}
