// renderer 日志转发（S21 覆盖率补充）。
import { afterEach, describe, expect, it } from "vitest";
import { forwardRendererLog } from "../src/renderer";

describe("forwardRendererLog（S21）", () => {
  afterEach(() => {
    delete process.env.MX_AGENT_LOG_LEVEL;
  });

  it("转发各级别日志不抛错（含 fatal 分支）", () => {
    process.env.MX_AGENT_LOG_LEVEL = "silent";
    expect(() => forwardRendererLog("ui", "info", "hello", { a: 1 })).not.toThrow();
    expect(() => forwardRendererLog("ui", "warn", "w")).not.toThrow();
    expect(() => forwardRendererLog("ui", "fatal", "f")).not.toThrow();
  });
});
