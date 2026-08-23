// TraceContext：AsyncLocalStorage 传播 + withSpan 自动计时（日志分册 §6）。
import { AsyncLocalStorage } from "node:async_hooks";

export interface TraceMeta {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  taskId?: string;
  phase?: string;
}

export interface SpanRecord {
  type: "span";
  traceId?: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTs: number;
  endTs: number;
  durationMs: number;
  status: "ok" | "failed";
  attributes?: Record<string, unknown>;
}

export interface SpanEmitter {
  emit(span: SpanRecord): void;
}

const als = new AsyncLocalStorage<TraceMeta>();

export function currentTrace(): TraceMeta | undefined {
  return als.getStore();
}

export async function runWithTrace<T>(meta: TraceMeta, fn: () => Promise<T>): Promise<T> {
  return als.run(meta, fn);
}

export function childTrace(meta: Partial<TraceMeta>): TraceMeta {
  return { ...(als.getStore() ?? {}), ...meta };
}

let emitter: SpanEmitter | undefined;
export function setSpanEmitter(e: SpanEmitter | undefined): void {
  emitter = e;
}

let spanSeq = 0;

export async function withSpan<T>(
  name: string,
  fn: (span: { setAttribute(k: string, v: unknown): void }) => Promise<T>,
  opts?: { emitter?: SpanEmitter },
): Promise<T> {
  const parent = als.getStore();
  const spanId = "sp_" + name.replace(/[^A-Za-z0-9]/g, "_") + "_" + ++spanSeq;
  const startTs = Date.now();
  const attributes: Record<string, unknown> = {};
  const store: TraceMeta = { ...(parent ?? {}), spanId, parentSpanId: parent?.spanId };
  const setAttribute = (k: string, v: unknown): void => {
    attributes[k] = v;
  };
  let status: "ok" | "failed" = "ok";
  try {
    return await als.run(store, () => fn({ setAttribute }));
  } catch (err) {
    status = "failed";
    throw err;
  } finally {
    const endTs = Date.now();
    const span: SpanRecord = {
      type: "span",
      traceId: parent?.traceId,
      spanId,
      parentSpanId: parent?.spanId,
      name,
      startTs,
      endTs,
      durationMs: endTs - startTs,
      status,
      attributes,
    };
    (opts?.emitter ?? emitter)?.emit(span);
  }
}
