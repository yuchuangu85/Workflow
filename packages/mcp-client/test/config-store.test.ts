import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpConfig } from "../src/types";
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

  it("不安全 MCP URL 在 load/save 时作为阻断错误处理，而不是 warning", () => {
    const userFile = path.join(root, "unsafe-url.json");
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
    const loaded = store.load();
    expect(loaded.source).toBe("fallback");
    expect(loaded.config.servers).toEqual([]);
    expect(loaded.warnings.some((issue) => issue.message.includes("HTTPS"))).toBe(true);

    expect(() =>
      store.save({
        servers: [
          { id: "x", enabled: true, transport: "http", url: "http://evil.example.com/mcp" },
        ],
      }),
    ).toThrow("HTTPS");
  });

  it("重复服务器 id 在保存前被阻断", () => {
    const userFile = path.join(root, "duplicate-id.json");
    const store = new McpConfigStore(userFile);
    store.load();
    expect(() =>
      store.save({
        servers: [
          { id: "duplicate", enabled: true, transport: "stdio", command: "node" },
          { id: "duplicate", enabled: true, transport: "stdio", command: "node" },
        ],
      }),
    ).toThrow("服务器 id 重复");
  });
});

it("watch lifecycle is idempotent and stop prevents later change events", async () => {
  const watchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcpcfg-watch-"));
  const userFile = path.join(watchRoot, "watch.json");
  fs.writeFileSync(userFile, JSON.stringify(base));
  const store = new McpConfigStore(userFile);
  store.load();
  let changes = 0;
  store.on("change", () => (changes += 1));

  const first = store.startWatch();
  const second = store.startWatch();
  expect(second).toBe(first);
  await store.startWatching();
  await new Promise((resolve) => setTimeout(resolve, 50));
  fs.writeFileSync(
    userFile,
    JSON.stringify({
      version: 1,
      servers: [{ id: "watched", enabled: false, transport: "stdio", command: "unused" }],
    }),
  );
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("watch change timeout")), 2_000);
    const poll = setInterval(() => {
      if (changes === 0) return;
      clearTimeout(deadline);
      clearInterval(poll);
      resolve();
    }, 10);
  });

  await store.stopWatching();
  const stoppedAt = changes;
  fs.writeFileSync(userFile, JSON.stringify(base));
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect(changes).toBe(stoppedAt);
});

