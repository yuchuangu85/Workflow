/// <reference lib="dom" />
import { mainMenu, openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright";

// Isolated regression: no real Jira, credentials or user configuration are used.
const home = mkdtempSync(path.join(tmpdir(), "workflow-jira-settings-"));
const root = path.resolve(process.cwd(), "../..");
const sites = ["https://jira.first.invalid/team", "https://jira.second.invalid/context/"];
const seenSites: string[] = [];
let readCalls = 0;
const server = createServer((request, response) => {
  const site = request.headers["x-jira-url"];
  if (typeof site === "string") seenSites.push(site);
  if (request.method === "DELETE") {
    response.writeHead(204).end();
    return;
  }
  if (request.method !== "POST") {
    response.writeHead(405).end();
    return;
  }
  let body = "";
  request.on("data", (chunk: Buffer) => {
    body += chunk.toString();
  });
  request.on("end", () => {
    const rpc = JSON.parse(body) as { id?: number; method: string };
    if (rpc.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    let result: unknown = {};
    if (rpc.method === "initialize")
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "local-settings-fixture", version: "1" },
      };
    if (rpc.method === "tools/list")
      result = {
        tools: [
          {
            name: "jira_search",
            inputSchema: {
              type: "object",
              properties: {
                jql: { type: "string" },
                start_at: { type: "integer" },
                limit: { type: "integer" },
              },
              required: ["jql"],
            },
          },
        ],
      };
    if (rpc.method === "tools/call") {
      readCalls++;
      result = {
        content: [{ type: "text", text: JSON.stringify({ issues: [], total: 0, startAt: 0 }) }],
      };
    }
    response
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
});

async function run(): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  writeFileSync(
    path.join(home, "mcp-servers.json"),
    JSON.stringify({
      version: 1,
      servers: [
        {
          id: "settings-fixture",
          enabled: true,
          transport: "http",
          url: endpoint,
          headers: { "X-JIRA-URL": sites[0], "X-Keep": "unchanged" },
          status: "inspect",
        },
      ],
    }),
  );
  writeFileSync(
    path.join(home, "jira-mcp.json"),
    JSON.stringify({ version: 1, serverId: "settings-fixture" }),
  );
  const env: Record<string, string> = { MX_AGENT_HOME: home };
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && key !== "MX_AGENT_HOME") env[key] = value;
  }
  delete env.MX_WEB_URL;
  delete env.ELECTRON_RUN_AS_NODE;
  for (let round = 0; round < 2; round++) {
    seenSites.length = 0;
    const app = await electron.launch({
      args: [path.join(root, "packages/app-main/dist/main.js")],
      cwd: root,
      env,
      timeout: 30_000,
    });
    try {
      const page = await app.firstWindow();
      await mainMenu(page).waitFor({ state: "visible" });
      await (await openMainNavigation(page)).getByRole("button", { name: "设置", exact: true }).click();
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: /Jira MCP/ })
        .click();
      await page.waitForFunction(
        (site) =>
          document.querySelector<HTMLInputElement>('input[aria-label="Jira 站点地址"]')?.value ===
          site,
        sites[round]!,
      );
      if (round === 0) {
        await page.getByLabel("Jira 站点地址", { exact: true }).fill(sites[1]!);
        await page.getByRole("button", { name: "保存 Jira MCP 设置", exact: true }).click();
        await page
          .getByText("Jira MCP 设置已保存；连接将按新地址重建。", { exact: true })
          .waitFor();
      }
      const deadline = Date.now() + 15_000;
      while (!seenSites.includes(sites[1]!) && Date.now() < deadline)
        await page.waitForTimeout(100);
      assert.ok(
        seenSites.includes(sites[1]!),
        "MCP connection did not receive the configured site header",
      );
      const persisted = JSON.parse(readFileSync(path.join(home, "mcp-servers.json"), "utf8")) as {
        servers: Array<{ url: string; headers: Record<string, string> }>;
      };
      assert.equal(persisted.servers[0]!.url, endpoint);
      assert.equal(persisted.servers[0]!.headers["X-Keep"], "unchanged");
      assert.equal(persisted.servers[0]!.headers["X-JIRA-URL"], sites[1]);
      const readyDeadline = Date.now() + 15_000;
      let ready = false;
      while (!ready && Date.now() < readyDeadline) {
        ready = await page.evaluate(async () => {
          const bridge = (
            window as unknown as {
              mxBridge: {
                invoke(
                  channel: string,
                  payload: unknown,
                ): Promise<{ ok: boolean; data: Array<{ state: string }> }>;
              };
            }
          ).mxBridge;
          const result = await bridge.invoke("mcp.list", {});
          return result.ok && result.data.some((item) => item.state === "READY");
        });
        if (!ready) await page.waitForTimeout(100);
      }
      assert.ok(ready);
      if (round === 1) {
        const probe = await page.evaluate(() =>
          (
            window as unknown as {
              mxBridge: { invoke(channel: string, payload: unknown): Promise<{ ok: boolean }> };
            }
          ).mxBridge.invoke("jiraMcp.test", {}),
        );
        assert.equal(probe.ok, true);
      }
      if (round === 1) await page.screenshot({ path: path.join(home, "jira-mcp-settings.png") });
      console.log(
        `PASS Jira MCP settings round ${round + 1}: configured header, persistence and endpoint preservation`,
      );
    } finally {
      await app.close();
    }
  }
  assert.equal(readCalls, 1, "Fixture must receive exactly one read-only tool test and no replay");
}
void run()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => server.close());
