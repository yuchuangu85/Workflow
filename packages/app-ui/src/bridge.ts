// IPC 桥（IPC 契约 §2 双形态）：Electron 走 preload 暴露的 mxBridge；Web dev 无桥时降级空实现。
export interface BridgeInvokeResult {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

export interface IpcBridge {
  invoke(channel: string, payload: unknown): Promise<BridgeInvokeResult>;
  on(topic: string, handler: (payload: unknown) => void): () => void;
}

interface RawBridge {
  invoke(channel: string, payload: unknown): Promise<unknown>;
  on(topic: string, handler: (payload: unknown) => void): () => void;
}

const electronRaw = (window as unknown as { mxBridge?: RawBridge }).mxBridge;

async function safeInvoke(
  raw: RawBridge,
  channel: string,
  payload: unknown,
): Promise<BridgeInvokeResult> {
  try {
    const data = await raw.invoke(channel, payload);
    return { ok: true, data };
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return {
      ok: false,
      error: { code: e.code ?? "E_INTERNAL", message: e.message ?? String(err) },
    };
  }
}

export function createBridge(): IpcBridge {
  if (electronRaw) {
    return {
      invoke: (channel, payload) => safeInvoke(electronRaw, channel, payload),
      on: (topic, handler) => electronRaw.on(topic, handler),
    };
  }
  // Web dev 形态：无主进程，返回空桥（S16 接入本地 HTTP 桥后替换）。
  return {
    invoke: async () => ({
      ok: false,
      error: { code: "E_CHANNEL_UNKNOWN", message: "Web 形态未接入主进程桥" },
    }),
    on: () => () => undefined,
  };
}
