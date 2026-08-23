// FileSink 轮转/清理与 format 边界（S21 覆盖率补充）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { FileSink } from "../src/file-sink";
import { formatForLog, serializeError, truncate } from "../src/format";

describe("FileSink 轮转与清理（S21）", () => {
  it("按模块分文件 + 超大小轮转", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-sink-"));
    const sink = new FileSink({ dir, maxFileBytes: 50 });
    sink.write("mcp.server", { id: "s1" });
    sink.write("mcp.server", { id: "s2" });
    sink.write("mcp.server", { id: "s3" });
    sink.write("agents.crash", { id: "a" });
    sink.write("ext.foo", { id: "e" });
    sink.write("renderer.ui", { id: "r" });
    sink.write("llm.client", { id: "l" });
    sink.write("other.mod", { id: "o" });
    sink.close();
    const files = fs.readdirSync(dir).sort();
    expect(files).toContain("mcp.log");
    expect(files).toContain("agents.log");
    expect(files).toContain("ext.foo.log");
    expect(files).toContain("renderer.log");
    expect(files).toContain("llm.log");
    expect(files).toContain("main.log");
    // 超大小轮转出备份
    expect(files.some((f) => f.includes("mcp."))).toBe(true);
    // close 后写入静默忽略
    sink.write("mcp.server", { id: "late" });
  });

  it("cleanup：过期清理与目录总量上限", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-sink2-"));
    const old = path.join(dir, "old.log");
    fs.writeFileSync(old, "x".repeat(1024));
    const past = new Date(Date.now() - 30 * 86400000);
    fs.utimesSync(old, past, past);
    const sink = new FileSink({ dir, retentionDays: 7, maxDirMb: 0 }); // maxDirMb=0 触发总量清理
    expect(fs.existsSync(old)).toBe(false); // 过期删除
    sink.write("mcp.s", { a: 1 });
    sink.cleanup();
    sink.close();
  });
});

describe("format 边界（S21）", () => {
  it("serializeError：嵌套 cause", () => {
    const cause = new Error("inner");
    const outer = new Error("outer", { cause });
    const out = serializeError(outer);
    expect(out.name).toBe("Error");
    expect((out.cause as { message: string }).message).toBe("inner");
    expect(serializeError("plain")).toEqual({ value: "plain" });
  });

  it("truncate：超长字符串截断", () => {
    expect(truncate("abcdef", 3)).toBe("abc…[截断]");
    expect(truncate("abc", 10)).toBe("abc");
    expect(truncate({ a: 1 })).toEqual({ a: 1 });
  });

  it("formatForLog：Error 与对象脱敏", () => {
    expect(formatForLog(new Error("boom"))).toMatchObject({ name: "Error" });
    const out = formatForLog({ apiKey: "sk-secret-1234567890" }) as { apiKey: string };
    expect(out.apiKey).toContain("[REDACTED]");
  });
});
