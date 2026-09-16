// 性能冒烟（S21 验收：日志量级/筛选规模）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { analyzeLogs } from "../src/log-analyzer";

describe("性能冒烟（S21）", () => {
  it("5MB 日志分析 < 2s（大文件截断保护）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-perf-"));
    const file = path.join(dir, "big.log");
    const chunk = "08:12:33 FATAL NullPointerException at LaunchTask.kt:87\n".repeat(200);
    // 5MB
    const target = 5 * 1024 * 1024;
    const repeats = Math.ceil(target / chunk.length);
    fs.writeFileSync(file, chunk.repeat(repeats));
    const start = Date.now();
    const res = await analyzeLogs(dir);
    const elapsed = Date.now() - start;
    expect(res.evidence.exceptionType).toContain("NullPointerException");
    expect(elapsed).toBeLessThan(2000);
  });

  it("超大文件触发大小上限跳过", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-perf2-"));
    const file = path.join(dir, "huge.log");
    fs.writeFileSync(file, "x".repeat(1024 * 1024));
    const res = await analyzeLogs(dir, 512 * 1024);
    expect(res.evidence.summary).toContain("大文件跳过");
  });
});