describe("controlled legacy credential migration", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function legacy(): McpConfig {
    return {
      version: 1,
      removedBuiltins: ["preserve-removed"],
      servers: [
        {
          id: "legacy",
          enabled: true,
          transport: "http",
          url: "https://jira.invalid/mcp",
          headers: {
            "X-JIRA-TOKEN": "old-header-secret",
            "Content-Type": "application/json",
            "X-Api-Key": "vault://already-migrated",
          },
          env: { TOKEN: "old-env-secret", PATH: "/usr/bin" },
          auth: "old-auth-secret",
          toolPolicy: { mode: "allow", list: ["get_issue"] },
        },
      ],
    };
  }

  function fixture(raw: unknown = legacy()) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-legacy-migration-"));
    roots.push(root);
    const file = path.join(root, "config.json");
    fs.writeFileSync(file, JSON.stringify(raw, null, 4) + "\n");
    const bytes = fs.readFileSync(file);
    const store = new McpConfigStore(file);
    const change = vi.fn();
    store.on("change", change);
    return { root, file, bytes, store, change };
  }

  function migrate(raw: unknown): McpConfig {
    const config = raw as McpConfig;
    config.servers[0]!.headers!["X-JIRA-TOKEN"] = "vault://jira-header";
    config.servers[0]!.env!.TOKEN = "vault://jira-env";
    config.servers[0]!.auth = "vault://jira-auth";
    return config;
  }

  it("reads raw bytes despite load fallback, only replaces credentials, atomically saves and emits", async () => {
    const { root, file, store, change } = fixture();
    const inodeBefore = fs.statSync(file).ino;
    expect(store.load().source).toBe("fallback");
    expect(store.load().config.servers).toEqual([]);
    const transform = vi.fn(async (raw: unknown) => {
      expect(raw).toEqual(legacy());
      return migrate(raw);
    });
    expect(await store.migrateLegacySecrets(transform)).toBe(true);
    expect(transform).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(migrate(legacy()));
    expect(fs.readFileSync(file, "utf8")).not.toContain("old-header-secret");
    expect(fs.statSync(file).ino).not.toBe(inodeBefore);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(root)).toEqual(["config.json"]);
    expect(store.last).toEqual(migrate(legacy()));
    expect(change).toHaveBeenCalledExactlyOnceWith({
      config: migrate(legacy()),
      diff: ["servers"],
    });
    expect(store.load().source).toBe("loaded");
  });

  it("identical result or absent file is a no-op without writes or blank fallback", async () => {
    const { file, bytes, store, change } = fixture();
    expect(await store.migrateLegacySecrets(async (raw) => raw)).toBe(false);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(change).not.toHaveBeenCalled();
    fs.unlinkSync(file);
    const transform = vi.fn(async (raw: unknown) => raw);
    expect(await store.migrateLegacySecrets(transform)).toBe(false);
    expect(transform).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("rejects a configured project overlay before transformation or writes", async () => {
    const { root, file, bytes } = fixture();
    const project = path.join(root, "project.json");
    fs.writeFileSync(project, '{"servers":[]}');
    const projectBytes = fs.readFileSync(project);
    const store = new McpConfigStore(file, project);
    const transform = vi.fn(async (raw: unknown) => migrate(raw));
    await expect(store.migrateLegacySecrets(transform)).rejects.toThrow("project");
    expect(transform).not.toHaveBeenCalled();
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.readFileSync(project)).toEqual(projectBytes);
    fs.unlinkSync(project);
    await expect(store.migrateLegacySecrets(transform)).rejects.toThrow("project");
  });

  it.each([
    [
      "blank fallback",
      (config: McpConfig) => {
        config.servers = [];
      },
    ],
    [
      "URL",
      (config: McpConfig) => {
        config.servers[0]!.url = "https://different.invalid/mcp";
      },
    ],
    [
      "ID",
      (config: McpConfig) => {
        config.servers[0]!.id = "different";
      },
    ],
    [
      "policy",
      (config: McpConfig) => {
        config.servers[0]!.toolPolicy = { mode: "deny", list: [] };
      },
    ],
    [
      "ordinary env",
      (config: McpConfig) => {
        config.servers[0]!.env!.PATH = "/different";
      },
    ],
    [
      "ordinary header",
      (config: McpConfig) => {
        config.servers[0]!.headers!["Content-Type"] = "text/plain";
      },
    ],
    [
      "existing reference",
      (config: McpConfig) => {
        config.servers[0]!.headers!["X-Api-Key"] = "vault://different";
      },
    ],
    [
      "new credential",
      (config: McpConfig) => {
        config.servers[0]!.env!.PASSWORD = "vault://new";
      },
    ],
    [
      "deleted credential",
      (config: McpConfig) => {
        delete config.servers[0]!.auth;
      },
    ],
    [
      "removed builtin",
      (config: McpConfig) => {
        config.removedBuiltins = [];
      },
    ],
  ] as const)("rejects unrelated %s edits and preserves original bytes", async (_name, edit) => {
    const { root, file, bytes, store, change } = fixture();
    await expect(
      store.migrateLegacySecrets(async (raw) => {
        const config = migrate(raw);
        edit(config);
        return config;
      }),
    ).rejects.toThrow("只允许");
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.readdirSync(root)).toEqual(["config.json"]);
    expect(change).not.toHaveBeenCalled();
    expect(store.last).toBeNull();
  });

  it("requires full transformed validation, refusing partially migrated or invalid references", async () => {
    const { file, bytes, store, change } = fixture();
    await expect(
      store.migrateLegacySecrets(async (raw) => {
        const config = raw as McpConfig;
        config.servers[0]!.auth = "vault://auth";
        return config;
      }),
    ).rejects.toThrow("完整配置校验");
    await expect(
      store.migrateLegacySecrets(async (raw) => {
        const config = migrate(raw);
        config.servers[0]!.auth = "vault://auth\n";
        return config;
      }),
    ).rejects.toThrow("只允许");
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(change).not.toHaveBeenCalled();
  });

  it("rejects other invalid original config before calling the vault transformer", async () => {
    const config = legacy();
    config.servers[0]!.url = "http://unsafe.invalid/mcp";
    const { file, bytes, store } = fixture(config);
    const transform = vi.fn(async (raw: unknown) => migrate(raw));
    await expect(store.migrateLegacySecrets(transform)).rejects.toThrow("非凭证校验错误");
    expect(transform).not.toHaveBeenCalled();
    expect(fs.readFileSync(file)).toEqual(bytes);
    fs.writeFileSync(file, "{invalid-secret-json");
    await expect(store.migrateLegacySecrets(transform)).rejects.toThrow("不是有效 JSON");
    expect(transform).not.toHaveBeenCalled();
  });

  it("rechecks exact raw bytes after await, preserves concurrent edits, and removes its temporary file", async () => {
    const { root, file, store, change } = fixture();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = store.migrateLegacySecrets(async (raw) => {
      await wait;
      return migrate(raw);
    });
    const editedBytes = JSON.stringify(legacy(), null, 2) + "\n\n";
    fs.writeFileSync(file, editedBytes);
    release();
    await expect(pending).rejects.toThrow("原配置已变更");
    expect(fs.readFileSync(file, "utf8")).toBe(editedBytes);
    expect(fs.readdirSync(root)).toEqual(["config.json"]);
    expect(change).not.toHaveBeenCalled();
    expect(store.last).toBeNull();
  });

  it("does not resurrect a file deleted during the asynchronous transformation", async () => {
    const { root, file, store, change } = fixture();
    await expect(
      store.migrateLegacySecrets(async (raw) => {
        fs.unlinkSync(file);
        return migrate(raw);
      }),
    ).rejects.toThrow("原配置已变更");
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(change).not.toHaveBeenCalled();
  });

  it("serializes concurrent commits by byte comparison; only one migration emits", async () => {
    const { store, change } = fixture();
    const outcomes = await Promise.allSettled([
      store.migrateLegacySecrets(async (raw) => migrate(raw)),
      store.migrateLegacySecrets(async (raw) => migrate(raw)),
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(change).toHaveBeenCalledTimes(1);
  });

  it("does not expose transformer failure secrets or write failed transformations", async () => {
    const { file, bytes, store, change } = fixture();
    await expect(
      store.migrateLegacySecrets(async () => {
        throw new Error("old-header-secret");
      }),
    ).rejects.toThrow("转换失败");
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(change).not.toHaveBeenCalled();
  });
});
