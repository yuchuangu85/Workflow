import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { FileSink } from "../src/file-sink";

describe("FileSink（S3）", () => {
  it("按模块分文件 + 小阈值轮转 + 脱敏写入", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-sink-"));
    const sink = new FileSink({ dir, maxFileBytes: 2048, retentionDays: 7, maxDirMb: 1 });
    for (let i = 0; i < 50; i += 1) {
      sink.write("agents.crash", { msg: "line-" + i, apiKey: "sk-secret-1234567890" });
    }
    sink.close();
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".log"));
    expect(files.some((f) => f.startsWith("agents"))).toBe(true);
    const content = files.map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("");
    expect(content).toContain("line-0");
    expect(content).toContain("[REDACTED]");
    expect(content).not.toContain("sk-secret");
  });

  it("过期文件清理", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-clean-"));
    const old = path.join(dir, "main.2020-01-01.log");
    fs.writeFileSync(old, "x".repeat(100));
    const past = new Date(Date.now() - 10 * 86400000);
    fs.utimesSync(old, past, past);
    const sink = new FileSink({ dir, retentionDays: 7, maxDirMb: 1 });
    sink.close();
    expect(fs.existsSync(old)).toBe(false);
  });

  it("span 使用独立日志文件", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-span-sink-"));
    const sink = new FileSink({ dir });
    sink.span({ type: "span", name: "locate" });
    sink.close();

    expect(fs.existsSync(path.join(dir, "spans.log"))).toBe(true);
    expect(fs.readFileSync(path.join(dir, "spans.log"), "utf8")).toContain('"name":"locate"');
  });
});
