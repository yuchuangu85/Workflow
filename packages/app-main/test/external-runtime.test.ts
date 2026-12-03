import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { FileVault } from "@jira/core-config";
import type { JiraTicket } from "@jira/jira-client";
import type { TaskView } from "../src/handlers";
import { attachDesktopHost, claimApplicationHost, ExternalHostClient } from "../src/external-host";
import { startHeadlessHost } from "../src/external-runtime";
import type { JiraTicketSource } from "../src/jira-mcp-source";

const cleanup: Array<() => void | Promise<void>> = [];
const originalHome = process.env.MX_AGENT_HOME;
const originalDesktopGrants = process.env.MX_AGENT_DESKTOP_GRANTS;
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  if (originalHome === undefined) delete process.env.MX_AGENT_HOME;
  else process.env.MX_AGENT_HOME = originalHome;
  if (originalDesktopGrants === undefined) delete process.env.MX_AGENT_DESKTOP_GRANTS;
  else process.env.MX_AGENT_DESKTOP_GRANTS = originalDesktopGrants;
});

function home() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "external-runtime-"));
  process.env.MX_AGENT_HOME = root;
  delete process.env.MX_AGENT_DESKTOP_GRANTS;
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const ticket: JiraTicket = {
  key: "EXT-1",
  title: "External workflow fixture",
  type: "Bug",
  status: "Open",
  priority: null,
  assignee: null,
  reporter: null,
  project: "EXT",
  components: [],
  labels: [],
  fixVersions: [],
  affectsVersions: [],
  descriptionMd: "A controlled local test",
  environment: null,
  url: "",
  createdAt: "2026-10-28T00:00:00Z",
  updatedAt: "2026-10-28T00:00:00Z",
};
function seed(root: string, task?: { id: string; phase: string; nodeIndex?: number }) {
  const db = openDatabase(path.join(root, "storage.db"));
  new TicketDao(db).upsert({
    ...ticket,
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: ticket.descriptionMd ?? "",
    created_at: ticket.createdAt,
    updated_at: ticket.updatedAt,
  });
  if (task)
    new TaskDao(db).upsert({
      id: task.id,
      ticket_key: ticket.key,
      phase: task.phase,
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      node_index: task.nodeIndex ?? 0,
      created_at: ticket.createdAt ?? ticket.updatedAt,
      updated_at: ticket.updatedAt,
    });
  const row = task ? new TaskDao(db).get(task.id) : undefined;
  db.close();
  return row;
}

async function until(
  client: ExternalHostClient,
  taskId: string,
  predicate: (view: TaskView) => boolean,
) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const view = (await client.call("task.get", { taskId })) as TaskView;
    if (predicate(view)) return view;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Workflow checkpoint timed out");
}

