import { JsonLineDecoder } from "./bounded-json-lines";

export interface ExternalMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface ExternalMcpGateway {
  list(): Promise<ExternalMcpTool[]>;
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_CONCURRENT = 16;
const MAX_QUEUED_MESSAGES = 64;
// Replay detection is bounded too. A client must reconnect once this budget is spent.
const MAX_SESSION_REQUESTS = 16_384;
const CANCELLED = Symbol("cancelled");

type RequestId = string | number;
interface PendingRequest {
  id: RequestId;
  method: string;
  controller: AbortController;
  queued: boolean;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(CANCELLED);
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}

/** Standalone stdio transport. The caller closes input on process shutdown/signals. */
export async function serveExternalMcp(
  gateway: ExternalMcpGateway,
  options: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    maxFrameBytes?: number;
  } = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const maxFrameBytes = options.maxFrameBytes ?? 1024 * 1024;
  let phase: "new" | "initializing" | "ready" = "new";
  let version = VERSIONS[0];
  let catalog: Promise<ExternalMcpTool[]> | undefined;
  let activeCalls = 0;
  let closed = false;
  let writing = false;
  let waitingDrain = false;
  let queuedBytes = 0;
  let seenBytes = 0;
  let advanceWrite: (() => void) | undefined;
  const pending = new Map<RequestId, PendingRequest>();
  const seen = new Set<RequestId>();
  const queue: Array<{ bytes: Buffer; request?: PendingRequest }> = [];
  let finish: (error?: Error) => void = () => undefined;

  function stop(error?: Error): void {
    if (closed) return;
    closed = true;
    input.removeListener("data", onData);
    input.removeListener("end", onEnd);
    input.removeListener("close", onClose);
    input.removeListener("error", onInputError);
    input.pause();
    output.removeListener("drain", onDrain);
    output.removeListener("close", onClose);
    output.removeListener("finish", onClose);
    // A Writable emits its error after invoking a failed write callback.
    setImmediate(() => output.removeListener("error", onOutputError));
    for (const request of pending.values()) request.controller.abort();
    pending.clear();
    seen.clear();
    catalog = undefined;
    queue.length = 0;
    queuedBytes = 0;
    advanceWrite = undefined;
    decoder.end();
    finish(error);
  }

  function pump(): void {
    if (closed || writing) return;
    while (queue[0]?.request?.controller.signal.aborted) {
      queuedBytes -= queue.shift()!.bytes.length;
    }
    const item = queue[0];
    if (!item) return;
    writing = true;
    let written = false;
    advanceWrite = () => {
      if (closed || !written || waitingDrain) return;
      queue.shift();
      queuedBytes -= item.bytes.length;
      if (item.request) pending.delete(item.request.id);
      writing = false;
      advanceWrite = undefined;
      pump();
    };
    try {
      waitingDrain = !output.write(item.bytes, (error?: Error | null) => {
        if (error) {
          stop(error);
          return;
        }
        written = true;
        queueMicrotask(() => advanceWrite?.());
      });
      if (waitingDrain) output.once("drain", onDrain);
    } catch (error) {
      stop(error instanceof Error ? error : new Error("Output write failed"));
    }
  }

  function send(message: Record<string, unknown>, request?: PendingRequest): void {
    if (closed || request?.controller.signal.aborted) return;
    let json: string;
    try {
      json = JSON.stringify(message);
      if (Buffer.byteLength(json, "utf8") > maxFrameBytes) throw new Error("oversized");
    } catch {
      json = JSON.stringify({
        jsonrpc: "2.0",
        id: message.id ?? null,
        error: { code: -32603, message: "Response cannot be serialized within frame limit" },
      });
    }
    const size = Buffer.byteLength(json, "utf8");
    if (
      size > maxFrameBytes ||
      queue.length >= MAX_QUEUED_MESSAGES ||
      queuedBytes + size + 1 > maxFrameBytes * 4
    ) {
      stop();
      return;
    }
    const bytes = Buffer.from(`${json}\n`, "utf8");
    if (request) request.queued = true;
    queue.push({ bytes, request });
    queuedBytes += bytes.length;
    pump();
  }

  function sendError(
    id: RequestId | null,
    code: number,
    message: string,
    request?: PendingRequest,
  ): void {
    send({ jsonrpc: "2.0", id, error: { code, message } }, request);
  }

