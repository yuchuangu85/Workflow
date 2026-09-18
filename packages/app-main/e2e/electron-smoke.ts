import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { _electron as electron, type ElectronApplication } from "playwright";

const repoRoot = path.resolve(process.cwd(), "../..");
const packagesRoot = path.join(repoRoot, "packages");
const mainEntry = path.join(packagesRoot, "app-main/dist/main.js");
const rendererEntry = path.join(packagesRoot, "app-ui/dist/index.html");

interface ProtocolVersionResponse {
  kind: "res";
  requestId: string;
  ok: true;
  data: { transport: "electron"; version: "v1" };
  meta: { ts: number };
}

interface PreloadBridge {
  invoke(
    channel:
      | "protocol.version"
      | "dataLifecycle.storageSummary"
      | "dataLifecycle.manualCleanup.preview",
    payload: Record<string, never>,
  ): Promise<unknown>;
}

function newestSourceMtime(directory: string): number {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtime(target));
    } else if (entry.isFile()) {
      newest = Math.max(newest, statSync(target).mtimeMs);
    }
  }
  return newest;
}

function newestWorkspaceBuildInputMtime(): number {
  const inputs = [path.join(repoRoot, "tsconfig.base.json"), path.join(repoRoot, "pnpm-lock.yaml")];
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageRoot = path.join(packagesRoot, entry.name);
    for (const name of ["package.json", "tsconfig.json", "vite.config.ts"]) {
      const input = path.join(packageRoot, name);
      if (existsSync(input)) inputs.push(input);
    }
    const sourceRoot = path.join(packageRoot, "src");
    if (existsSync(sourceRoot)) inputs.push(sourceRoot);
  }
  return Math.max(
    ...inputs.map((input) =>
      statSync(input).isDirectory() ? newestSourceMtime(input) : statSync(input).mtimeMs,
    ),
  );
}

function assertFreshBuild(file: string, newestSourceMtime: number): void {
  assert.ok(
    existsSync(file),
    `missing built artifact: ${file}; run the workspace build before this smoke`,
  );
  assert.ok(
    statSync(file).mtimeMs >= newestSourceMtime,
    `stale built artifact: ${file}; run the workspace build after the latest source change`,
  );
}

function smokeEnvironment(home: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") environment[key] = value;
  }
  // The smoke must exercise the production file:// renderer, not a developer server.
  delete environment.MX_WEB_URL;
  delete environment.ELECTRON_RUN_AS_NODE;
  return {
    ...environment,
    HOME: home,
    MX_AGENT_HOME: path.join(home, "agent-home"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
  };
}

function combineFailures(current: unknown, next: unknown, message: string): unknown {
  return current === undefined ? next : new AggregateError([current, next], message);
}

async function run(): Promise<void> {
  const newestBuildInputMtime = newestWorkspaceBuildInputMtime();
  assertFreshBuild(mainEntry, newestBuildInputMtime);
  assertFreshBuild(rendererEntry, newestBuildInputMtime);

  const home = mkdtempSync(path.join(os.tmpdir(), "workflow-electron-smoke-"));
  let application: ElectronApplication | undefined;
  let failure: unknown;
  try {
    application = await electron.launch({
      args: [mainEntry],
      cwd: repoRoot,
      env: smokeEnvironment(home),
      timeout: 45_000,
    });

    const page = await application.firstWindow({ timeout: 45_000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 45_000 });
    assert.equal(
      page.url(),
      pathToFileURL(rendererEntry).href,
      "renderer did not load the built file:// entry",
    );
    await page
      .getByRole("navigation", { name: "主导航" })
      .waitFor({ state: "visible", timeout: 45_000 });
    assert.equal(await page.title(), "Jira 故障自愈 Agent 客户端");

    const protocol = (await page.evaluate(async (): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      if (!bridge) throw new Error("typed preload bridge is unavailable");
      return bridge.invoke("protocol.version", {});
    })) as ProtocolVersionResponse;
    assert.equal(protocol.kind, "res");
    assert.equal(protocol.ok, true);
    assert.ok(protocol.requestId.length > 0);
    assert.ok(Number.isFinite(protocol.meta.ts));
    assert.deepEqual(protocol.data, { transport: "electron", version: "v1" });

    const lifecycle = (await page.evaluate(async (): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      if (!bridge) throw new Error("typed preload bridge is unavailable");
      const storageSummary = await bridge.invoke("dataLifecycle.storageSummary", {});
      const manualCleanupPreview = await bridge.invoke("dataLifecycle.manualCleanup.preview", {});
      if (
        !storageSummary ||
        typeof storageSummary !== "object" ||
        Array.isArray(storageSummary) ||
        (storageSummary as { kind?: unknown }).kind !== "res" ||
        (storageSummary as { ok?: unknown }).ok !== true ||
        !manualCleanupPreview ||
        typeof manualCleanupPreview !== "object" ||
        Array.isArray(manualCleanupPreview) ||
        (manualCleanupPreview as { kind?: unknown }).kind !== "res" ||
        (manualCleanupPreview as { ok?: unknown }).ok !== true
      ) {
        throw new Error("data lifecycle IPC response envelope is invalid");
      }
      return {
        storageSummary: (storageSummary as { data?: unknown }).data,
        manualCleanupPreview: (manualCleanupPreview as { data?: unknown }).data,
      };
    })) as {
      storageSummary: {
        categories?: unknown[];
        totals?: { itemCount?: unknown; totalBytes?: unknown };
      };
      manualCleanupPreview: { inventory?: unknown[]; inventoryDigest?: unknown };
    };
    assert.ok(Array.isArray(lifecycle.storageSummary.categories));
    assert.equal(typeof lifecycle.storageSummary.totals?.itemCount, "number");
    assert.equal(typeof lifecycle.storageSummary.totals?.totalBytes, "number");
    assert.ok(Array.isArray(lifecycle.manualCleanupPreview.inventory));
    assert.match(String(lifecycle.manualCleanupPreview.inventoryDigest), /^[a-f0-9]{64}$/);

    const settings = page.getByRole("button", { name: "设置", exact: true });
    await settings.click();
    await page.getByRole("heading", { name: "设置", exact: true }).waitFor({ state: "visible" });
    await page.locator("button.settings-module-button").filter({ hasText: "数据与隐私" }).click();
    await page.getByRole("heading", { name: "本地存储用量", exact: true }).waitFor({
      state: "visible",
    });
    await page.getByRole("heading", { name: "应用托管数据清理", exact: true }).waitFor({
      state: "visible",
    });
    assert.equal(await settings.getAttribute("aria-pressed"), "true");

    for (const [navigation, heading] of [
      ["任务中心", "任务中心"],
      ["历史归档", "历史归档"],
      ["日志查看", "日志查看"],
      ["MCP 管理", "MCP 管理"],
      ["Skill 管理", "Skill 管理"],
      ["Agent 管理", "Agent 管理"],
    ] as const) {
      await page.getByRole("button", { name: navigation, exact: true }).click();
      await page.getByRole("heading", { name: heading, exact: true }).waitFor({
        state: "visible",
        timeout: 45_000,
      });
    }

    console.log("Electron production renderer smoke passed");
  } catch (error) {
    failure = error;
  } finally {
    if (application) {
      try {
        await application.close();
      } catch (error) {
        failure = combineFailures(
          failure,
          error,
          "Electron smoke and application close both failed",
        );
      }
    }
    try {
      rmSync(home, { recursive: true, force: true });
    } catch (error) {
      failure = combineFailures(failure, error, "Electron smoke cleanup failed");
    }
  }
  if (failure !== undefined) throw failure;
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
