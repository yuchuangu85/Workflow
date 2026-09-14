import { TypedError } from "@jira/shared-ipc";

export type LlmTransportCode = "E_ABORTED" | "E_TIMEOUT" | "E_SERVER" | "E_VALIDATION";

/** Safe, transport-owned errors: never include a response body, prompt, argv or secret. */
export class LlmTransportError extends TypedError {
  constructor(
    code: LlmTransportCode,
    message: string,
    readonly policy: { retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(code, message);
    this.name = "LlmTransportError";
  }
  get retryable(): boolean {
    return this.policy.retryable === true;
  }
  get retryAfterMs(): number | undefined {
    return this.policy.retryAfterMs;
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new LlmTransportError("E_ABORTED", "LLM request cancelled");
}
