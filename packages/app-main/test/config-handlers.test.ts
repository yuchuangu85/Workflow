import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createConfigHandlers } from "../src/config-handlers";

const roots: string[] = [];
function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-config-handlers-"));
  roots.push(root);
  return path.join(root, "config.json");
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("config IPC handlers", () => {
  it("returns a redacted validated view and applies a validated patch", () => {
    const configFile = fixture();
    fs.writeFileSync(configFile, JSON.stringify({ version: 1 }));
    const audit: unknown[] = [];
    const handlers = createConfigHandlers({
      configFile,
      audit: (action, payload) => audit.push({ action, payload }),
    });

    expect(handlers.get({ scope: "user" })).toMatchObject({
      scope: "user",
      source: "loaded",
      exists: true,
      config: { version: 1 },
    });
    expect(handlers.set({ scope: "user", patch: { logging: { retentionDays: 9 } } })).toMatchObject({
      applied: true,
      view: { config: { logging: { retentionDays: 9 } } },
    });
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toMatchObject({
      logging: { retentionDays: 9 },
    });
    expect(audit).toEqual([{ action: "config.updated", payload: { scope: "user", path: configFile } }]);
  });

  it("tests patches without writing and rejects unsafe configuration", () => {
    const configFile = fixture();
    fs.writeFileSync(configFile, JSON.stringify({ version: 1 }));
    const handlers = createConfigHandlers({ configFile });
    expect(handlers.test({ scope: "user", patch: { logging: { retentionDays: -1 } } })).toMatchObject({
      ok: false,
    });
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toEqual({ version: 1 });
    expect(() => handlers.set({ scope: "user", patch: { logging: { retentionDays: -1 } } })).toThrow(
      /retentionDays/,
    );
  });

  it("requires a first fingerprint approval and invalidates approval after project changes", () => {
    const configFile = fixture();
    const root = path.dirname(configFile);
    const projectFile = path.join(root, "project", ".mx-jira-agent", "config.json");
    const approvalFile = path.join(root, "project-approvals.json");
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    fs.writeFileSync(projectFile, JSON.stringify({ version: 1, logging: { retentionDays: 7 } }));
    const audits: unknown[] = [];
    const handlers = createConfigHandlers({
      configFile,
      projectFile: () => projectFile,
      projectApprovalFile: approvalFile,
      audit: (action, payload) => audits.push({ action, payload }),
    });

    const pending = handlers.get({ scope: "project" });
    expect(pending.projectApproval).toMatchObject({ state: "pending" });
    expect(() => handlers.set({ scope: "project", patch: { logging: { retentionDays: 8 } } })).toThrow(
      /指纹确认/,
    );

    const approved = handlers.approveProject({ fingerprint: pending.projectApproval?.fingerprint });
    expect(approved.view.projectApproval).toMatchObject({ state: "approved" });
    expect(handlers.set({ scope: "project", patch: { logging: { retentionDays: 8 } } })).toMatchObject({
      applied: true,
    });
    expect(audits).toEqual([
      expect.objectContaining({ action: "config.project.approved" }),
      expect.objectContaining({ action: "config.updated" }),
    ]);

    fs.writeFileSync(projectFile, JSON.stringify({ version: 1, logging: { retentionDays: 9 } }));
    expect(handlers.get({ scope: "project" }).projectApproval).toMatchObject({ state: "changed" });
    expect(() => handlers.set({ scope: "project", patch: { logging: { retentionDays: 10 } } })).toThrow(
      /指纹确认/,
    );
  });

  it("fails closed when project scope is not configured", () => {
    const handlers = createConfigHandlers({ configFile: fixture() });
    expect(() => handlers.get({ scope: "project" })).toThrow(/项目配置/);
  });
});
