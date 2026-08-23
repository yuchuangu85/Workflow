import { describe, expect, it } from "vitest";
import { createLogger } from "../src/index";

describe("logger 骨架（S1）", () => {
  it("按模块创建并携带 logger 字段", () => {
    const log = createLogger("core.config");
    expect(log.level).toBeDefined();
    expect(log.bindings()).toMatchObject({ logger: "core.config" });
  });
});
