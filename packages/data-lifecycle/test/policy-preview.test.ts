import { describe, expect, it } from "vitest";
import {
  createDataLifecyclePolicy,
  createRetentionPreview,
  createRetentionPreviewFromPort,
  DEFAULT_DATA_LIFECYCLE_POLICY,
} from "../src";
import type { LifecycleResource } from "../src";

const NOW = new Date("2026-09-15T00:00:00.000Z");

function resource(
  id: string,
  kind: LifecycleResource["kind"],
  overrides: Partial<LifecycleResource> = {},
): LifecycleResource {
  return {
    id,
    kind,
    bytes: 10,
    createdAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("data lifecycle policy", () => {
  it("covers all twelve lifecycle classes with conservative defaults", () => {
    expect(Object.keys(DEFAULT_DATA_LIFECYCLE_POLICY.rules)).toHaveLength(12);
    expect(DEFAULT_DATA_LIFECYCLE_POLICY.rules.logs).toMatchObject({
      mode: "automatic",
      retentionDays: 7,
      maxBytes: 500 * 1024 * 1024,
    });
    expect(DEFAULT_DATA_LIFECYCLE_POLICY.rules.reports.mode).toBe("permanent");
    expect(DEFAULT_DATA_LIFECYCLE_POLICY.rules["source-index"]).toEqual({
      mode: "manual",
      recovery: "rebuildable",
    });
    expect(DEFAULT_DATA_LIFECYCLE_POLICY.rules.attachments).toEqual({
      mode: "manual",
      recovery: "rebuildable",
    });
    expect(DEFAULT_DATA_LIFECYCLE_POLICY.rules.audit.mode).toBe("manual");
    expect(DEFAULT_DATA_LIFECYCLE_POLICY.rules.workspaces).toMatchObject({
      mode: "automatic",
      retentionDays: 30,
      softDelete: true,
    });
    expect(DEFAULT_DATA_LIFECYCLE_POLICY.rules.backups.keepLatest).toBe(3);
  });

  it("merges overrides without dropping unspecified category policy", () => {
    const policy = createDataLifecyclePolicy({
      autoCleanup: false,
      rules: { workspaces: { retentionDays: 14 } },
    });
    expect(policy.autoCleanup).toBe(false);
    expect(policy.rules.workspaces.retentionDays).toBe(14);
    expect(policy.rules.logs.mode).toBe("automatic");
    expect(policy.rules.reports.mode).toBe("permanent");
    expect(policy.rules.cases.mode).toBe("manual");
    expect(policy.rules.audit.mode).toBe("manual");
    expect(policy.rules.tickets.mode).toBe("permanent");
  });

  it("rejects executable automatic policies without a threshold", () => {
    expect(() =>
      createDataLifecyclePolicy({ rules: { diagnostics: { mode: "automatic" } } }),
    ).toThrow("diagnostics automatic retention needs a threshold");
  });
});

describe("retention preview", () => {
  it("previews expiration, permanent/manual retention, active protection, and unmanaged protection", () => {
    const resources = [
      resource("log-old", "logs", { createdAt: "2026-09-01T00:00:00.000Z", bytes: 20 }),
      resource("log-new", "logs", { createdAt: "2026-09-14T00:00:00.000Z", bytes: 30 }),
      resource("workspace-old", "workspaces", {
        taskState: "TERMINAL",
        terminalAt: "2026-08-01T00:00:00.000Z",
        bytes: 40,
      }),
      resource("workspace-running", "workspaces", {
        taskState: "RUNNING",
        terminalAt: "2026-08-01T00:00:00.000Z",
        bytes: 50,
      }),
      resource("report", "reports", { bytes: 60 }),
      resource("audit", "audit", { bytes: 70 }),
      resource("source", "repository-clones", { managed: false, bytes: 80 }),
    ];
    const preview = createRetentionPreview(resources, createDataLifecyclePolicy(), NOW);
    const decisions = Object.fromEntries(
      preview.items.map((entry) => [entry.resource.id, [entry.decision, entry.reason]]),
    );
    expect(decisions).toEqual({
      "log-old": ["delete", "retention-expired"],
      "log-new": ["retain", "within-retention"],
      "workspace-old": ["delete", "retention-expired"],
      "workspace-running": ["protected", "active-task"],
      report: ["retain", "permanent"],
      audit: ["retain", "manual-only"],
      source: ["protected", "unmanaged"],
    });
    expect(preview).toMatchObject({ retainedBytes: 160, deletableBytes: 60, protectedBytes: 130 });
  });

  it("keeps newest backups and removes oldest retained logs until the size cap is met", () => {
    const policy = createDataLifecyclePolicy({
      rules: { logs: { retentionDays: 100, maxBytes: 100 } },
    });
    const preview = createRetentionPreview(
      [
        resource("backup-1", "backups", { versionRank: 1 }),
        resource("backup-2", "backups", { versionRank: 2 }),
        resource("backup-3", "backups", { versionRank: 3 }),
        resource("backup-4", "backups", { versionRank: 4 }),
        resource("log-new", "logs", { createdAt: "2026-09-14T00:00:00.000Z", bytes: 60 }),
        resource("log-old", "logs", { createdAt: "2026-09-13T00:00:00.000Z", bytes: 60 }),
      ],
      policy,
      NOW,
    );
    expect(preview.items.find((entry) => entry.resource.id === "backup-4")).toMatchObject({
      decision: "delete",
      reason: "beyond-keep-latest",
    });
    expect(preview.items.find((entry) => entry.resource.id === "log-old")).toMatchObject({
      decision: "delete",
      reason: "over-size-limit",
    });
    expect(preview.items.find((entry) => entry.resource.id === "log-new")?.decision).toBe("retain");
  });

  it("can obtain inventory through a host-owned port", async () => {
    const preview = await createRetentionPreviewFromPort(
      {
        listResources: async () => [
          resource("old-log", "logs", { createdAt: "2020-01-01T00:00:00.000Z" }),
        ],
      },
      createDataLifecyclePolicy(),
      NOW,
    );
    expect(preview.items[0].decision).toBe("delete");
  });

  it("disables automatic deletion globally and protects workspaces lacking terminal evidence", () => {
    const disabled = createRetentionPreview(
      [resource("old-log", "logs", { createdAt: "2020-01-01T00:00:00.000Z" })],
      createDataLifecyclePolicy({ autoCleanup: false }),
      NOW,
    );
    expect(disabled.items[0]).toMatchObject({ decision: "retain", reason: "manual-only" });

    const missingTerminal = createRetentionPreview(
      [resource("workspace", "workspaces", { taskState: "TERMINAL" })],
      createDataLifecyclePolicy(),
      NOW,
    );
    expect(missingTerminal.items[0]).toMatchObject({
      decision: "protected",
      reason: "missing-terminal-time",
    });
  });
});
