import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileVault } from "@jira/core-config";
import type { JiraRestClient } from "@jira/jira-client";
import { McpConfigStore } from "@jira/mcp-client";
import {
  createConfiguredJiraRestClient,
  createMcpJiraRestClient,
} from "../src/handlers";
import { JiraMcpConfigStore } from "../src/jira-mcp-source";

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jira-rest-construction-"));
  temporaryDirectories.push(directory);
  return directory;
}

function optionsOf(client: JiraRestClient): Record<string, unknown> {
  return (client as unknown as { options: Record<string, unknown> }).options;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("production JiraRestClient construction", () => {
  it("production MCP-derived client reads Server 8.20.3 via v2 without login redirect", async () => {
    const root = temporaryDirectory();
    const vault = new FileVault(path.join(root, "vault"));
    await vault.set("mcp-jira-token", "fixture-token");
    const mcp = new McpConfigStore(path.join(root, "mcp.json"));
    mcp.save({ servers: [{ id: "jira", enabled: true, transport: "http", url: "https://mcp.example/jira",
      headers: { "X-JIRA-URL": "https://jira.example", "X-JIRA-TOKEN": "vault://mcp-jira-token" } }] });
    const config = new JiraMcpConfigStore(path.join(root, "jira-mcp.json"));
    config.save({ version: 1, serverId: "jira" });
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname; urls.push(pathname);
      if (pathname === "/rest/api/2/serverInfo") return Response.json({ deploymentType: "Server", version: "8.20.3" });
      if (pathname === "/rest/api/2/issue/MX-1") return Response.json({ key: "MX-1", fields: { summary: "v2 issue" } });
      return new Response(null, { status: 302, headers: { location: "/login.jsp" } });
    }));
    const client = createMcpJiraRestClient(config, mcp, vault, path.join(root, "effects"))!;
    await expect(client.getIssue("MX-1")).resolves.toMatchObject({ key: "MX-1", title: "v2 issue" });
    expect(urls).toEqual(["/rest/api/2/serverInfo", "/rest/api/2/issue/MX-1"]);
  });

  it("explicit Jira config uses the agent-home jira-effects ledger with bearer auth", () => {
    const root = temporaryDirectory();
    const configFile = path.join(root, "config.json");
    const vaultDir = path.join(root, "vault");
    const idempotencyDir = path.join(root, "jira-effects");
    fs.writeFileSync(
      configFile,
      JSON.stringify({ version: 1, jira: { instanceUrl: "https://jira.example/" } }),
      "utf8",
    );

    const client = createConfiguredJiraRestClient(configFile, vaultDir, idempotencyDir);

    expect(client).toBeDefined();
    expect(optionsOf(client!)).toMatchObject({
      baseUrl: "https://jira.example",
      idempotencyDir,
      auth: { type: "bearer" },
      deployment: "auto",
    });
  });

  it("explicit Cloud API-token config preserves basic auth email", () => {
    const root = temporaryDirectory();
    const configFile = path.join(root, "config.json");
    fs.writeFileSync(configFile, JSON.stringify({ version: 1, jira: { instanceUrl: "https://sandbox.atlassian.net", deployment: "cloud", auth: { type: "basic", email: "sandbox@example.com" } } }));
    const client = createConfiguredJiraRestClient(configFile, path.join(root, "vault"), path.join(root, "jira-effects"));
    expect(optionsOf(client!)).toMatchObject({ deployment: "cloud", auth: { type: "basic", email: "sandbox@example.com" } });
  });

  it("MCP-backed REST uses the same agent-home jira-effects ledger without reading the token", () => {
    const root = temporaryDirectory();
    const mcpStore = new McpConfigStore(path.join(root, "mcp-servers.json"));
    mcpStore.save({
      servers: [
        {
          id: "jira-prod",
          enabled: true,
          transport: "http",
          url: "https://mcp.example",
          headers: {
            "X-JIRA-URL": "https://jira.example/",
            "X-JIRA-TOKEN": "vault://mcp-jira-token",
          },
        },
      ],
    });
    const jiraMcpStore = new JiraMcpConfigStore(path.join(root, "jira-mcp.json"));
    jiraMcpStore.save({ version: 1, serverId: "jira-prod" });
    const idempotencyDir = path.join(root, "jira-effects");

    const client = createMcpJiraRestClient(
      jiraMcpStore,
      mcpStore,
      new FileVault(path.join(root, "vault")),
      idempotencyDir,
    );

    expect(client).toBeDefined();
    expect(optionsOf(client!)).toMatchObject({
      baseUrl: "https://jira.example",
      idempotencyDir,
      auth: { type: "bearer" },
      deployment: "auto",
    });
  });
  it("rejects non-loopback HTTP from explicit and MCP-derived Jira configuration", () => {
    const root = temporaryDirectory();
    const file = path.join(root, "config.json");
    fs.writeFileSync(file, JSON.stringify({ jira: { instanceUrl: "http://jira.example" } }));
    expect(() => createConfiguredJiraRestClient(file, path.join(root, "vault"), path.join(root, "effects"))).toThrow(/HTTPS/);
    const mcpStore = new McpConfigStore(path.join(root, "mcp-servers.json"));
    mcpStore.save({ version: 1, servers: [{ id: "insecure", name: "Jira", enabled: true, transport: "http", url: "https://mcp.example", headers: { "X-JIRA-URL": "http://jira.example", "X-JIRA-TOKEN": "vault://test" } }] });
    const source = new JiraMcpConfigStore(path.join(root, "jira-mcp.json"));
    source.save({ version: 1, serverId: "insecure" });
    expect(() => createMcpJiraRestClient(source, mcpStore, new FileVault(path.join(root, "vault")), path.join(root, "effects"))).toThrow(/HTTPS/);
  });

});
