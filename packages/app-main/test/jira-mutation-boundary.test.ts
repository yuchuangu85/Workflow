import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TicketDao } from "@jira/core-storage";
import { JiraRestClient } from "@jira/jira-client";
import { JiraWorkflowService } from "@jira/task-core";
import { createTicketHandlers } from "../src/handlers";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function root(): string {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), "jira-ipc-receipts-")); roots.push(value); return value;
}
function handlers(idempotencyDir: string) {
  const jira = new JiraRestClient({ baseUrl: "https://jira.example", tokenProvider: async () => "test", idempotencyDir });
  return createTicketHandlers({ tickets: {} as TicketDao, jira, workflow: new JiraWorkflowService({ jira }) });
}

describe("standalone Jira IPC mutation receipts", () => {
  it("rejects missing operation keys before every exposed write", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const api = handlers(root());
    await expect(api.comment({ key: "MX-1", body: "one" })).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(api.clone({ sourceKey: "MX-1" })).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(api.duplicateConfirm({ fromKey: "MX-1", toKey: "MX-2" })).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reuses the completed comment receipt after reconstructing the IPC service", async () => {
    const fetch = vi.fn(async () => Response.json({ id: "101" })); vi.stubGlobal("fetch", fetch);
    const directory = root(); const payload = { key: "MX-1", body: "one", idempotencyKey: "comment-intent-1" };
    expect(await handlers(directory).comment(payload)).toEqual({ commentId: "101" });
    expect(await handlers(directory).comment(payload)).toEqual({ commentId: "101" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("does not replay a response-lost comment after reconstruction", async () => {
    const fetch = vi.fn(async () => { throw new TypeError("response lost after remote apply"); }); vi.stubGlobal("fetch", fetch);
    const directory = root(); const payload = { key: "MX-1", body: "one", idempotencyKey: "uncertain-comment-1" };
    await expect(handlers(directory).comment(payload)).rejects.toMatchObject({ code: "E_SERVER" });
    await expect(handlers(directory).comment(payload)).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("passes stable keys to both duplicate and related link writes", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 201 })); vi.stubGlobal("fetch", fetch);
    const directory = root();
    for (const relation of ["duplicate", "relates"]) {
      const payload = { fromKey: "MX-1", toKey: "MX-2", relation, idempotencyKey: `link-intent-${relation}` };
      await handlers(directory).duplicateConfirm(payload);
      await handlers(directory).duplicateConfirm(payload);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
