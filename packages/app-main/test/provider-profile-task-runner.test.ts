import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ProviderProfileStore } from "@jira/core-config";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { JiraRestClient, JiraTicket } from "@jira/jira-client";
import { GateManager } from "@jira/task-core";
import { TaskRegistry } from "../src/task-runner";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-provider-task-"));
const db = openDatabase(path.join(dir, "task.db"));
const tickets = new TicketDao(db);
const tasks = new TaskDao(db);
const audit = new AuditWriter(db);
let localSourceStatus: "unchanged" | "changed" | "invalid" | "unavailable" = "unchanged";

const profileStore = new ProviderProfileStore(path.join(dir, "provider-profiles.json"), [{
  id: "primary",
  name: "Primary",
  source: "native-config",
  transport: "openai-compatible",
  runtime: "none",
  providerName: "primary",
  endpoint: "http://127.0.0.1:9000/v1",
  model: "model-v1",
  enabled: true,
}]);

function ticket(key: string): JiraTicket {
  return {
    key,
    title: "snapshot test",
    type: "Bug",
    status: "Open",
    priority: "P1",
    assignee: null,
    reporter: null,
    project: "MX",
    components: [],
    labels: [],
    fixVersions: [],
    affectsVersions: [],
    descriptionMd: "",
    environment: null,
    url: "",
    createdAt: "2026-09-11T00:00:00.000Z",
    updatedAt: "2026-09-11T00:00:00.000Z",
  };
}

const jira = {
  getIssue: async (key: string) => ticket(key),
  listAttachments: async () => [],
} as unknown as JiraRestClient;

function deps() {
  return {
    tickets,
    tasks,
    audit,
    gate: new GateManager(),
    jira,
    downloadRoot: path.join(dir, "downloads"),
    localAgentSources: {
      check: () => [{ id: "local-codex", sourceStatus: localSourceStatus }],
    },
    providerProfile: {
      capture: () => profileStore.createSnapshot("primary", {
        permissions: ["read"],
        mcpTools: ["source.read"],
        skillIds: [],
        externalDataBoundary: { jira: true, logs: true, source: true, network: false },
      }),
    },
    onEvent: () => undefined,
    upsertTicket: (t: JiraTicket) => tickets.upsert({
      ...t,
      components: JSON.stringify(t.components),
      labels: JSON.stringify(t.labels),
      fix_versions: JSON.stringify(t.fixVersions),
      affects_versions: JSON.stringify(t.affectsVersions),
      description_md: t.descriptionMd,
      created_at: t.createdAt,
      updated_at: t.updatedAt,
    }),
  };
}

afterAll(() => db.close());

describe("Task Provider/Profile snapshot", () => {
  it("captures before queue scheduling and restores the same snapshot instead of current profile", async () => {
    const registry = new TaskRegistry(deps(), { maxConcurrentTasks: 1 });
    const runner = await registry.create("MX-SNAPSHOT-1");
    const snapshot = runner.output.providerProfileSnapshot as { snapshotId: string; profileRevision: number; model?: string };
    expect(snapshot).toMatchObject({ profileRevision: 1, model: "model-v1" });
    expect(tasks.get(runner.state.id)?.output_json).toContain(snapshot.snapshotId);
    expect(audit.query({ taskId: runner.state.id, action: "provider.snapshot.captured" })[0]?.payload).toContain(
      "externalDataBoundary",
    );

    const changed = profileStore.save({
      ...profileStore.get("primary")!,
      model: "model-v2",
      revision: undefined,
      configHash: undefined,
    });
    expect(changed.revision).toBe(2);
    expect((runner.output.providerProfileSnapshot as { model?: string }).model).toBe("model-v1");
    localSourceStatus = "changed";
    expect((runner.output.providerProfileSnapshot as { model?: string }).model).toBe("model-v1");

    const restored = new TaskRegistry(deps(), { maxConcurrentTasks: 1 });
    restored.restorePersisted();
    const restoredRunner = restored.get(runner.state.id)!;
    expect((restoredRunner.output.providerProfileSnapshot as { snapshotId: string }).snapshotId).toBe(snapshot.snapshotId);
    expect((restoredRunner.output.providerProfileSnapshot as { model?: string }).model).toBe("model-v1");
    localSourceStatus = "unchanged";
  });

  it("re-hashes imported local Agent sources before task creation and fails closed on drift", async () => {
    localSourceStatus = "changed";
    const registry = new TaskRegistry(deps(), { maxConcurrentTasks: 1 });
    await expect(registry.create("MX-SOURCE-DRIFT")).rejects.toThrow(/刷新并重新确认/);
    const records = audit.query({ action: "local-agent.source-refresh-required" });
    expect(records.at(-1)?.payload).toContain('"local-codex"');
    expect(records.at(-1)?.payload).toContain('"changed"');
    expect(profileStore.get("primary")?.revision).toBe(2);
    localSourceStatus = "unchanged";
  });
});
