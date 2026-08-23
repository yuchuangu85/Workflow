// preload 桥骨架（IPC 契约 §2 双形态之一：contextBridge）。
// S0 仅暴露 invoke/on 通道；channel 白名单在 S1~S2 接入 handler 时收紧。
import { contextBridge, ipcRenderer } from "electron";
import type { IpcEnvelope } from "@mx/shared-ipc";

const bridge = {
  invoke: (channel: string, payload: unknown): Promise<unknown> =>
    ipcRenderer.invoke(channel, payload) as Promise<unknown>,
  on: (topic: string, handler: (payload: unknown) => void): (() => void) => {
    const listener = (_event: unknown, envelope: IpcEnvelope): void => {
      if (envelope.kind === "evt" && envelope.topic === topic) handler(envelope.payload);
    };
    ipcRenderer.on(topic, listener);
    return () => ipcRenderer.removeListener(topic, listener);
  },
};

contextBridge.exposeInMainWorld("mxBridge", bridge);
