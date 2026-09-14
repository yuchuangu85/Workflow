import { describe, expect, it, vi } from "vitest";
import { JiraRestClient } from "../src/client";

describe("Jira credential transport boundary", () => {
  it.each(["http://jira.example", "http://10.0.0.1", "http://localhost.evil.example", "http://[::ffff:10.0.0.1]"])("rejects cleartext non-loopback %s before resolving a token", (baseUrl) => {
    const tokenProvider = vi.fn(async () => "secret");
    expect(() => new JiraRestClient({ baseUrl, tokenProvider })).toThrow(/HTTPS/);
    expect(tokenProvider).not.toHaveBeenCalled();
  });
  it.each(["http://localhost:8000", "http://127.0.0.1:8000", "http://127.5.6.7", "http://[::1]:8000", "https://jira.example"])("accepts secure or loopback URL %s", (baseUrl) => {
    expect(() => new JiraRestClient({ baseUrl, tokenProvider: async () => "test" })).not.toThrow();
  });
});
