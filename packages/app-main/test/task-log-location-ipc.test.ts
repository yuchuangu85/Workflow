import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspacePaths } from "@jira/core-config";
import { openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { describeLogArtifacts } from "@jira/task-core";
import { ExternalOperationRegistry } from "../src/external-operations";
import { registerIpcHandlers, type IpcRegistrationOptions, type TaskView } from "../src/handlers";
import type { IpcMainHandlePort } from "../src/ipc-security";

const originalHome = process.env.MX_AGENT_HOME;
const roots: string[] = [];
const applications = new Set<ReturnType<typeof registerIpcHandlers>>();

afterEach(async () => {
  try {
    for (const application of applications) {
      await application.close();
      applications.delete(application);
    }
  } finally {
    vi.unstubAllGlobals();
    if (originalHome === undefined) delete process.env.MX_AGENT_HOME;
    else process.env.MX_AGENT_HOME = originalHome;
    while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function registerApplication(options: IpcRegistrationOptions = {}) {
  const registered = new Map<string, Parameters<IpcMainHandlePort["handle"]>[1]>();
  const external = new ExternalOperationRegistry();
  const port: IpcMainHandlePort = {
    handle(channel, listener) {
      registered.set(channel, listener);
      external.handle(channel, listener);
    },
  };
  const application = registerIpcHandlers(port, () => undefined, {
    ...options,
    onAuditReady: (audit) => external.setAudit(audit),
  });
  applications.add(application);
  application.suspend();
  const get = registered.get("task.get")!;
  expect(get).toBeTypeOf("function");
  return { application, external, get };
}

describe("task log location IPC projection", () => {
  it.each(["temporary", "saved"] as const)("exposes a restored %s artifact only to trusted desktop reads, never external or headless reads", async (storage) => {
    const fetch = vi.fn(() => {
      throw new Error("Network requests are forbidden in task log location IPC tests");
    });
    vi.stubGlobal("fetch", fetch);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-task-log-location-ipc-"));
    roots.push(root);
    const home = path.join(root, "home");
    const paths = workspacePaths(home);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(paths.userConfigFile, JSON.stringify({ version: 1 }));
    fs.writeFileSync(path.join(home, "mcp-servers.json"), JSON.stringify({ version: 1, servers: [] }));
    const directory = path.join(paths.root, "attachments", "jira-log-download-ipc-fixture");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(directory, "device.log"), "fixture log content\n", { mode: 0o600 });
    const artifact = describeLogArtifacts(directory);
    let visibleArtifact = artifact;
    if (storage === "saved") {
      const savedDirectory = path.join(root, "configured-downloads", "LOGIPC-1", "logs-fixture");
      fs.mkdirSync(savedDirectory, { recursive: true });
      fs.copyFileSync(path.join(directory, "device.log"), path.join(savedDirectory, "device.log"));
      visibleArtifact = describeLogArtifacts(savedDirectory);
    }
    const taskId = "task-log-location-ipc";
    const ticketKey = "LOGIPC-1";
    const now = Date.now();
    const timestamp = new Date(now).toISOString();
    const db = openDatabase(path.join(home, "storage.db"));
    try {
      new TicketDao(db).upsert({
        key: ticketKey,
        title: "Log location IPC fixture",
        type: "Bug",
        status: "Open",
        priority: null,
        assignee: null,
        reporter: null,
        project: "LOG",
        components: "[]",
        labels: "[]",
        fix_versions: "[]",
        affects_versions: "[]",
        description_md: "Local projection fixture",
        environment: null,
        url: null,
        created_at: timestamp,
        updated_at: timestamp,
      });
      new TaskDao(db).upsert({
        id: taskId,
        ticket_key: ticketKey,
        phase: "LOGS_DOWNLOADED",
        queue_state: "PAUSED_BY_USER",
        workspace: null,
        source_repos: "[]",
        branch: null,
        node_index: 2,
        output_json: JSON.stringify({
          effectProtocolVersion: 1,
          effectAttempt: 0,
          runGeneration: 0,
          logDownloadMode: "automatic",
          logFiles: ["device.log"],
          _logArtifact: artifact,
          ...(storage === "saved" ? { _savedLogArtifact: visibleArtifact, logDownloadStorage: "configured" } : {}),
        }),
        pending_json: JSON.stringify({
          approvalId: "task-log-location-approval",
          gate: "LOG_ANALYSIS",
          payload: { fileCount: 1 },
          createdAt: now,
          expiresAt: now + 60 * 60 * 1000,
        }),
        last_error: null,
        created_at: timestamp,
        updated_at: timestamp,
      });
    } finally {
      db.close();
    }
    process.env.MX_AGENT_HOME = home;

    const trustedEvent = { sender: { id: 1 } };
    const isTrustedDesktopTaskRead = vi.fn((event: unknown) => event === trustedEvent);
    const desktop = registerApplication({ isTrustedDesktopTaskRead });
    const payload = { taskId };
    const trusted = await desktop.get(trustedEvent, payload) as TaskView;
    expect(trusted).toMatchObject({
      taskId,
      live: true,
      phase: "LOGS_DOWNLOADED",
      nodeIndex: 2,
      pending: { gate: "LOG_ANALYSIS" },
      logLocation: { directory: visibleArtifact.directory, temporary: storage === "temporary" },
      output: { logFiles: ["device.log"] },
    });
    expect(trusted.output).not.toHaveProperty("_logArtifact");
    expect(trusted.output).not.toHaveProperty("_savedLogArtifact");
    expect(trusted.output).not.toHaveProperty("logLocation");
    expect(fs.existsSync(path.join(trusted.logLocation!.directory, "device.log"))).toBe(true);

    const expectPrivate = (view: unknown): void => {
      expect(view).toMatchObject({ taskId, live: true, pending: { gate: "LOG_ANALYSIS" } });
      expect(view).not.toHaveProperty("logLocation");
      expect(JSON.stringify(view)).not.toContain(artifact.directory);
      expect(JSON.stringify(view)).not.toContain(visibleArtifact.directory);
      expect(JSON.stringify(view)).not.toContain("_logArtifact");
    };
    const forgedPayload = { taskId, includeLogLocation: true };
    expectPrivate(await desktop.get({ sender: { id: 2 } }, forgedPayload));
    expectPrivate(await desktop.get(undefined, forgedPayload));

    // External authority must win even if the host trust callback accepts every event.
    isTrustedDesktopTaskRead.mockReturnValue(true);
    for (const actor of ["cli", "mcp", "desktop"] as const) {
      expectPrivate(await desktop.external.call("task.get", payload, actor, ["read"]));
      await expect(desktop.external.call("task.get", forgedPayload, actor, ["read"]))
        .rejects.toMatchObject({ code: "E_VALIDATION" });
    }
    expect((await desktop.get(trustedEvent, payload) as TaskView).logLocation)
      .toEqual({ directory: visibleArtifact.directory, temporary: storage === "temporary" });

    await desktop.application.close();
    applications.delete(desktop.application);
    expect(fs.existsSync(artifact.directory)).toBe(true);

    const headless = registerApplication();
    expectPrivate(await headless.get(trustedEvent, forgedPayload));
    expectPrivate(await headless.get(undefined, payload));
    expectPrivate(await headless.external.call("task.get", payload, "cli", ["read"]));
    expect(fetch).not.toHaveBeenCalled();
  });
});
