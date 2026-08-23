import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { analyzeLogs } from "../src/log-analyzer";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-log-"));

describe("Log Analyzer（S13）", () => {
  it("样例日志产出结构化证据（验收项）", () => {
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
    const { evidence, files } = analyzeLogs(dir);
    expect(files.length).toBe(1);
    expect(evidence.exceptionType).toContain("NullPointerException");
    expect(evidence.stackFrames).toContain("LaunchTask.kt:87");
    expect(evidence.keywords).toContain("FATAL");
    expect(evidence.errorCodes).toContain("HTTP 503");
    expect(evidence.summary).toContain("FATAL");
  });

  it("gz 日志解压分析", () => {
    fs.writeFileSync(
      path.join(dir, "crash.log.gz"),
      zlib.gzipSync("FATAL tombstone\nNullPointerException\n"),
    );
    const { evidence } = analyzeLogs(dir);
    expect(evidence.exceptionType).toContain("NullPointerException");
  });
});
