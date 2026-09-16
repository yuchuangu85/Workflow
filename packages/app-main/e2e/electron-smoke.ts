import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { _electron as electron, type ElectronApplication } from "playwright";

const repoRoot = path.resolve(process.cwd(), "../..");
const mainEntry = path.join(repoRoot, "packages/app-main/dist/main.js");
const rendererEntry = path.join(repoRoot, "packages/app-ui/dist/index.html");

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

async function run(): Promise<void> {
  assert.ok(existsSync(mainEntry), `missing built Electron entry: ${mainEntry}`);
  assert.ok(existsSync(rendererEntry), `missing built renderer: ${rendererEntry}`);

  const home = mkdtempSync(path.join(os.tmpdir(), "workflow-electron-smoke-"));
  let application: ElectronApplication | undefined;
  try {
    application = await electron.launch({
      args: [mainEntry],
      cwd: repoRoot,
      env: smokeEnvironment(home),
      timeout: 45_000,
    });

    const page = await application.firstWindow({ timeout: 45_000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 45_000 });
    await page.getByRole("navigation", { name: "主导航" }).waitFor({ state: "visible", timeout: 45_000 });
    assert.equal(await page.title(), "Jira 故障自愈 Agent 客户端");

    await page.waitForFunction(
      () => typeof (globalThis as { mxBridge?: unknown }).mxBridge === "object",
      undefined,
      { timeout: 45_000 },
    );

    const settings = page.getByRole("button", { name: "设置", exact: true });
    await settings.click();
    await page.getByRole("heading", { name: "设置", exact: true }).waitFor({ state: "visible" });
    assert.equal(await settings.getAttribute("aria-pressed"), "true");

    console.log("Electron production renderer smoke passed");
  } finally {
    await application?.close().catch(() => undefined);
    rmSync(home, { recursive: true, force: true });
  }
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
