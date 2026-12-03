import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeLogs, describeLogArtifacts, verifyLogArtifacts } from "../src/log-analyzer";

const dirs: string[] = [];

function temporaryDirectory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-log-"));
  dirs.push(dir);
  return dir;
}

function writeRepeated(file: string, targetBytes: number, chunk: Buffer): void {
  const descriptor = fs.openSync(file, "w");
  try {
    let written = 0;
    while (written < targetBytes) {
      const length = Math.min(chunk.length, targetBytes - written);
      fs.writeSync(descriptor, chunk, 0, length);
      written += length;
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Log Analyzer（S13）", () => {
  it("样例日志产出结构化证据（验收项）", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(
      path.join(dir, "logcat.log"),
      [
        "08:12:33.000 I/System: start",
        "08:12:33.100 E/AndroidRuntime: FATAL EXCEPTION: main",
        "08:12:33.101 E/AndroidRuntime: java.lang.NullPointerException",
        "08:12:33.102 E/AndroidRuntime:   at com.mx.LaunchTask.run(LaunchTask.kt:87)",
        "08:12:33.103 E/AndroidRuntime: HTTP 503 upstream",
      ].join("\n"),
    );
    const { evidence, files } = await analyzeLogs(dir);
    expect(files).toHaveLength(1);
    expect(evidence.exceptionType).toContain("NullPointerException");
    expect(evidence.stackFrames).toContain("LaunchTask.kt:87");
    expect(evidence.keywords).toContain("FATAL");
    expect(evidence.errorCodes).toContain("HTTP 503");
    expect(evidence.summary).toContain("FATAL");
  });

  it.each(["device.txt", "device.log.gz"])("rejects a TSD-encrypted %s before parsing it", async (name) => {
    const dir = temporaryDirectory();
    fs.writeFileSync(path.join(dir, name), "%TSD-Header-###%\0FATAL EXCEPTION");

    await expect(analyzeLogs(dir, {})).rejects.toMatchObject({
      code: "E_VALIDATION",
      message: expect.stringContaining(`日志文件受 TSD 加密保护：${name}`),
    });
  });

  it("拒绝指向外部目录的日志根符号链接", async () => {
    const parent = temporaryDirectory();
    const external = path.join(parent, "external");
    const linkedRoot = path.join(parent, "task-root");
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, "external.log"), "FATAL external content");
    fs.symlinkSync(external, linkedRoot, "dir");

    await expect(analyzeLogs(linkedRoot)).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("在校验后、打开前替换日志文件为符号链接时 fail closed", async () => {
    const dir = temporaryDirectory();
    const file = path.join(dir, "safe.log");
    const external = path.join(dir, "external.log");
    fs.writeFileSync(file, "safe log content");
    fs.writeFileSync(external, "FATAL EXCEPTION external secret");

    const canonicalFile = fs.realpathSync(file);
    let swapped = false;
    const swapBeforeOpen = ((candidate: fs.PathLike, flags: string | number, mode?: number) => {
      if (!swapped && candidate === canonicalFile) {
        swapped = true;
        fs.rmSync(file);
        fs.symlinkSync(external, file, "file");
      }
      return mode === undefined
        ? fs.openSync(candidate, flags)
        : fs.openSync(candidate, flags, mode);
    }) as typeof fs.openSync;

    await expect(analyzeLogs(dir, { _openSync: swapBeforeOpen })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
  });

  it("private artifact descriptor rejects directory replacement, inventory injection, and same-inode mutation", async () => {
    const dir = temporaryDirectory();
    const log = path.join(dir, "artifact.log");
    fs.writeFileSync(log, "abcdefgh");
    const descriptor = describeLogArtifacts(dir);

    fs.writeFileSync(log, "12345678");
    expect(() => verifyLogArtifacts(descriptor)).toThrow(/内容与下载快照不匹配/);

    fs.writeFileSync(log, "abcdefgh");
    const fresh = describeLogArtifacts(dir);
    fs.writeFileSync(path.join(dir, "injected.log"), "FATAL injected");
    await expect(analyzeLogs(dir, { _expectedArtifact: fresh })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });

    fs.rmSync(path.join(dir, "injected.log"));
    const old = `${dir}-old`;
    fs.renameSync(dir, old);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, "artifact.log"), "FATAL replacement");
    await expect(analyzeLogs(dir, { _expectedArtifact: fresh })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
  });

  it("gz 日志流式解压分析", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(
      path.join(dir, "crash.log.gz"),
      zlib.gzipSync("FATAL tombstone\nNullPointerException\n"),
    );
    const { evidence } = await analyzeLogs(dir);
    expect(evidence.exceptionType).toContain("NullPointerException");
    expect(evidence.keywords).toContain("FATAL");
  });

  it("跨读取块和超长单行仍提取结构化证据", async () => {
    const dir = temporaryDirectory();
    const file = path.join(dir, "long-line.log");
    const prefix = "x".repeat(64 * 1024 - 5);
    fs.writeFileSync(
      file,
      `${prefix}FATAL EXCEPTION NullPointerException at com.mx.LongLine.kt:321 HTTP 503`,
    );

    const { evidence } = await analyzeLogs(dir);
    expect(evidence.exceptionType).toContain("NullPointerException");
    expect(evidence.stackFrames).toContain("com.mx.LongLine.kt:321");
    expect(evidence.errorCodes).toContain("HTTP 503");
    expect(evidence.summary).toContain("FATAL");
  });

  it("200MiB 日志采用有界流式分析，不保留整文件内容", async () => {
    const dir = temporaryDirectory();
    const file = path.join(dir, "large.log");
    const targetBytes = 200 * 1024 * 1024;
    const chunk = Buffer.alloc(1024 * 1024, 0x78);
    chunk.write("\nFATAL EXCEPTION NullPointerException at com.mx.Stream.kt:987 HTTP 503\n");
    writeRepeated(file, targetBytes, chunk);

    const rssBefore = process.memoryUsage().rss;
    const { evidence, files, stats } = await analyzeLogs(dir, targetBytes + 1);
    const rssDelta = process.memoryUsage().rss - rssBefore;

    expect(files).toEqual([file]);
    expect(evidence.exceptionType).toContain("NullPointerException");
    expect(evidence.stackFrames).toContain("com.mx.Stream.kt:987");
    expect(evidence.errorCodes).toContain("HTTP 503");
    // The durable representation is the authoritative bound; RSS is allocator/runtime noise,
    // so keep only a generous guard against retaining the entire 200 MiB source in memory.
    expect(stats.retainedBytes).toBeLessThanOrEqual(256 * 1024);
    expect(rssDelta).toBeLessThan(160 * 1024 * 1024);
  }, 120_000);

  it("gzip 解压超过上限时跳过且不分析部分内容", async () => {
    const dir = temporaryDirectory();
    const source = Buffer.alloc(1024 * 1024, 0x78);
    source.write("FATAL NullPointerException\n");
    fs.writeFileSync(path.join(dir, "oversized.log.gz"), zlib.gzipSync(source));

    const { evidence } = await analyzeLogs(dir, 512 * 1024);
    expect(evidence.summary).toContain("压缩日志跳过");
    expect(evidence.exceptionType).not.toContain("NullPointerException");
  });

  it("跨多个文件按 aggregate logBytes 流式分析，并仅返回有界持久化片段", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(path.join(dir, "first.log"), `head-first\n${"noise\n".repeat(80)}`);
    fs.writeFileSync(
      path.join(dir, "second.log"),
      `${"middle-noise\n".repeat(80)}FATAL EXCEPTION NullPointerException at com.mx.Aggregate.kt:71\n`,
    );

    const result = await analyzeLogs(dir, {
      softMaxBytes: 256,
      maxRetainedBytes: 512,
      maxRetainedLines: 40,
    });

    expect(result.stats).toMatchObject({
      filesConsidered: 2,
      filesPersisted: 2,
      byteSoftLimitExceeded: true,
    });
    expect(result.evidence.exceptionType).toContain("NullPointerException");
    expect(result.evidence.summary).toContain("流式分段保留");
    expect(result.stats.retainedBytes).toBeLessThanOrEqual(256);
    expect(result.retained.find((item) => item.file.endsWith("second.log"))?.content).toContain(
      "FATAL EXCEPTION",
    );
  });

  it("普通日志超过持久化窗口时保留首尾片段和尾部证据", async () => {
    const dir = temporaryDirectory();
    const file = path.join(dir, "segment.log");
    fs.writeFileSync(
      file,
      `HEAD-MARKER\n${"discarded-middle\n".repeat(100)}FATAL EXCEPTION NullPointerException tail-marker\n`,
    );

    const result = await analyzeLogs(dir, { maxRetainedBytes: 240, maxRetainedLines: 20 });
    const retained = result.retained[0]!;

    expect(result.evidence.exceptionType).toContain("NullPointerException");
    expect(retained).toMatchObject({ segmentedByBytes: true });
    expect(retained.content).toContain("HEAD-MARKER");
    expect(retained.content).toContain("FATAL EXCEPTION");
    expect(retained.content).toContain("log segmented");
    expect(retained.retainedBytes).toBeLessThanOrEqual(240);
  });

  it("gzip 超过软预算时仍分段保留并提取尾部证据", async () => {
    const dir = temporaryDirectory();
    const file = path.join(dir, "segment.log.gz");
    fs.writeFileSync(
      file,
      zlib.gzipSync(
        `GZIP-HEAD\n${"gzip-middle\n".repeat(160)}FATAL EXCEPTION NullPointerException gzip-tail\n`,
      ),
    );

    const result = await analyzeLogs(dir, {
      softMaxBytes: 300,
      maxRetainedBytes: 256,
      maxRetainedLines: 24,
    });

    expect(result.stats.byteSoftLimitExceeded).toBe(true);
    expect(result.evidence.exceptionType).toContain("NullPointerException");
    expect(result.retained[0]).toMatchObject({ segmentedByBytes: true });
    expect(result.retained[0]?.content).toContain("gzip-tail");
  });

  it("soft logBytes independently forces durable segmentation below the normal retained cap", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(
      path.join(dir, "soft-bytes.log"),
      `SOFT-BYTE-HEAD\n${"middle-data\n".repeat(12)}SOFT-BYTE-TAIL\n`,
    );

    const result = await analyzeLogs(dir, {
      softMaxBytes: 96,
      maxRetainedBytes: 2_048,
      maxRetainedLines: 100,
    });
    const retained = result.retained[0]!;

    expect(result.stats.byteSoftLimitExceeded).toBe(true);
    expect(retained).toMatchObject({ segmentedByBytes: true });
    expect(retained.retainedBytes).toBeLessThanOrEqual(96);
    expect(retained.content).toContain("log segmented");
  });

  it("soft logLines independently forces first/last sampling below the normal retained cap", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(
      path.join(dir, "soft-lines.log"),
      `SOFT-LINE-HEAD\n${"middle\n".repeat(12)}SOFT-LINE-TAIL\n`,
    );

    const result = await analyzeLogs(dir, {
      softMaxLines: 5,
      maxRetainedBytes: 2_048,
      maxRetainedLines: 100,
    });
    const retained = result.retained[0]!;

    expect(result.stats.lineSoftLimitExceeded).toBe(true);
    expect(retained).toMatchObject({ sampledByLines: true });
    expect(retained.retainedLines).toBeLessThanOrEqual(5);
    expect(retained.content).toContain("SOFT-LINE-HEAD");
    expect(retained.content).toContain("SOFT-LINE-TAIL");
  });

  it("counts CR, LF, and CRLF consistently and rejects a CR-only hard-line breach", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(path.join(dir, "cr-only.log"), "ONE\rTWO\rTHREE\rFOUR\r");
    await expect(analyzeLogs(dir, { hardMaxLines: 3 })).rejects.toMatchObject({
      code: "E_PAYLOAD_TOO_LARGE",
    });

    fs.writeFileSync(path.join(dir, "mixed.txt"), "ONE\r\nTWO\rTHREE\n");
    const result = await analyzeLogs(dir, { maxRetainedBytes: 1_024, maxRetainedLines: 100 });
    expect(result.retained.find((item) => item.file.endsWith("mixed.txt"))?.sourceLines).toBe(3);
  });

  it("enforces final retained byte and line caps including inserted markers", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(path.join(dir, "strict-cap.log"), `${"line-data\n".repeat(12)}tail`);

    const result = await analyzeLogs(dir, {
      maxRetainedBytes: 24,
      maxRetainedLines: 2,
    });
    const retained = result.retained[0]!;

    expect(retained.retainedBytes).toBeLessThanOrEqual(24);
    expect(retained.retainedLines).toBeLessThanOrEqual(2);
  });

  it("keeps multilingual retained content within every small UTF-8 byte cap", async () => {
    const source = `中文-head🙂\n${"é中🙂-middle\n".repeat(6)}tail-é🙂`;

    for (let maxRetainedBytes = 0; maxRetainedBytes <= 48; maxRetainedBytes += 1) {
      const dir = temporaryDirectory();
      fs.writeFileSync(path.join(dir, "utf8.log"), source);

      const result = await analyzeLogs(dir, {
        maxRetainedBytes,
        maxRetainedLines: 3,
      });
      const retained = result.retained[0]!;
      const actualBytes = Buffer.byteLength(retained.content, "utf8");

      expect(retained.content, `cap=${maxRetainedBytes}`).not.toContain("�");
      expect(actualBytes, `cap=${maxRetainedBytes}`).toBeLessThanOrEqual(maxRetainedBytes);
      expect(retained.retainedBytes, `cap=${maxRetainedBytes}`).toBe(actualBytes);
      expect(result.stats.retainedBytes, `cap=${maxRetainedBytes}`).toBe(actualBytes);
      if (retained.content.includes("[...]")) {
        expect(
          Buffer.byteLength("\n[...]\n", "utf8"),
          `cap=${maxRetainedBytes}`,
        ).toBeLessThanOrEqual(maxRetainedBytes);
      }
      if (retained.content.includes("…")) {
        expect(Buffer.byteLength("\n…\n", "utf8"), `cap=${maxRetainedBytes}`).toBeLessThanOrEqual(
          maxRetainedBytes,
        );
      }
    }
  });

  it("keeps aggregate multilingual retained bytes within the shared allocation", async () => {
    for (let maxRetainedBytes = 0; maxRetainedBytes <= 32; maxRetainedBytes += 1) {
      const dir = temporaryDirectory();
      fs.writeFileSync(path.join(dir, "a.log"), `甲🙂é\n${"中🙂é".repeat(12)}\n甲-tail`);
      fs.writeFileSync(path.join(dir, "b.log"), `乙é🙂\n${"文é🙂".repeat(12)}\n乙-tail`);
      fs.writeFileSync(path.join(dir, "c.log"), `丙🙂中\n${"é🙂中".repeat(12)}\n丙-tail`);

      const result = await analyzeLogs(dir, {
        maxRetainedBytes,
        maxRetainedLines: 2,
      });
      const actualBytes = result.retained.reduce(
        (total, item) => total + Buffer.byteLength(item.content, "utf8"),
        0,
      );

      expect(
        result.retained.every((item) => !item.content.includes("�")),
        `cap=${maxRetainedBytes}`,
      ).toBe(true);
      expect(actualBytes, `cap=${maxRetainedBytes}`).toBeLessThanOrEqual(maxRetainedBytes);
      expect(result.stats.retainedBytes, `cap=${maxRetainedBytes}`).toBe(actualBytes);
      expect(
        result.retained.reduce((total, item) => total + item.retainedBytes, 0),
        `cap=${maxRetainedBytes}`,
      ).toBe(actualBytes);
    }
  });

  it("marks a file as segmented when preallocation already dropped bytes before final weighting", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(path.join(dir, "a.log"), "a".repeat(150 * 1024));
    fs.writeFileSync(path.join(dir, "b.log"), "b".repeat(1024));

    const result = await analyzeLogs(dir, {
      maxRetainedBytes: 256 * 1024,
      maxRetainedLines: 20_000,
    });
    const retained = result.retained.find((item) => path.basename(item.file) === "a.log")!;

    expect(retained.sourceBytes).toBe(150 * 1024);
    expect(retained.retainedBytes).toBeLessThan(retained.sourceBytes);
    expect(retained.segmentedByBytes).toBe(true);
    expect(retained.content).toContain("log segmented");
  });

  it("returns exact retained evidence locations instead of substring-derived provenance", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(path.join(dir, "a.log"), "prefixMain.kt:42suffix\n");
    fs.writeFileSync(path.join(dir, "b.log"), "at Main.kt:42\n");

    const result = await analyzeLogs(dir, { maxRetainedBytes: 1024 });
    const location = result.evidenceLocations.find(
      (item) => item.type === "stack" && item.value === "Main.kt:42",
    );

    expect(location).toMatchObject({ file: path.join(dir, "b.log"), line: 1 });
  });

  it("only exposes agent-visible refs and signals from retained, readable content", async () => {
    const corruptDir = temporaryDirectory();
    fs.writeFileSync(path.join(corruptDir, "corrupt.gz"), "not-a-gzip-stream");
    fs.writeFileSync(
      path.join(corruptDir, "good.log"),
      "FATAL EXCEPTION NullPointerException HTTP 503\n",
    );
    const withCorruptPeer = await analyzeLogs(corruptDir, { maxRetainedBytes: 1_024 });
    expect(withCorruptPeer.evidence.refs).toEqual(["log:good.log"]);
    expect(withCorruptPeer.evidence.exceptionType).toEqual(["NullPointerException"]);

    const unretainedDir = temporaryDirectory();
    fs.writeFileSync(path.join(unretainedDir, "a.log"), "retained but no signal\n");
    fs.writeFileSync(path.join(unretainedDir, "b.log"), "FATAL EXCEPTION NullPointerException\n");
    const withUnretainedSignal = await analyzeLogs(unretainedDir, {
      maxRetainedBytes: 1_024,
      maxRetainedFiles: 1,
    });
    expect(withUnretainedSignal.retained.map((item) => path.basename(item.file))).toEqual([
      "a.log",
    ]);
    expect(withUnretainedSignal.evidence.refs).toEqual(["log:a.log"]);
    expect(withUnretainedSignal.evidence.exceptionType).toEqual([]);
    expect(withUnretainedSignal.evidence.keywords).toEqual([]);
  });

  it("fails closed when structured analysis has only a corrupt gzip input", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(path.join(dir, "corrupt.log.gz"), "not-a-gzip-stream");

    await expect(analyzeLogs(dir, { maxRetainedBytes: 1_024 })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
  });

  it("logLines 软限采样首尾窗口，而硬限拒绝累计分析", async () => {
    const dir = temporaryDirectory();
    fs.writeFileSync(
      path.join(dir, "lines.log"),
      `FIRST-LINE\n${"middle\n".repeat(20)}FATAL EXCEPTION NullPointerException LAST-LINE\n`,
    );

    const sampled = await analyzeLogs(dir, {
      softMaxLines: 5,
      maxRetainedBytes: 1_024,
      maxRetainedLines: 4,
    });
    expect(sampled.stats.lineSoftLimitExceeded).toBe(true);
    expect(sampled.retained[0]).toMatchObject({ sampledByLines: true });
    expect(sampled.retained[0]?.content).toContain("FIRST-LINE");
    expect(sampled.retained[0]?.content).toContain("LAST-LINE");
    expect(sampled.evidence.exceptionType).toContain("NullPointerException");

    await expect(analyzeLogs(dir, { hardMaxLines: 5 })).rejects.toMatchObject({
      code: "E_PAYLOAD_TOO_LARGE",
    });
  });
});
