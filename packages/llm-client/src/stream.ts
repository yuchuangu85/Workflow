import { LlmTransportError, throwIfAborted } from "./errors";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_EVENT_CHARS = 1024 * 1024;

export async function* responseChunks(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new LlmTransportError("E_VALIDATION", "LLM response has no body");
  const cancel = () => void reader.cancel().catch(() => {});
  let size = 0;
  let exhausted = false;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      throwIfAborted(signal);
      const next = await reader.read();
      throwIfAborted(signal);
      if (next.done) {
        exhausted = true;
        return;
      }
      size += next.value.byteLength;
      if (size > MAX_BODY_BYTES)
        throw new LlmTransportError("E_VALIDATION", "LLM response exceeds size limit");
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!exhausted && !signal.aborted) cancel();
    reader.releaseLock();
  }
}

export async function* sseEvents(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = "";
  let trailingCr = false;
  let event = "";
  let data: string[] = [];
  let dataSize = 0;
  function checkSize(size: number): void {
    if (size > MAX_EVENT_CHARS)
      throw new LlmTransportError("E_VALIDATION", "LLM stream event exceeds size limit");
  }
  function decode(chunk?: Uint8Array): string {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch {
      throw new LlmTransportError("E_VALIDATION", "LLM stream is not valid UTF-8");
    }
  }
  for await (const chunk of responseChunks(response, signal)) {
    let text = decode(chunk);
    if (!text) continue;
    if (trailingCr && text.startsWith("\n")) text = text.slice(1);
    trailingCr = text.endsWith("\r");
    let start = 0;
    for (const ending of text.matchAll(/\r\n?|\n/g)) {
      line += text.slice(start, ending.index);
      start = ending.index + ending[0].length;
      checkSize(line.length);
      if (!line) {
        if (data.length || event === "error") yield { event, data: data.join("\n") };
        event = "";
        data = [];
        dataSize = 0;
      } else {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
        if (field === "data") {
          dataSize += value.length + 1;
          checkSize(dataSize);
          data.push(value);
        } else if (field === "event") {
          event = value;
        }
        line = "";
      }
    }
    line += text.slice(start);
    checkSize(line.length);
  }
  decode(); // Reject an incomplete UTF-8 sequence; EOF does not dispatch a partial SSE event.
}
