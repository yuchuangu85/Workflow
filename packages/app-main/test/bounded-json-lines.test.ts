import { describe, expect, it, vi } from "vitest";
import { JsonLineDecoder } from "../src/bounded-json-lines";

function decoder(maxBytes = 1024) {
  const lines: string[] = [];
  const errors: Error[] = [];
  return {
    lines,
    errors,
    value: new JsonLineDecoder(
      maxBytes,
      (line) => lines.push(line),
      (error) => errors.push(error),
    ),
  };
}

describe("JsonLineDecoder", () => {
  it("decodes Chinese and emoji only after their fragmented bytes form a complete line", () => {
    const subject = decoder();
    const line = JSON.stringify({ text: "\u4f60\u597d\u4e16\u754c\ud83d\ude80" });
    const bytes = Buffer.from(`${line}\n`, "utf8");
    for (const byte of bytes.subarray(0, -1)) subject.value.push(Buffer.from([byte]));
    expect(subject.lines).toEqual([]);
    subject.value.push(bytes.subarray(-1));
    expect(subject.lines).toEqual([line]);
    expect(JSON.parse(subject.lines[0])).toEqual({ text: "\u4f60\u597d\u4e16\u754c\ud83d\ude80" });
    expect(subject.errors).toEqual([]);
  });

  it("handles multiple frames, empty frames, CRLF, strings, and exact byte limits", () => {
    const subject = decoder(4);
    subject.value.push("\n{}\r\n");
    subject.value.push(Buffer.from("1234\n"));
    subject.value.push("\u4f60\n");
    subject.value.end();
    expect(subject.lines).toEqual(["", "{}", "1234", "\u4f60"]);
    expect(subject.errors).toEqual([]);
  });

  it("bounds UTF-8 bytes rather than JS string length", () => {
    const subject = decoder(4);
    subject.value.push("\u4f60\u597d\n{}");
    expect(subject.errors).toHaveLength(1);
    subject.value.push("\n");
    expect(subject.lines).toEqual(["{}"]);
  });

  it("rejects an oversized chunk without concatenating or allocating its size, then resynchronizes", () => {
    const subject = decoder(8);
    const huge = Buffer.alloc(1024 * 1024, 97);
    const concat = vi.spyOn(Buffer, "concat");
    const allocate = vi.spyOn(Buffer, "allocUnsafe");
    try {
      subject.value.push(huge);
      subject.value.push("discarded");
      subject.value.push("\nok\n");
      expect(concat).not.toHaveBeenCalled();
      expect(allocate.mock.calls.every(([size]) => size <= 8)).toBe(true);
    } finally {
      concat.mockRestore();
      allocate.mockRestore();
    }
    expect(subject.errors).toHaveLength(1);
    expect(subject.errors[0].message).toMatch(/exceeds 8 bytes/);
    expect(subject.lines).toEqual(["ok"]);
  });

  it("rejects oversized fragmented frames before adding a fragment", () => {
    const subject = decoder(4);
    subject.value.push("1234");
    expect(subject.errors).toEqual([]);
    subject.value.push("5\n{}\n");
    expect(subject.errors).toHaveLength(1);
    expect(subject.lines).toEqual(["{}"]);
  });

  it.each([[0xc3, 0x28], [0x80], [0xe4, 0xbd], [0xc0, 0xaf]])(
    "rejects malformed or incomplete UTF-8 bytes %j",
    (...bytes: number[]) => {
      const subject = decoder();
      subject.value.push(Buffer.from([...bytes, 10]));
      subject.value.push("{}\n");
      expect(subject.errors).toHaveLength(1);
      expect(subject.errors[0].message).toMatch(/invalid UTF-8/);
      expect(subject.lines).toEqual(["{}"]);
    },
  );

  it("reports a partial final frame once and ignores input after end", () => {
    const subject = decoder();
    subject.value.push('{"unfinished":');
    subject.value.end();
    subject.value.end();
    subject.value.push("true}\n");
    expect(subject.errors).toHaveLength(1);
    expect(subject.errors[0].message).toMatch(/Incomplete/);
    expect(subject.lines).toEqual([]);
  });

  it("does not report an oversized final frame twice", () => {
    const subject = decoder(2);
    subject.value.push("123");
    subject.value.end();
    expect(subject.errors).toHaveLength(1);
  });

  it("does not report a second error if the consumer ends after invalid UTF-8", () => {
    const errors: Error[] = [];
    const subject = new JsonLineDecoder(
      8,
      () => undefined,
      (error) => {
        errors.push(error);
        subject.end();
      },
    );
    subject.push(Buffer.from([0x80, 10]));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/invalid UTF-8/);
  });

  it("allows the consumer to end the decoder from a callback", () => {
    const lines: string[] = [];
    const subject = new JsonLineDecoder(
      4,
      (line) => {
        lines.push(line);
        subject.end();
      },
      () => subject.end(),
    );
    subject.push("ok\nno\n");
    expect(lines).toEqual(["ok"]);
    const invalid = new JsonLineDecoder(
      1,
      () => {
        throw new Error("unexpected line");
      },
      () => invalid.end(),
    );
    expect(() => invalid.push("xx\nx\n")).not.toThrow();
  });

  it("does not classify exceptions thrown by line consumers as decoding failures", () => {
    const onError = vi.fn();
    const subject = new JsonLineDecoder(
      8,
      () => {
        throw new Error("consumer failure");
      },
      onError,
    );
    expect(() => subject.push("{}\n")).toThrow("consumer failure");
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid limits %s",
    (limit) => {
      expect(
        () =>
          new JsonLineDecoder(
            limit,
            () => undefined,
            () => undefined,
          ),
      ).toThrow(RangeError);
    },
  );
});
