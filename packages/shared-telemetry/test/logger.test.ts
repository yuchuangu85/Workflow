import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/index";
import { FileSink } from "../src/file-sink";
import { runWithTrace } from "../src/trace";

describe("logger 骨架（S1）", () => {
  it("按模块创建并携带 logger 字段", () => {
    const log = createLogger("core.config");
    expect(log.level).toBeDefined();
    expect(log.bindings()).toMatchObject({ logger: "core.config" });
  });

  it("双写文件并注入 trace、脱敏结构化参数和 Error", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-logger-"));
    const sink = new FileSink({ dir, level: "trace" });
    const log = createLogger("agents.runtime", { fileSink: sink, level: "trace" });

    await runWithTrace({ traceId: "trace-1", taskId: "task-1" }, async () => {
      log.info({ apiKey: "sk-secret-1234567890" }, "started");
      log.error(new Error("Bearer 12345678"), "failed");
    });
    sink.close();

    const content = fs.readFileSync(path.join(dir, "agents.log"), "utf8");
    expect(content).toContain('"traceId":"trace-1"');
    expect(content).toContain('"taskId":"task-1"');
    expect(content).toContain("started");
    expect(content).toContain("failed");
    expect(content).toContain("[REDACTED]");
    expect(content).not.toContain("sk-secret");
    expect(content).not.toContain("Bearer 12345678");
  });
});
