import { afterEach, describe, expect, it, vi } from "vitest";
import { JiraRestClient } from "../src/client";

afterEach(() => vi.unstubAllGlobals());
const client = (): JiraRestClient => new JiraRestClient({ baseUrl: "https://jira.example", tokenProvider: async () => "test" });

describe("Cloud search cursor contract", () => {
  it("rejects a repeated input cursor instead of returning a non-progressing page", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ issues: [], isLast: false, nextPageToken: "same" }));
    vi.stubGlobal("fetch", fetch);
    await expect(client().searchPage("project = MX", { nextPageToken: "same" })).rejects.toMatchObject({ code: "E_SERVER" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a nonterminal page without a next cursor", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>(async () => Response.json({ issues: [], isLast: false })));
    await expect(client().searchPage("project = MX")).rejects.toMatchObject({ code: "E_SERVER" });
  });

  it("preserves cursor tokens through the read-only tool adapter", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ issues: [], isLast: true }));
    vi.stubGlobal("fetch", fetch);
    await client().call("jira.searchPage", { jql: "project = MX", nextPageToken: "cursor+/=" });
    const url = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get("nextPageToken")).toBe("cursor+/=");
  });
});
