/// <reference lib="dom" />
import { mainMenu, openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron, type ElectronApplication, type Page } from "playwright";

// Real owner + attached GUI, using only isolated local fixtures (no Jira or user logs).
const root = path.resolve(process.cwd(), "../..");
const fixture = mkdtempSync(path.join(tmpdir(), "workflow-log-browser-"));
const home = path.join(fixture, "agent-home");
const logs = path.join(fixture, "downloads");
mkdirSync(home);
mkdirSync(path.join(logs, "MX-1", "nested"), { recursive: true });
mkdirSync(path.join(logs, "MX-2"));
writeFileSync(path.join(logs, "MX-1", "direct.log"), "local direct fixture");
writeFileSync(path.join(logs, "MX-1", "nested", "inside.log"), "local nested fixture");
writeFileSync(path.join(logs, "MX-2", "other.log"), "local other fixture");
writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1, workspace: { downloads: { root: logs } } }));
writeFileSync(path.join(home, "mcp-servers.json"), JSON.stringify({ version: 1, servers: [] }));
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (typeof value === "string") env[key] = value;
env.MX_AGENT_HOME = home;
delete env.MX_WEB_URL;
delete env.ELECTRON_RUN_AS_NODE;

async function invoke(page: Page, channel: string, payload: unknown): Promise<{ ok: boolean; data?: unknown }> {
  return page.evaluate(async ({ channel, payload }) => {
    const bridge = (window as unknown as { mxBridge: { invoke(channel: string, payload: unknown): Promise<{ ok: boolean; data?: unknown }> } }).mxBridge;
    return bridge.invoke(channel, payload);
  }, { channel, payload });
}

async function launch(name: string): Promise<ElectronApplication> {
  return electron.launch({
    args: [path.join(root, "packages/app-main/dist/main.js"), `--user-data-dir=${path.join(fixture, name)}`],
    cwd: root, env, timeout: 30_000,
  });
}

async function run(): Promise<void> {
  const owner = await launch("owner-ui");
  let attached: ElectronApplication | undefined;
  try {
    const ownerPage = await owner.firstWindow();
    await mainMenu(ownerPage).waitFor();
    assert.equal((await invoke(ownerPage, "protocol.version", {})).ok, true);
    attached = await launch("attached-ui");
    const page = await attached.firstWindow();
    await mainMenu(page).waitFor();
    const protocol = await invoke(page, "protocol.version", {});
    assert.equal((protocol.data as { eventMode?: string }).eventMode, "snapshot");

    const nav = await openMainNavigation(page);
    const management = nav.getByRole("button", { name: "Jira 日志", exact: true });
    assert.equal(await management.evaluate((button) => button.parentElement?.nextElementSibling?.getAttribute("role")), "separator");
    assert.equal(await nav.getByRole("separator").evaluate((separator) => Array.from(separator.nextElementSibling?.children ?? []).some((item) => item.getAttribute("aria-label") === "设置")), true);
    await nav.getByRole("button", { name: "设置", exact: true }).click();
    const settingsNav = page.getByRole("navigation", { name: "设置分类" });
    assert.equal(await settingsNav.getByRole("button", { name: /日志下载与管理/ }).count(), 0);
    await settingsNav.getByRole("button", { name: /日志下载路径/ }).click();
    const pathInput = page.getByRole("textbox", { name: "日志下载路径", exact: true });
    await pathInput.waitFor();
    await page.waitForFunction((expected) => document.querySelector<HTMLInputElement>('input[aria-label="日志下载路径"]')?.value === expected, logs);
    assert.equal(await page.getByLabel("已下载日志文件", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "刷新日志列表", exact: true }).count(), 0);
    await page.screenshot({ path: path.join(fixture, "path-settings.png") });
    await openMainNavigation(page);
    await management.click();
    await page.getByRole("heading", { name: "Jira 日志", exact: true }).waitFor();
    assert.equal(await page.getByRole("textbox", { name: "日志下载路径", exact: true }).count(), 0);
    const folder = page.getByRole("button", { name: "文件夹 MX-1", exact: true });
    await folder.waitFor();
    assert.equal(await page.getByText("direct.log", { exact: true }).count(), 0);
    assert.equal(await page.getByText("inside.log", { exact: true }).count(), 0);
    const folderBounds = await folder.boundingBox();
    const checkboxBounds = await page.getByLabel("选择文件夹 MX-1 中的日志文件", { exact: true }).boundingBox();
    assert.ok(folderBounds && checkboxBounds && checkboxBounds.x > folderBounds.x + folderBounds.width - 1, "Checkbox must be to the right of folder content");
    await page.screenshot({ path: path.join(fixture, "folders.png") });
    await folder.click();
    assert.equal(await folder.getAttribute("aria-expanded"), "true");
    await page.getByRole("button", { name: "文件夹 MX-2", exact: true }).waitFor();
    await page.getByText("direct.log", { exact: true }).waitFor();
    assert.equal(await page.getByText("inside.log", { exact: true }).count(), 0);
    await page.getByRole("button", { name: "文件夹 MX-1/nested", exact: true }).click();
    await page.getByText("inside.log", { exact: true }).waitFor();
    const fileRow = page.getByLabel(`选择日志文件 ${path.join("MX-1", "nested", "inside.log")}`, { exact: true });
    const layout = await fileRow.evaluate((input) => {
      const row = input.parentElement!;
      return { last: row.lastElementChild === input, inputX: input.getBoundingClientRect().x, contentRight: row.firstElementChild!.getBoundingClientRect().right };
    });
    assert.ok(layout.last && layout.inputX >= layout.contentRight, "File checkbox must be on the right");
    await page.screenshot({ path: path.join(fixture, "contents.png") });
    await page.getByRole("button", { name: "文件夹 MX-1/nested", exact: true }).click();
    assert.equal(await page.getByText("inside.log", { exact: true }).count(), 0);
    await page.getByText("direct.log", { exact: true }).waitFor();
    await folder.click();
    assert.equal(await folder.getAttribute("aria-expanded"), "false");
    assert.equal(await page.getByText("direct.log", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "返回上一级", exact: true }).count(), 0);

    await openMainNavigation(page);
    await nav.getByRole("button", { name: "运行日志", exact: true }).click();
    await page.getByRole("heading", { name: "运行日志", exact: true }).waitFor();
    const marker = "attached GUI snapshot refresh fixture";
    const ingested = await invoke(ownerPage, "logs.ingestRenderer", { module: "smoke", level: "info", message: marker });
    assert.equal(ingested.ok, true);
    await page.getByText(marker, { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await page.getByText(/共享宿主未公开此 GUI 操作/).count(), 0);
    // A second record proves that this is ongoing polling, not only the initial query.
    const second = `${marker} second`;
    assert.equal((await invoke(ownerPage, "logs.ingestRenderer", { module: "smoke", level: "info", message: second })).ok, true);
    await page.getByText(second, { exact: true }).waitFor({ timeout: 15_000 });
    await page.screenshot({ path: path.join(fixture, "attached-logs.png") });
    console.log(`PASS folders, right-side checkboxes, inline tree expansion, shared-host log refresh; screenshots: ${fixture}`);
  } finally {
    try { await attached?.close(); } finally { await owner.close(); }
  }
}
void run().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
