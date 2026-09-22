import { describe, expect, it } from "vitest";
import { cspFor } from "../src/renderer-security";

describe("renderer CSP", () => {
  it("keeps scripts self-contained and blocks embedded/active content", () => {
    const policy = cspFor();
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).not.toContain("script-src 'unsafe-inline'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("form-action 'self'");
    expect(policy).toContain("media-src 'none'");
  });

  it("allows only the explicitly configured development origin and matching websocket", () => {
    expect(cspFor("http://127.0.0.1:5173/")).toContain(
      "connect-src 'self' http://127.0.0.1:5173 ws://127.0.0.1:5173",
    );
    expect(cspFor("https://127.0.0.1:5173/")).toContain(
      "connect-src 'self' https://127.0.0.1:5173 wss://127.0.0.1:5173",
    );
    expect(cspFor("file:///tmp/untrusted.html")).toBe(cspFor());
    expect(cspFor("not a url")).toBe(cspFor());
  });
});
