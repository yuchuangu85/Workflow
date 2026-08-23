// 编码规范 §3：分层错误。能力层抛带码错误，编排层转 UserError。
import type { IpcErrorCode } from "./protocol";

export class TypedError extends Error {
  constructor(
    public readonly code: IpcErrorCode,
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "TypedError";
  }
}
