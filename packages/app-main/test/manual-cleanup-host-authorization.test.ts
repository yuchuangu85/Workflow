import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspacePaths } from "@jira/core-config";
import {
  registerIpcHandlers,
  type ConfirmManualCleanup,
  type ManualCleanupConfirmationSummary,
} from "../src/handlers";
import type { IpcMainHandlePort } from "../src/ipc-security";

const originalHome = process.env.MX_AGENT_HOME;
const roots: string[] = [];
const applications: Array<{ close(): Promise<void> }> = [];

async function registerWithReport(
  contents: string,
  confirmManualCleanup?: ConfirmManualCleanup,
): Promise<{
  reportFile: string;
  invoke(channel: string, payload?: unknown): Promise<unknown>;
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-manual-cleanup-host-auth-"));
  roots.push(root);
  process.env.MX_AGENT_HOME = root;
  const paths = workspacePaths(root);
  const reportFile = path.join(paths.reports, "MX-401", "report.md");
  fs.mkdirSync(path.dirname(reportFile), { recursive: true });
  fs.writeFileSync(reportFile, contents);

  const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
  const ipcMain: IpcMainHandlePort = {
    handle(channel, listener) {
      registered.set(channel, listener);
    },
  };
  applications.push(
    registerIpcHandlers(ipcMain, () => undefined, {
      ...(confirmManualCleanup ? { confirmManualCleanup } : {}),
    }),
  );
  return {
    reportFile,
    async invoke(channel, payload) {
      const listener = registered.get(channel);
      if (!listener) throw new Error(`missing IPC handler: ${channel}`);
      return listener({}, payload);
    },
  };
}

async function previewAndRequest(invoke: (channel: string, payload?: unknown) => Promise<unknown>) {
  const preview = (await invoke("dataLifecycle.manualCleanup.preview")) as {
    inventoryDigest: string;
    inventory: Array<{ handle: string; kind: string; bytes: number }>;
  };
  const reportCandidate = preview.inventory.find((item) => item.kind === "reports");
  expect(reportCandidate).toBeDefined();
  return {
    preview,
    request: {
      inventoryDigest: preview.inventoryDigest,
      handles: [reportCandidate!.handle],
      confirmed: true,
    },
  };
}

afterEach(async () => {
  for (const application of applications.splice(0)) await application.close();
  if (originalHome === undefined) delete process.env.MX_AGENT_HOME;
  else process.env.MX_AGENT_HOME = originalHome;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("manual cleanup host-native authorization", () => {
  it("fails closed when the host callback is absent", async () => {
    const { reportFile, invoke } = await registerWithReport("owned");
    const { request } = await previewAndRequest(invoke);

    await expect(invoke("dataLifecycle.manualCleanup.confirm", request)).rejects.toThrow(
      "主机未提供手动清理确认能力",
    );
    expect(fs.existsSync(reportFile)).toBe(true);
  });

  it("fails closed when the host rejects the authoritative summary", async () => {
    const confirmManualCleanup = vi.fn().mockResolvedValue(false);
    const { reportFile, invoke } = await registerWithReport("reject", confirmManualCleanup);
    const { request } = await previewAndRequest(invoke);

    await expect(invoke("dataLifecycle.manualCleanup.confirm", request)).rejects.toThrow(
      "手动清理未获主机确认",
    );
    expect(confirmManualCleanup).toHaveBeenCalledOnce();
    expect(fs.existsSync(reportFile)).toBe(true);
  });

  it("passes only authoritative path-free aggregates to the host and reaches the runtime", async () => {
    let received: ManualCleanupConfirmationSummary | undefined;
    const confirmManualCleanup = vi.fn(async (summary: ManualCleanupConfirmationSummary) => {
      received = summary;
      return true;
    });
    const contents = "authoritative-report";
    const { reportFile, invoke } = await registerWithReport(contents, confirmManualCleanup);
    const { preview, request } = await previewAndRequest(invoke);

    await expect(
      invoke("dataLifecycle.manualCleanup.confirm", {
        ...request,
        kind: "diagnostics",
        count: 999,
        totalBytes: 999_999,
        path: reportFile,
      }),
    ).resolves.toEqual({
      status: "completed",
      erasedCount: 1,
      totalBytes: Buffer.byteLength(contents),
    });

    expect(received).toEqual({
      inventoryDigest: preview.inventoryDigest,
      selectedCount: 1,
      estimatedBytes: Buffer.byteLength(contents),
      unknownSizeCount: 0,
      backupRequiredCount: 1,
      backupExemptCount: 0,
      byKind: [{
        kind: "reports",
        count: 1,
        estimatedBytes: Buffer.byteLength(contents),
        unknownSizeCount: 0,
        recovery: "backup",
      }],
    });
    expect(Object.keys(received!)).toEqual([
      "inventoryDigest",
      "selectedCount",
      "estimatedBytes",
      "unknownSizeCount",
      "backupRequiredCount",
      "backupExemptCount",
      "byKind",
    ]);
    expect(JSON.stringify(received)).not.toContain(reportFile);
    expect(JSON.stringify(received)).not.toContain("MX-401");
    expect(fs.existsSync(reportFile)).toBe(false);
  });
});
