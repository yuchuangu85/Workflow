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
