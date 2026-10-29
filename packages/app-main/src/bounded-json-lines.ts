import { TextDecoder } from "node:util";

/** Byte-bounded newline framing; a split UTF-8 sequence is decoded only at LF. */
export class JsonLineDecoder {
  private buffer = Buffer.alloc(0);
  private length = 0;
  private discarding = false;
  private ended = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  constructor(
    private readonly maxBytes: number,
    private readonly onLine: (line: string) => void,
    private readonly onError: (error: Error) => void,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("maxBytes must be a positive safe integer");
    }
  }

  push(chunk: Buffer | string): void {
    if (this.ended) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let start = 0;
    while (start < bytes.length && !this.ended) {
      const newline = bytes.indexOf(10, start);
      const end = newline === -1 ? bytes.length : newline;
      if (!this.discarding) {
        const size = this.length + end - start;
        if (size > this.maxBytes) {
          this.length = 0;
          this.discarding = true;
          this.onError(new Error(`JSON line exceeds ${this.maxBytes} bytes`));
        } else {
          if (size > this.buffer.length) {
            const capacity = Math.min(this.maxBytes, Math.max(size, 256, this.buffer.length * 2));
            const next = Buffer.allocUnsafe(capacity);
            this.buffer.copy(next, 0, 0, this.length);
            this.buffer = next;
          }
          bytes.copy(this.buffer, this.length, start, end);
          this.length = size;
        }
      }
      if (newline === -1) break;
      if (!this.discarding) {
        const frame = this.buffer.subarray(0, this.length);
        this.length = 0;
        let line: string | undefined;
        try {
          line = this.decoder.decode(frame);
        } catch {
          this.onError(new Error("JSON line contains invalid UTF-8"));
        }
        if (line !== undefined) this.onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
      }
      this.discarding = false;
      start = newline + 1;
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    const incomplete = this.length > 0 && !this.discarding;
    this.length = 0;
    this.buffer = Buffer.alloc(0);
    if (incomplete) this.onError(new Error("Incomplete JSON line at end of input"));
  }
}
