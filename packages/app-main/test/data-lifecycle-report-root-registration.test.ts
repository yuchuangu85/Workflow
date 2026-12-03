import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workspacePaths } from "@jira/core-config";
import { registerIpcHandlers } from "../src/handlers";
import type { IpcMainHandlePort } from "../src/ipc-security";

const originalHome = process.env.MX_AGENT_HOME;
const roots: string[] = [];

afterEach(() => {
  if (originalHome === undefined) delete process.env.MX_AGENT_HOME;
  else process.env.MX_AGENT_HOME = originalHome;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("production report lifecycle wiring", () => {
  it("keeps the configured external report root outside manual cleanup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-report-lifecycle-registration-"));
    roots.push(root);
    const home = path.join(root, "home");
    const externalReports = path.join(root, "external-reports");
    const paths = workspacePaths(home);
    const defaultReportDirectory = path.join(paths.reports, "MX-100");
    const defaultReport = path.join(defaultReportDirectory, "report.md");
    const externalReport = path.join(externalReports, "customer-report.md");
    fs.mkdirSync(defaultReportDirectory, { recursive: true });
    fs.mkdirSync(externalReports, { recursive: true });
    fs.writeFileSync(defaultReport, "owned");
    fs.writeFileSync(externalReport, "external");
    fs.writeFileSync(
      paths.userConfigFile,
      JSON.stringify({ version: 1, workspace: { reports: { root: externalReports } } }),
    );
    process.env.MX_AGENT_HOME = home;

    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcMain: IpcMainHandlePort = {
      handle(channel, listener) {
        registered.set(channel, listener);
      },
    };
    const application = registerIpcHandlers(ipcMain, () => undefined, {
      confirmManualCleanup: async () => true,
    });
    const reportConfig = await registered.get("report.getConfig")?.({}, {});
    expect(reportConfig).toEqual({ root: externalReports, configured: true, format: "html" });

    const preview = await registered.get("dataLifecycle.manualCleanup.preview")?.({}, {}) as {
      candidateCount: number;
      totalBytes: number;
      inventoryDigest: string;
      inventory: Array<{ handle: string; kind: string; bytes: number }>;
    };
    const reportCandidate = preview.inventory.find((item) => item.kind === "reports");
    expect(reportCandidate).toMatchObject({ kind: "reports", bytes: 5 });
    expect(JSON.stringify(preview)).not.toContain("MX-100");
    expect(JSON.stringify(preview)).not.toContain("customer-report");
    expect(JSON.stringify(preview)).not.toContain(root);

    await expect(
      registered.get("dataLifecycle.manualCleanup.confirm")?.({}, {
        inventoryDigest: preview.inventoryDigest,
        handles: [reportCandidate!.handle],
        confirmed: true,
      }),
    ).resolves.toEqual({ status: "completed", erasedCount: 1, totalBytes: 5 });

    expect(fs.existsSync(defaultReportDirectory)).toBe(false);
    expect(fs.existsSync(externalReport)).toBe(true);
    await application.close();
  });

  it("fails closed when the default report root is replaced after preview", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-report-lifecycle-root-replacement-"));
    roots.push(root);
    const home = path.join(root, "home");
    const externalReports = path.join(root, "external-reports");
    const paths = workspacePaths(home);
    const defaultReportDirectory = path.join(paths.reports, "MX-200");
    const defaultReport = path.join(defaultReportDirectory, "report.md");
    const externalReport = path.join(externalReports, "customer-report.md");
    fs.mkdirSync(defaultReportDirectory, { recursive: true });
    fs.mkdirSync(externalReports, { recursive: true });
    fs.writeFileSync(defaultReport, "owned");
    fs.writeFileSync(externalReport, "external");
    fs.writeFileSync(
      paths.userConfigFile,
      JSON.stringify({ version: 1, workspace: { reports: { root: externalReports } } }),
    );
    process.env.MX_AGENT_HOME = home;

    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcMain: IpcMainHandlePort = {
      handle(channel, listener) {
        registered.set(channel, listener);
      },
    };
    const application = registerIpcHandlers(ipcMain, () => undefined, {
      confirmManualCleanup: async () => true,
    });
    const preview = await registered.get("dataLifecycle.manualCleanup.preview")?.({}, {}) as {
      inventoryDigest: string;
      inventory: Array<{ handle: string; kind: string }>;
    };
    const reportCandidate = preview.inventory.find((item) => item.kind === "reports");
    expect(reportCandidate).toBeDefined();

    const replacedRoot = path.join(home, "reports-before-replacement");
    fs.renameSync(paths.reports, replacedRoot);
    fs.mkdirSync(defaultReportDirectory, { recursive: true });
    fs.writeFileSync(defaultReport, "replacement");

    await expect(
      registered.get("dataLifecycle.manualCleanup.confirm")?.({}, {
        inventoryDigest: preview.inventoryDigest,
        handles: [reportCandidate!.handle],
        confirmed: true,
      }),
    ).rejects.toThrow("手动清理清单已变化");

    expect(fs.existsSync(defaultReport)).toBe(true);
    expect(fs.existsSync(path.join(replacedRoot, "MX-200", "report.md"))).toBe(true);
    expect(fs.existsSync(externalReport)).toBe(true);
    await application.close();
  });

});
