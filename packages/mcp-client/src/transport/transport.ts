// 传输抽象：send（请求/通知）+ onMessage（响应与通知回调）+ close。
import type { JsonRpcMessage } from "../types";

export interface Transport {
  start(): Promise<void>;
  send(msg: JsonRpcMessage): Promise<void>;
  cancelRequest?(id: number | string): void;
  onMessage(cb: (msg: JsonRpcMessage) => void): void;
  onClose(cb: (err?: Error) => void): void;
  close(): Promise<void>;
}
