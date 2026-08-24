import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { McpConfigStore } from "../src/config-store";

const base = { version: 1, servers: [] };

describe("McpConfigStore（S4）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcpcfg-"));

  it("合并（project>user，servers 数组整体替换）+ fail-safe", () => {
    const userFile = path.join(root, "mcp-servers.json");
    const projectFile = path.join(root, "proj", "mcp.json");
    fs.writeFileSync(
      userFile,
      JSON.stringify({
        ...base,
        servers: [{ id: "a", enabled: true, transport: "stdio", command: "npx" }],
      }),
    );
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    fs.writeFileSync(
      projectFile,
      JSON.stringify({
        servers: [{ id: "b", enabled: true, transport: "http", url: "https://x/mcp" }],
      }),
    );
    const store = new McpConfigStore(userFile, projectFile);
    const { config, warnings } = store.load();
    expect(config.servers.map((s) => s.id)).toEqual(["b"]);
    expect(warnings).toEqual([]);
    fs.rmSync(projectFile);
    fs.writeFileSync(
      userFile,
      JSON.stringify({ ...base, servers: [{ id: "bad", enabled: true, transport: "stdio" }] }),
    );
    const fallback = store.load();
    expect(fallback.source).toBe("fallback");
    expect(fallback.config.servers.map((s) => s.id)).toEqual(["b"]);
  });

  it("upsert/remove 三渠道写入并广播 diff", () => {
    const userFile = path.join(root, "save.json");
    const store = new McpConfigStore(userFile);
    store.load();
    let diff: string[] = [];
    store.on("change", (e: { diff: string[] }) => (diff = e.diff));
    store.upsertServer({ id: "c", enabled: true, transport: "http", url: "https://x/mcp" });
    expect(diff).toContain("servers");
    expect(store.last?.servers.map((s) => s.id)).toEqual(["c"]);
    store.removeServer("c");
    expect(store.last?.servers.length).toBe(0);
  });

  it("保存新增 defaults 时保留嵌套标量值", () => {
    const userFile = path.join(root, "defaults.json");
    const store = new McpConfigStore(userFile);
    store.load();

    const saved = store.save({
      defaults: {
        timeout: { connectMs: 1200, requestMs: 8000 },
        retry: { max: 2, backoffMs: 300 },
      },
    });

    expect(saved.config.defaults).toEqual({
      timeout: { connectMs: 1200, requestMs: 8000 },
      retry: { max: 2, backoffMs: 300 },
    });
    expect(JSON.parse(fs.readFileSync(userFile, "utf8"))).toMatchObject(saved.config);
  });

  it("明文 http 非 localhost 触发语义告警", () => {
    const userFile = path.join(root, "warn.json");
    fs.writeFileSync(
      userFile,
      JSON.stringify({
        ...base,
        servers: [
          { id: "x", enabled: true, transport: "http", url: "http://evil.example.com/mcp" },
        ],
      }),
    );
    const store = new McpConfigStore(userFile);
    const { warnings } = store.load();
    expect(warnings.some((w) => w.message.includes("localhost"))).toBe(true);
  });
});
