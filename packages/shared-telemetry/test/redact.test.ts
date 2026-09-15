import { describe, expect, it } from "vitest";
import { isSensitiveKey, redactObject, redactText } from "../src/redact";

describe("redact（S3）", () => {
  it("敏感键与 token 模式脱敏", () => {
    expect(isSensitiveKey("Authorization")).toBe(true);
    expect(isSensitiveKey("title")).toBe(false);
    const out = redactObject({
      headers: { authorization: "Bearer abcdefgh12345" },
      body: { token: "glpat-1234567890123" },
    });
    expect(out.headers.authorization).toBe("[REDACTED]");
    expect(out.body.token).toBe("[REDACTED]");
    expect(redactText("key=sk-abcdefghijklmn")).not.toContain("sk-abc");
  });
});

it("递归处理嵌套 Error，并脱敏 Error message、stack 与 cause", () => {
  const cause = new Error("Bearer inner-secret");
  const outer = new Error("request failed: sk-abcdefghijklmn", { cause });
  const out = redactObject({ err: outer }) as { err: { message: string; cause: { message: string } } };

  expect(out.err.message).not.toContain("sk-abcdefghijklmn");
  expect(out.err.message).toContain("[REDACTED]");
  expect(out.err.cause.message).not.toContain("inner-secret");
});

it("覆盖 token 的最短长度与短一位字符串边界", () => {
  const redacted = redactText(
    [
      "sk-abcdefghijkl",
      "ghp_123456789012",
      "glpat-ABCDEFGHIJKL",
      "xoxb_abcdefghijkl",
      "eyJabcdefghij.eyJ0123456789",
      "Bearer 12345678",
    ].join(" "),
  );

  expect(redacted).not.toMatch(/sk-|ghp_|glpat-|xoxb_|eyJ|Bearer/i);
  expect(redacted.match(/\[REDACTED\]/g)).toHaveLength(6);
  expect(
    redactText(
      "sk-abcdefghijk eyJabcdefghi.eyJ012345678 Bearer 1234567",
    ),
  ).toBe("sk-abcdefghijk eyJabcdefghi.eyJ012345678 Bearer 1234567");
});

it("递归处理数组、深层结构和 primitive，且不修改输入", () => {
  const input = {
    values: [null, undefined, 0, false, "Bearer 12345678"],
    nested: { level1: { level2: { level3: { value: "sk-abcdefghijkl" } } } },
  };

  const out = redactObject(input);

  expect(out).not.toBe(input);
  expect(out.values).not.toBe(input.values);
  expect(out.values).toEqual([null, undefined, 0, false, "[REDACTED]"]);
  expect(out.nested.level1.level2.level3.value).toBe("[REDACTED]");
  expect(input.values[4]).toBe("Bearer 12345678");
  expect(input.nested.level1.level2.level3.value).toBe("sk-abcdefghijkl");
});

it("敏感键直接脱敏任意类型的值", () => {
  const out = redactObject({
    apiKey: { nested: "not returned" },
    password: 1234,
    cookie: null,
    safe: "plain text",
  });

  expect(out).toEqual({
    apiKey: "[REDACTED]",
    password: "[REDACTED]",
    cookie: "[REDACTED]",
    safe: "plain text",
  });
});

it("标记对象和数组循环引用，但重复的非循环引用仍分别复制", () => {
  const shared = { value: "Bearer 12345678" };
  const objectCycle: { self?: unknown } = {};
  objectCycle.self = objectCycle;
  const arrayCycle: unknown[] = [];
  arrayCycle.push(arrayCycle);

  const out = redactObject({ sharedA: shared, sharedB: shared, objectCycle, arrayCycle });

  expect(out.objectCycle.self).toBe("[Circular]");
  expect(out.arrayCycle[0]).toBe("[Circular]");
  expect(out.sharedA).toEqual({ value: "[REDACTED]" });
  expect(out.sharedB).toEqual({ value: "[REDACTED]" });
  expect(out.sharedA).not.toBe(out.sharedB);
});

it("处理无 stack、未定义 cause 和自引用 cause 的 Error 边界", () => {
  const withoutDetails = new Error("plain");
  withoutDetails.name = "Bearer 12345678";
  withoutDetails.stack = undefined;
  Object.defineProperty(withoutDetails, "cause", {
    configurable: true,
    enumerable: false,
    value: undefined,
  });

  const selfCaused = new Error("sk-abcdefghijkl");
  selfCaused.cause = selfCaused;

  const out = redactObject({ withoutDetails, selfCaused }) as {
    withoutDetails: Record<string, unknown>;
    selfCaused: { message: string; cause: unknown };
  };

  expect(out.withoutDetails).toEqual({
    name: "[REDACTED]",
    message: "plain",
  });
  expect(out.selfCaused.message).toBe("[REDACTED]");
  expect(out.selfCaused.cause).toBe("[Circular]");
});
