export interface SseEvent {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

export interface SseParserOptions {
  maxEventBytes: number;
}

export class SseParser {
  private buffer = "";
  private eventType = "";
  private dataLines: string[] = [];
  private eventId: string | undefined;
  private retryMs: number | undefined;
  private eventBytes = 0;

  constructor(
    private readonly onEvent: (event: SseEvent) => void,
    private readonly options: SseParserOptions,
  ) {}

  feed(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const lf = this.buffer.indexOf("\n");
      const cr = this.buffer.indexOf("\r");
      let end = -1;
      let separatorLength = 1;
      if (lf >= 0 && (cr < 0 || lf < cr)) {
        end = lf;
      } else if (cr >= 0) {
        end = cr;
        if (this.buffer[cr + 1] === "\n") separatorLength = 2;
        else if (cr === this.buffer.length - 1) return;
      }
      if (end < 0) {
        if (this.eventBytes + Buffer.byteLength(this.buffer, "utf8") > this.options.maxEventBytes) {
          throw new Error("SSE 事件超过大小限制");
        }
        return;
      }
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + separatorLength);
      this.consumeLine(line);
    }
  }

  end(): void {
    if (this.buffer) {
      const line = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = "";
      this.consumeLine(line);
    }
    this.dispatch();
  }

  private consumeLine(line: string): void {
    this.eventBytes += Buffer.byteLength(line, "utf8") + 1;
    if (this.eventBytes > this.options.maxEventBytes) {
      throw new Error("SSE 事件超过大小限制");
    }
    if (line === "") {
      this.dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.eventType = value;
    else if (field === "data") this.dataLines.push(value);
    else if (field === "id" && !value.includes("\0")) this.eventId = value;
    else if (field === "retry" && /^\d+$/.test(value)) {
      const retryMs = Number(value);
      if (!Number.isNaN(retryMs)) this.retryMs = retryMs;
    }
  }

  private dispatch(): void {
    if (this.dataLines.length > 0 || this.eventId !== undefined || this.retryMs !== undefined) {
      this.onEvent({
        event: this.eventType || "message",
        data: this.dataLines.join("\n"),
        ...(this.eventId !== undefined ? { id: this.eventId } : {}),
        ...(this.retryMs !== undefined ? { retry: this.retryMs } : {}),
      });
    }
    this.eventType = "";
    this.dataLines = [];
    this.eventId = undefined;
    this.retryMs = undefined;
    this.eventBytes = 0;
  }
}

export async function consumeSse(
  response: Response,
  onEvent: (event: SseEvent) => boolean | void,
  signal: AbortSignal,
  maxEventBytes: number,
): Promise<void> {
  if (!response.body) throw new Error("SSE 响应缺少响应体");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let stop = false;
  let completed = false;
  const parser = new SseParser(
    (event) => {
      if (onEvent(event) === true) stop = true;
    },
    { maxEventBytes },
  );
  try {
    while (!stop) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) {
        parser.feed(decoder.decode());
        parser.end();
        completed = true;
        return;
      }
      parser.feed(decoder.decode(value, { stream: true }));
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
