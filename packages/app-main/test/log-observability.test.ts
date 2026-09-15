import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FileSink } from "@jira/shared-telemetry";
import { LogObservabilityService } from "../src/log-observability";

describe("LogObservabilityService", () => {
  it("queries bounded JSONL logs with filters, spans and read-time redaction", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-log-query-"));
    const sink = new FileSink({ dir, level: "trace" });
    sink.write("app.main", {
      ts: "2026-09-15T01:00:00.000Z",
      level: "info",
      logger: "app.main",
      traceId: "trace-1",
      taskId: "task-1",
      msg: "started Bearer abcdefghijklmnop",
      apiKey: "top-secret",
    });
    sink.write("mcp.jira", {
      ts: "2026-09-15T02:00:00.000Z",
      level: "error",
      logger: "mcp.jira",
      traceId: "trace-2",
      taskId: "task-2",
      msg: "request failed",
    });
    sink.span({
      type: "span",
      traceId: "trace-1",
      spanId: "span-1",
      name: "tool.logs.query",
      startTs: Date.parse("2026-09-15T01:01:00.000Z"),
      endTs: Date.parse("2026-09-15T01:01:00.020Z"),
      durationMs: 20,
      status: "ok",
      attributes: { authorization: "Bearer abcdefghijklmnop", count: 2 },
    });
    fs.appendFileSync(path.join(dir, "main.log"), "not-json\n");

    const service = new LogObservabilityService({ logsDir: dir, fileSink: sink });
    const filtered = service.query({
      filters: { traceId: "trace-1", kinds: ["log", "span"] },
      range: { from: "2026-09-15T00:00:00.000Z", to: "2026-09-15T03:00:00.000Z" },
      limit: 20,
    });

    expect(filtered.entries).toHaveLength(2);
    expect(filtered.entries.map((entry) => entry.kind).sort()).toEqual(["log", "span"]);
    expect(JSON.stringify(filtered.entries)).not.toContain("top-secret");
    expect(JSON.stringify(filtered.entries)).not.toContain("abcdefghijklmnop");
    expect(JSON.stringify(filtered.entries)).toContain("[REDACTED]");
    expect(filtered.entries.find((entry) => entry.kind === "span")).toMatchObject({
      name: "tool.logs.query",
      durationMs: 20,
      status: "ok",
      sourceFile: "spans.log",
    });
    expect(filtered.invalidLines).toBe(1);
    expect(service.query({ filters: { levels: ["error"], text: "failed" }, limit: 10 }).entries)
      .toEqual([expect.objectContaining({ logger: "mcp.jira", level: "error", taskId: "task-2" })]);
    service.close();
    sink.close();
  });

  it("ingests renderer logs only through the assigned renderer namespace", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-renderer-log-"));
    const sink = new FileSink({ dir, level: "trace" });
    const service = new LogObservabilityService({ logsDir: dir, fileSink: sink });

    const result = service.ingestRenderer({
      module: "settings.ui",
      level: "warn",
      message: "save failed Bearer abcdefghijklmnop",
      traceId: "trace-ui-1",
      taskId: "task-9",
      meta: { logger: "app.main", apiKey: "secret-value", attempt: 2 },
    });

    expect(result.entry).toMatchObject({
      logger: "renderer.settings.ui",
      level: "warn",
      traceId: "trace-ui-1",
      taskId: "task-9",
    });
    const raw = fs.readFileSync(path.join(dir, "renderer.log"), "utf8");
    expect(raw).toContain('"logger":"renderer.settings.ui"');
    expect(raw).toContain('"attempt":2');
    expect(raw).not.toContain("secret-value");
    expect(raw).not.toContain("abcdefghijklmnop");
    expect(raw).not.toContain('"logger":"app.main"');
    expect(() => service.ingestRenderer({ module: "../../escape", level: "info", message: "x" }))
      .toThrow("模块名无效");
    expect(() => service.ingestRenderer({ module: "ui", level: "verbose", message: "x" }))
      .toThrow("级别无效");
    expect(() => service.ingestRenderer({ module: "ui", level: "info", message: "x".repeat(4097) }))
      .toThrow("不能超过");
    service.close();
    sink.close();
  });

  it("streams matching FileSink entries and stops after unsubscribe", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-log-stream-"));
    const sink = new FileSink({ dir, level: "trace" });
    const broadcast = vi.fn();
    const service = new LogObservabilityService({ logsDir: dir, fileSink: sink, broadcast });
    const { streamId } = service.subscribe({ filters: { taskId: "task-stream", levels: ["info"] } });

    sink.write("app.main", {
      ts: new Date().toISOString(),
      level: "info",
      logger: "app.main",
      taskId: "other-task",
      msg: "ignore",
    });
    expect(broadcast).not.toHaveBeenCalled();
    sink.write("app.main", {
      ts: new Date().toISOString(),
      level: "info",
      logger: "app.main",
      taskId: "task-stream",
      msg: "deliver",
    });
    expect(broadcast).toHaveBeenCalledWith("logs.entry", {
      streamIds: [streamId],
      entry: expect.objectContaining({ taskId: "task-stream", message: "deliver" }),
    });

    service.unsubscribe({ streamId });
    broadcast.mockClear();
    sink.write("app.main", {
      ts: new Date().toISOString(), level: "info", logger: "app.main", taskId: "task-stream", msg: "late",
    });
    expect(broadcast).not.toHaveBeenCalled();
    expect(() => service.unsubscribe({ streamId })).toThrow("不存在");
    service.close();
    sink.close();
  });

  it("rejects invalid query ranges and unbounded requests", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-log-invalid-"));
    const service = new LogObservabilityService({ logsDir: dir });
    expect(() => service.query({ limit: 501 })).toThrow("1-500");
    expect(() => service.query({ filters: { levels: ["verbose"] } })).toThrow("级别");
    expect(() => service.query({ range: { from: "later", to: "2026-09-15" } })).toThrow("有效时间");
    expect(() => service.subscribe({ filters: { kinds: ["other"] } })).toThrow("类型");
    expect(() => service.ingestRenderer({ module: "ui", level: "info", message: "x" }))
      .toThrow("不可用");
  });
});