  function tools(): Promise<ExternalMcpTool[]> {
    catalog ??= Promise.resolve()
      .then(() => gateway.list())
      .then((items) =>
        items.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        })),
      )
      .catch((error: unknown) => {
        catalog = undefined;
        throw error;
      });
    return catalog;
  }

  async function execute(
    request: PendingRequest,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const { method, controller } = request;
    if (method === "initialize") {
      if (phase !== "new") throw new RpcError(-32600, "Already initialized");
      if (
        typeof params.protocolVersion !== "string" ||
        !object(params.capabilities) ||
        !object(params.clientInfo) ||
        typeof params.clientInfo.name !== "string" ||
        typeof params.clientInfo.version !== "string"
      ) {
        throw new RpcError(-32602, "Invalid initialize parameters");
      }
      version = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0];
      phase = "initializing";
      return {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: "workflow", version: "0.1.0" },
      };
    }
    if (method === "ping") return {};
    if (phase !== "ready") throw new RpcError(-32002, "Initialization is not complete");
    if (method !== "tools/list" && method !== "tools/call")
      throw new RpcError(-32601, "Method not found");
    if (method === "tools/list" && params.cursor !== undefined)
      throw new RpcError(-32602, "Pagination is not supported");
    if (
      method === "tools/call" &&
      (typeof params.name !== "string" ||
        (params.arguments !== undefined && !object(params.arguments)))
    ) {
      throw new RpcError(-32602, "Tool name and object arguments are required");
    }
    const available = await waitFor(tools(), controller.signal);
    if (method === "tools/list") return { tools: available };
    if (!available.some((tool) => tool.name === params.name))
      throw new RpcError(-32602, "Unknown tool");
    if (activeCalls >= MAX_CONCURRENT) throw new RpcError(-32000, "Too many active gateway calls");
    activeCalls++;
    let result: unknown;
    try {
      // This signal cancels the RPC wait, never a Workflow task or committed writes.
      const work = Promise.resolve()
        .then(() => {
          if (controller.signal.aborted) throw CANCELLED;
          return gateway.call(
            params.name as string,
            (params.arguments ?? {}) as Record<string, unknown>,
            controller.signal,
          );
        })
        .finally(() => {
          activeCalls--;
        });
      result = await waitFor(work, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw CANCELLED;
      return {
        isError: true,
        content: [
          { type: "text", text: error instanceof Error ? error.message : "Tool execution failed" },
        ],
      };
    }
    const text = typeof result === "string" ? result : (JSON.stringify(result) ?? "null");
    return {
      content: [{ type: "text", text }],
      ...(version !== "2024-11-05" && object(result) ? { structuredContent: result } : {}),
    };
  }

  function onLine(line: string): void {
    if (closed) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    const id = object(message) && requestId(message.id) ? message.id : null;
    if (
      !object(message) ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string" ||
      (Object.hasOwn(message, "id") && id === null) ||
      (message.params !== undefined && !object(message.params))
    ) {
      sendError(id, -32600, "Invalid Request");
      return;
    }
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (!Object.hasOwn(message, "id")) {
      if (message.method === "notifications/initialized" && phase === "initializing")
        phase = "ready";
      if (message.method === "notifications/cancelled" && requestId(params.requestId)) {
        const request = pending.get(params.requestId);
        if (request && request.method !== "initialize") {
          request.controller.abort();
          pending.delete(request.id);
        }
      }
      return;
    }
    if (seen.has(id!)) {
      // Do not send a second response under the original request's identity.
      sendError(null, -32600, "Duplicate request id");
      return;
    }
    const idBytes = typeof id === "string" ? Buffer.byteLength(id, "utf8") : 8;
    if (seen.size >= MAX_SESSION_REQUESTS || seenBytes + idBytes > maxFrameBytes * 4) {
      stop();
      return;
    }
    seen.add(id!);
    seenBytes += idBytes;
    if (pending.size >= MAX_CONCURRENT) {
      sendError(id, -32000, "Too many concurrent requests");
      return;
    }
    const request: PendingRequest = {
      id: id!,
      method: message.method,
      controller: new AbortController(),
      queued: false,
    };
    pending.set(request.id, request);
    void execute(request, params)
      .then(
        (result) => send({ jsonrpc: "2.0", id: request.id, result }, request),
        (error: unknown) => {
          if (error === CANCELLED || request.controller.signal.aborted) return;
          sendError(
            request.id,
            error instanceof RpcError ? error.code : -32603,
            error instanceof RpcError ? error.message : "Internal error",
            request,
          );
        },
      )
      .finally(() => {
        if (!request.queued || request.controller.signal.aborted) pending.delete(request.id);
      });
  }

  const decoder = new JsonLineDecoder(maxFrameBytes, onLine, (error) => {
    sendError(null, -32700, error.message);
    stop();
  });
  function onData(chunk: Buffer | string): void {
    decoder.push(chunk);
  }
  function onEnd(): void {
    decoder.end();
    stop();
  }
  function onClose(): void {
    stop();
  }
  function onInputError(error: Error): void {
    stop(error);
  }
  function onOutputError(error: Error): void {
    stop(error);
  }
  function onDrain(): void {
    waitingDrain = false;
    advanceWrite?.();
  }

  await new Promise<void>((resolve, reject) => {
    finish = (error) => {
      if (error) reject(error);
      else resolve();
    };
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("close", onClose);
    input.once("error", onInputError);
    output.on("error", onOutputError);
    output.once("close", onClose);
    output.once("finish", onClose);
    const inputState = input as NodeJS.ReadableStream & {
      destroyed?: boolean;
      readableEnded?: boolean;
    };
    const outputState = output as NodeJS.WritableStream & {
      destroyed?: boolean;
      writableEnded?: boolean;
    };
    if (
      inputState.destroyed ||
      inputState.readableEnded ||
      outputState.destroyed ||
      outputState.writableEnded
    )
      stop();
  });
}
