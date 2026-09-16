import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeLogs } from "../src/log-analyzer";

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
    const { evidence, files } = await analyzeLogs(dir, targetBytes + 1);
    const rssDelta = process.memoryUsage().rss - rssBefore;

    expect(files).toEqual([file]);
    expect(evidence.exceptionType).toContain("NullPointerException");
    expect(evidence.stackFrames).toContain("com.mx.Stream.kt:987");
    expect(evidence.errorCodes).toContain("HTTP 503");
    expect(rssDelta).toBeLessThan(96 * 1024 * 1024);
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
});