describe("external persistent application runtime", () => {
  it("activates desktop-only control without elevating CLI/MCP, and short connections do not own tasks", async () => {
    const root = home();
    const host = await startHeadlessHost({
      grants: { desktop: ["control", "approve"] },
      runtimeOptions: {
        jiraMcpSource: {
          getIssue: async () => ticket,
          search: async () => [ticket],
          searchPage: async () => ({ issues: [ticket], startAt: 0, total: 1, isLast: true }),
          searchNaturalLanguage: async () => [ticket],
        },
        agentExecution: {
          route: async () => ({ primary: ["test-agent"], confidence: 0.9, reason: "fixture", source: "l1", evidenceRefs: ["ticket"] }),
          analyze: async () => [],
        },
      },
    });
    cleanup.push(() => host.close());
    expect(host.status()).toMatchObject({ background: true, grants: { cli: ["read"], mcp: ["read"], desktop: ["read", "control", "approve"] } });
    const attached = await attachDesktopHost(root);
    const { taskId } = await attached.client.call("task.create", { key: ticket.key }) as { taskId: string };
    const mcp = new ExternalHostClient(root, "mcp");
    const running = await until(mcp, taskId, (view) => view.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(running.live).toBe(true);
    await expect(mcp.call("task.abort", { taskId })).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(new ExternalHostClient(root, "cli").call("task.create", { key: ticket.key })).rejects.toMatchObject({ code: "E_PERMISSION" });
    await attached.client.call("task.approve", {
      taskId,
      approvalId: running.pending!.approvalId,
      decision: "approve",
      payload: { mode: "skip" },
    });
    const db = openDatabase(path.join(root, "storage.db"));
    try {
      const audit = new AuditWriter(db);
      expect(audit.query({ taskId, action: "task.created" })[0].actor).toBe("desktop");
      const approval = audit.query({ taskId, action: "approval.approved" })[0];
      expect(approval.actor).toBe("desktop");
      expect(JSON.parse(approval.payload).decisionSource).toBe("human");
    } finally {
      db.close();
    }
    await attached.client.call("task.abort", { taskId });
    await until(mcp, taskId, (view) => view.status === "ABORTED");
  });

  it("uses independent desktop environment grants but keeps the headless OS Vault locked", async () => {
    const root = home();
    process.env.MX_AGENT_DESKTOP_GRANTS = "configure";
    const host = await startHeadlessHost();
    cleanup.push(() => host.close());
    const attached = await attachDesktopHost(root);
    await expect(attached.client.call("vault.set", { entry: "fixture", value: "fixture-only" }))
      .rejects.toMatchObject({ code: "E_AUTH" });
    await expect(new ExternalHostClient(root, "cli", ["configure"]).call("vault.set", { entry: "fixture", value: "fixture-only" }))
      .rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(fs.existsSync(path.join(root, "vault", "vault.key"))).toBe(false);
    expect(fs.existsSync(path.join(root, "vault", "vault.key.safe"))).toBe(false);
    expect(host.status().background).toBe(false);
  });

  it("shares real workflow gates and Agent routing between separate CLI/MCP clients, with honest audit attribution", async () => {
    const root = home();
    const source: JiraTicketSource = {
      getIssue: vi.fn(async () => ticket),
      search: async () => [ticket],
      searchPage: async () => ({ issues: [ticket], startAt: 0, total: 1, isLast: true }),
      searchNaturalLanguage: async () => [ticket],
    };
    const route = vi.fn(async () => ({
      primary: ["test-agent"],
      confidence: 0.9,
      reason: "fixture",
      source: "l1" as const,
      evidenceRefs: ["ticket"],
    }));
    const host = await startHeadlessHost({
      grants: { cli: ["control", "approve"], mcp: ["control", "approve"] },
      runtimeOptions: { jiraMcpSource: source, agentExecution: { route, analyze: async () => [] } },
    });
    cleanup.push(() => host.close());
    const cli = new ExternalHostClient(root, "cli");
    const mcp = new ExternalHostClient(root, "mcp");
    const { taskId } = (await cli.call("task.create", { key: ticket.key })) as { taskId: string };
    const first = await until(
      mcp,
      taskId,
      (view) => view.pending?.gate === "LOG_DOWNLOAD_DECISION",
    );
    expect(route).not.toHaveBeenCalled();
    await new ExternalHostClient(root, "mcp", ["read"]).call("task.get", { taskId });
    await expect(
      new ExternalHostClient(root, "mcp", ["read"]).call("task.approve", {
        taskId,
        approvalId: first.pending!.approvalId,
        decision: "approve",
        payload: { mode: "skip" },
      }),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    await mcp.call("task.approve", {
      taskId,
      approvalId: first.pending!.approvalId,
      decision: "approve",
      payload: { mode: "skip" },
    });
    const routed = await until(cli, taskId, (view) => view.pending?.gate === "ROUTE_CONFIRM");
    expect(route).toHaveBeenCalledTimes(1);
    expect(routed.output?.route).toBeDefined();
    const timeline = (await cli.call("task.timeline.get", { taskId, afterId: 0, limit: 500 })) as {
      items: unknown[];
      nextCursor: number;
    };
    expect(timeline.items.length).toBeGreaterThan(0);
    expect(timeline.nextCursor).toBeGreaterThan(0);
    const db = openDatabase(path.join(root, "storage.db"));
    try {
      const audit = new AuditWriter(db);
      expect(audit.query({ taskId, action: "task.created" })[0].actor).toBe("cli");
      expect(audit.query({ taskId, action: "log_download.decided" })[0].actor).toBe("mcp");
      const approval = audit.query({ taskId, action: "approval.approved" })[0];
      expect(approval.actor).toBe("mcp");
      expect(JSON.parse(approval.payload).decisionSource).toBe("mcp");
    } finally {
      db.close();
    }
    await cli.call("task.abort", { taskId, reason: "fixture complete" });
    await until(cli, taskId, (view) => view.status === "ABORTED");
  });

  it("starts passive by default without restoring or rewriting RUNNING task checkpoints", async () => {
    const root = home();
    const before = seed(root, { id: "passive-task", phase: "QUERYING" });
    const host = await startHeadlessHost();
    cleanup.push(() => host.close());
    const client = new ExternalHostClient(root, "cli");
    expect(host.status().background).toBe(false);
    const view = (await client.call("task.get", { taskId: "passive-task" })) as TaskView;
    expect(view.live).toBe(false);
    await expect(client.call("task.create", { key: ticket.key })).rejects.toMatchObject({
      code: "E_PERMISSION",
    });
    const db = openDatabase(path.join(root, "storage.db"));
    try {
      expect(new TaskDao(db).get("passive-task")).toEqual(before);
    } finally {
      db.close();
    }
  });

  it("does not create or replace a Vault key without explicit headless file-key opt-in", async () => {
    const root = home();
    const host = await startHeadlessHost({ grants: { cli: ["configure"] } });
    cleanup.push(() => host.close());
    const client = new ExternalHostClient(root, "cli");
    await expect(
      client.call("vault.set", { entry: "fixture", value: "not-a-real-secret" }),
    ).rejects.toMatchObject({ code: "E_AUTH" });
    expect(fs.existsSync(path.join(root, "vault", "vault.key"))).toBe(false);
    expect(fs.existsSync(path.join(root, "vault", "vault.key.safe"))).toBe(false);
    expect(await client.call("vault.list", {})).toEqual([]);
  });

  it("exports persisted terminal reports through the same bounded report handler", async () => {
    const root = home();
    seed(root, { id: "archived-task", phase: "DONE" });
    const host = await startHeadlessHost({ grants: { cli: ["control", "configure"] } });
    cleanup.push(() => host.close());
    const client = new ExternalHostClient(root, "cli");
    const request = { taskId: "archived-task" };
    const html = (await client.call("report.export", request)) as { path: string };
    expect(html.path).toMatch(/\.html$/);
    expect(fs.readFileSync(html.path, "utf8")).toContain("<!DOCTYPE html>");
    await expect(client.call("report.saveConfig", {})).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(client.call("report.saveConfig", { format: "pdf" })).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(client.call("report.saveConfig", { format: "md" })).resolves.toMatchObject({ format: "md" });
    const result = (await client.call("report.export", request)) as { path: string };
    expect(result.path.startsWith(path.join(root, "reports"))).toBe(true);
    expect(result.path).toMatch(/\.md$/);
    expect(fs.readFileSync(result.path, "utf8")).toContain(ticket.key);
  });

  it.each([false, true])(
    "retains host ownership until an in-flight node settles, including abort=%s",
    async (abort) => {
      const root = home();
      seed(root);
      let started!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish!: (value: JiraTicket) => void;
      const pending = new Promise<JiraTicket>((resolve) => {
        finish = resolve;
      });
      const source: JiraTicketSource = {
        getIssue: async () => {
          started();
          return pending;
        },
        search: async () => [],
        searchPage: async () => ({ issues: [], startAt: 0, total: 0, isLast: true }),
        searchNaturalLanguage: async () => [],
      };
      const host = await startHeadlessHost({
        grants: { cli: ["control"] },
        runtimeOptions: { jiraMcpSource: source },
      });
      cleanup.push(() => host.close());
      const client = new ExternalHostClient(root, "cli");
      const { taskId } = (await client.call("task.create", { key: ticket.key })) as {
        taskId: string;
      };
      await entered;
      if (abort) await client.call("task.abort", { taskId });
      let closed = false;
      const closing = host.close().then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(closed).toBe(false);
      expect(() => claimApplicationHost(root, "headless")).toThrow(/已有/);
      finish(ticket);
      await closing;
      const passive = await startHeadlessHost();
      cleanup.push(() => passive.close());
      const view = (await new ExternalHostClient(root, "cli").call("task.get", {
        taskId,
      })) as TaskView;
      expect(view.status).toBe(abort ? "ABORTED" : "PAUSED");
      expect(view.live).toBe(false);
    },
  );

  it("file-key opt-in cannot downgrade or replace a GUI-protected Vault key", async () => {
    const root = home();
    const directory = path.join(root, "vault");
    const vault = new FileVault(directory, {
      keyProtector: {
        name: "fixture-os-protector",
        protect: (key) => Buffer.concat([Buffer.from("protected:"), key]),
        unprotect: (key) => key.subarray(10),
      },
    });
    await vault.set("fixture", "not-a-real-secret");
    const protectedKey = fs.readFileSync(path.join(directory, "vault.key.safe"));
    const host = await startHeadlessHost({ allowFileVault: true, grants: { cli: ["configure"] } });
    cleanup.push(() => host.close());
    await expect(
      new ExternalHostClient(root, "cli").call("vault.set", {
        entry: "other",
        value: "fixture-only",
      }),
    ).rejects.toMatchObject({ code: "E_AUTH" });
    expect(fs.readFileSync(path.join(directory, "vault.key.safe"))).toEqual(protectedKey);
    expect(fs.existsSync(path.join(directory, "vault.key"))).toBe(false);
    expect(await vault.get("fixture")).toBe("not-a-real-secret");
  });
});
