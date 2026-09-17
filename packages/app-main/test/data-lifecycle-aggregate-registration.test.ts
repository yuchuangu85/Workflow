import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workspacePaths } from "@jira/core-config";
import { AuditWriter, openDatabase, TicketDao } from "@jira/core-storage";
import { registerIpcHandlers } from "../src/handlers";
import type { IpcMainHandlePort } from "../src/ipc-security";

const originalHome = process.env.MX_AGENT_HOME;
const roots: string[] = [];

afterEach(() => {
  if (originalHome === undefined) delete process.env.MX_AGENT_HOME;
  else process.env.MX_AGENT_HOME = originalHome;
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("production aggregate lifecycle registration", () => {
  it("wires ticket, audit, and preference inventories into the storage summary", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-aggregate-registration-"));
    roots.push(root);
    const home = path.join(root, "home");
    const paths = workspacePaths(home);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(paths.userConfigFile, JSON.stringify({ version: 1 }));
    fs.writeFileSync(
      path.join(home, "mcp-servers.json"),
      JSON.stringify({ version: 1, servers: [] }),
    );
    const db = openDatabase(path.join(home, "storage.db"));
    new TicketDao(db).upsert({
      key: "MX-PRIVATE",
      title: "private ticket",
      type: "Bug",
      status: "Open",
      priority: null,
      assignee: null,
      reporter: null,
      project: "MX",
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "private description",
      environment: null,
      url: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-09-17T00:00:00.000Z",
    });
    new AuditWriter(db).append({
      actor: "system",
      action: "private.audit",
      payload: { private: "payload" },
    });
    db.close();
    process.env.MX_AGENT_HOME = home;

    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcMain: IpcMainHandlePort = {
      handle(channel, listener) {
        registered.set(channel, listener);
      },
    };
    const application = registerIpcHandlers(ipcMain, () => undefined);

    const summary = (await registered.get("dataLifecycle.storageSummary")?.({}, {})) as {
      categories: Array<{ kind: string; itemCount: number; byteEstimateBasis?: string }>;
    };
    const byKind = Object.fromEntries(summary.categories.map((item) => [item.kind, item]));
    expect(byKind.tickets).toMatchObject({
      itemCount: 1,
      byteEstimateBasis: "logical-bytes",
    });
    expect(byKind.audit.itemCount).toBeGreaterThanOrEqual(1);
    expect(byKind.audit.byteEstimateBasis).toBe("logical-bytes");
    expect(byKind.preferences).toMatchObject({
      itemCount: 2,
      byteEstimateBasis: "filesystem-bytes",
    });
    expect(JSON.stringify(summary)).not.toMatch(
      /MX-PRIVATE|private ticket|private description|private\.audit|private.*payload|mcp-servers/,
    );

    await application.close();
  });
});
