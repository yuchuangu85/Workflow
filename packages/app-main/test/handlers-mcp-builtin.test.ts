import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import {
  applyBuiltinEndpoints,
  BUILTIN_SERVER_PRESETS,
  McpConfigStore,
  type McpManager,
} from "@jira/mcp-client";
import { createMcpHandlers, migrateBuiltinHeaderSecrets } from "../src/handlers";

/** 内置模板不带地址，测试里统一填这套占位地址（应用本身不内置任何地址）。 */
const TEST_ENDPOINTS: Record<string, Record<string, string>> = {
  "mcp-confluence": {
    url: "https://mcp.example.invalid/confluence/mcp",
    "X-Confluence-URL": "https://confluence.example.invalid",
  },
  "mcp-jira": {
    url: "https://mcp.example.invalid/jira/mcp",
    "X-JIRA-URL": "https://jira.example.invalid",
  },
};

/** 把占位地址填进模板，得到可落盘的配置（等价于用户在 UI 手填后 mcp.add）。 */
function seedConfigs() {
  return BUILTIN_SERVER_PRESETS.map((preset) =>
    applyBuiltinEndpoints(preset, TEST_ENDPOINTS[preset.server.id] ?? {}),
  );
}

function setup(options: { seed?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-builtin-"));
  const store = new McpConfigStore(path.join(dir, "mcp-servers.json"));
  if (options.seed !== false) store.seedBuiltins(seedConfigs());
  const entries = new Map<string, string>();
  const vault = {
    set: vi.fn(async (entry: string, value: string) => void entries.set(entry, value)),
    get: vi.fn(async (entry: string) => {
      const value = entries.get(entry);
      if (value === undefined) throw new Error("missing");
      return value;
    }),
    delete: vi.fn(async (entry: string) => void entries.delete(entry)),
    list: vi.fn(async () => [...entries.keys()]),
  };
  const restart = vi.fn(async (id: string) => ({ id, state: "READY", toolsCount: 1 }));
  const manager = {
    sync: vi.fn(),
    restart,
    listServers: () => [
      { id: "mcp-jira", state: "FAILED", toolsCount: 0 },
      { id: "mcp-confluence", state: "READY", toolsCount: 3 },
    ],
  } as unknown as McpManager;
  const handlers = createMcpHandlers({
    store,
    manager,
    exportRoot: path.join(dir, "backups"),
    vault,
  });
  return { handlers, store, vault, manager, restart, entries, dir };
}

function writeLegacyToken(store: McpConfigStore, dir: string, token: string): void {
  const config = structuredClone(store.load().config);
  const jira = config.servers.find((server) => server.id === "mcp-jira")!;
  jira.headers = { ...jira.headers, "X-JIRA-TOKEN": token };
  fs.writeFileSync(path.join(dir, "mcp-servers.json"), JSON.stringify(config));
}

describe("内置 MCP 服务器 handler", () => {
  it("get 返回 headers 与凭证位，Token 明文不出现在响应里", async () => {
    const { handlers, vault } = setup();
    await vault.set("mcp-jira-token", "super-secret");

    const detail = await handlers.get({ id: "mcp-jira" });

    expect(detail.builtin).toBe(true);
    // 地址来自用户手填（这里是测试占位值），不是应用内置的。
    expect(detail.server.url).toBe("https://mcp.example.invalid/jira/mcp");
    expect(detail.server.headers?.["X-JIRA-URL"]).toBe("https://jira.example.invalid");
    // 引用形态保留，明文绝不回传给渲染层。
    expect(detail.server.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
    expect(JSON.stringify(detail)).not.toContain("super-secret");
    expect(detail.secrets).toEqual([
      expect.objectContaining({
        entry: "mcp-jira-token",
        header: "X-JIRA-TOKEN",
        configured: true,
      }),
    ]);
  });

  it("get 对未配置凭证的服务器标记 configured=false", async () => {
    const { handlers } = setup();
    const detail = await handlers.get({ id: "mcp-confluence" });
    expect(detail.secrets[0]).toMatchObject({ entry: "mcp-confluence-token", configured: false });
    await expect(handlers.get({ id: "nope" })).rejects.toThrow(/不存在/);
    await expect(handlers.get({})).rejects.toThrow(/服务器 id/);
  });

  it("setSecret 只写 vault 并重连受影响服务器，配置文件不含明文", async () => {
    const { handlers, vault, restart, store, dir } = setup();

    const result = await handlers.setSecret({ entry: "mcp-jira-token", value: " tok-123 " });

    expect(result).toEqual({ entry: "mcp-jira-token", configured: true });
    expect(vault.set).toHaveBeenCalledWith("mcp-jira-token", "tok-123");
    // 只重连引用该条目的服务器。
    expect(restart).toHaveBeenCalledWith("mcp-jira");
    expect(restart).not.toHaveBeenCalledWith("mcp-confluence");
    const onDisk = fs.readFileSync(path.join(dir, "mcp-servers.json"), "utf8");
    expect(onDisk).not.toContain("tok-123");
    expect(
      store.load().config.servers.find((s) => s.id === "mcp-jira")?.headers?.["X-JIRA-TOKEN"],
    ).toBe("vault://mcp-jira-token");
  });

  it("setSecret 传空值删除条目", async () => {
    const { handlers, vault } = setup();
    await handlers.setSecret({ entry: "mcp-jira-token", value: "x" });
    const cleared = await handlers.setSecret({ entry: "mcp-jira-token", value: "  " });
    expect(cleared).toEqual({ entry: "mcp-jira-token", configured: false });
    expect(vault.delete).toHaveBeenCalledWith("mcp-jira-token");
  });

  it("update 保留内置服务器的 vault 引用位，拒绝明文覆盖", async () => {
    const { handlers, store } = setup();

    await handlers.update({
      id: "mcp-jira",
      name: "我的 Jira",
      url: "https://jira-mcp.internal/mcp",
      headers: { "X-JIRA-URL": "https://jira.internal", "X-JIRA-TOKEN": "plain-text-token" },
    });

    const saved = store.load().config.servers.find((s) => s.id === "mcp-jira");
    expect(saved?.name).toBe("我的 Jira");
    expect(saved?.url).toBe("https://jira-mcp.internal/mcp");
    expect(saved?.headers?.["X-JIRA-URL"]).toBe("https://jira.internal");
    // 明文被强制改回引用位：Token 只能走 setSecret。
    expect(saved?.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
  });

  it("内置模板不含任何服务地址，地址位由用户手填", async () => {
    const { handlers } = setup({ seed: false });

    const list = await handlers.builtins();

    for (const item of list) {
      // 模板不带地址：url 缺省，请求头里也只有 vault 引用位。
      expect(item.server.url).toBeUndefined();
      expect(item.present).toBe(false);
      expect(item.endpoints.length).toBeGreaterThan(0);
      for (const field of item.endpoints) {
        expect(field.value).toBe("");
      }
      for (const value of Object.values(item.server.headers ?? {})) {
        expect(value.startsWith("vault://")).toBe(true);
      }
    }
    // 整个模板清单里不出现 http 地址，杜绝把内网地址硬编码进应用。
    expect(JSON.stringify(list.map((x) => x.server))).not.toMatch(/https?:\/\//);
  });

  it("add 缺地址时报出缺哪几项，填齐后可落盘", async () => {
    const { handlers, store } = setup({ seed: false });
    const preset = BUILTIN_SERVER_PRESETS.find((p) => p.server.id === "mcp-jira")!;

    // 只填 MCP 地址、漏掉站点地址：报错要点名缺的是哪一项。
    const addPartial = (): unknown =>
      handlers.add({ ...preset.server, url: "https://mcp.example.invalid/jira/mcp" });
    expect(addPartial).toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
    expect(addPartial).toThrow(/Jira 站点地址/);
    expect(store.load().config.servers).toEqual([]);

    handlers.add(applyBuiltinEndpoints(preset, TEST_ENDPOINTS["mcp-jira"]));
    const saved = store.load().config.servers.find((s) => s.id === "mcp-jira");
    expect(saved?.url).toBe("https://mcp.example.invalid/jira/mcp");
    expect(saved?.headers?.["X-JIRA-URL"]).toBe("https://jira.example.invalid");
  });

  it("update 清空地址位时明确报错，不留下连不上的空地址", async () => {
    const { handlers, store } = setup();

    await expect(
      handlers.update({ id: "mcp-jira", headers: { "X-JIRA-URL": "  " } }),
    ).rejects.toThrow(/Jira 站点地址/);
    // 原地址不受影响。
    expect(
      store.load().config.servers.find((s) => s.id === "mcp-jira")?.headers?.["X-JIRA-URL"],
    ).toBe("https://jira.example.invalid");
  });

  it("get 回的 endpoints 带上当前已填地址，供编辑弹窗回显", async () => {
    const { handlers } = setup();

    const detail = await handlers.get({ id: "mcp-jira" });

    expect(detail.endpoints).toEqual([
      expect.objectContaining({
        kind: "url",
        key: "url",
        value: "https://mcp.example.invalid/jira/mcp",
      }),
      expect.objectContaining({
        kind: "header",
        key: "X-JIRA-URL",
        value: "https://jira.example.invalid",
      }),
    ]);
  });

  it("update 拒绝不存在的服务器并把校验错误转成 E_VALIDATION", async () => {
    const { handlers } = setup();
    await expect(handlers.update({ id: "ghost" })).rejects.toThrow(/不存在/);
    await expect(handlers.update({})).rejects.toThrow(/服务器 id/);
    await expect(handlers.update({ id: "mcp-jira", url: "not-a-url" })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
  });

  it("删除内置服务器后 builtins 标记未添加，恢复后重新出现", async () => {
    const { handlers, store } = setup();

    handlers.remove({ id: "mcp-jira" });
    let list = await handlers.builtins();
    expect(list.find((x) => x.server.id === "mcp-jira")?.present).toBe(false);
    // 已删除的内置服务器不该被播种复活。
    store.seedBuiltins(seedConfigs());
    expect(store.load().config.servers.map((s) => s.id)).toEqual(["mcp-confluence"]);

    handlers.add(seedConfigs()[1]);
    list = await handlers.builtins();
    expect(list.find((x) => x.server.id === "mcp-jira")?.present).toBe(true);
    store.seedBuiltins(seedConfigs());
    expect(
      store
        .load()
        .config.servers.map((s) => s.id)
        .sort(),
    ).toEqual(["mcp-confluence", "mcp-jira"]);
  });

  it("没有 vault 后端时 setSecret 明确报错", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-novault-"));
    const store = new McpConfigStore(path.join(dir, "mcp-servers.json"));
    store.seedBuiltins(seedConfigs());
    const handlers = createMcpHandlers({
      store,
      manager: { sync: vi.fn(), listServers: () => [] } as unknown as McpManager,
      exportRoot: dir,
    });
    await expect(handlers.setSecret({ entry: "mcp-jira-token", value: "x" })).rejects.toThrow(
      /凭证保管后端/,
    );
    // 无 vault 时凭证位统一显示未配置，不报错。
    const detail = await handlers.get({ id: "mcp-jira" });
    expect(detail.secrets[0]?.configured).toBe(false);
  });

  it("get 对已配置凭证回尾部掩码，不回完整明文", async () => {
    const { handlers, vault } = setup();
    await vault.set("mcp-jira-token", "abcdefgh1234wxyz");

    const detail = await handlers.get({ id: "mcp-jira" });

    expect(detail.secrets[0]).toMatchObject({ configured: true, preview: "****wxyz" });
    expect(JSON.stringify(detail)).not.toContain("abcdefgh1234");
  });

  it("遗留 Token 受控迁移后显示已配置且不泄露明文", async () => {
    const { handlers, store, vault, dir } = setup();
    writeLegacyToken(store, dir, "legacy-plain-token");
    await migrateBuiltinHeaderSecrets(store, vault);

    const detail = await handlers.get({ id: "mcp-jira" });

    expect(detail.secrets[0]).toMatchObject({ configured: true, preview: "****oken" });
    expect(JSON.stringify(detail)).not.toContain("legacy-plain-token");
  });

  it("启动迁移后 update 保留 Vault Token", async () => {
    const { handlers, store, vault, entries, dir } = setup();
    writeLegacyToken(store, dir, "legacy-plain-token");
    await migrateBuiltinHeaderSecrets(store, vault);

    await handlers.update({ id: "mcp-jira", name: "Jira MCP 改名" });

    expect(vault.set).toHaveBeenCalledWith("mcp-jira-token", "legacy-plain-token");
    expect(entries.get("mcp-jira-token")).toBe("legacy-plain-token");
    const saved = store.load().config.servers.find((s) => s.id === "mcp-jira");
    expect(saved?.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
    expect(saved?.name).toBe("Jira MCP 改名");
  });

  it("update 不覆盖 vault 里已有的 Token", async () => {
    const { handlers, store, vault, entries, dir } = setup();
    await vault.set("mcp-jira-token", "user-token");
    vault.set.mockClear();
    writeLegacyToken(store, dir, "stale-plain");
    await migrateBuiltinHeaderSecrets(store, vault);

    await handlers.update({ id: "mcp-jira", enabled: true });

    expect(vault.set).not.toHaveBeenCalled();
    expect(entries.get("mcp-jira-token")).toBe("user-token");
    expect(
      store.load().config.servers.find((s) => s.id === "mcp-jira")?.headers?.["X-JIRA-TOKEN"],
    ).toBe("vault://mcp-jira-token");
  });
});

describe("遗留明文 Token 启动迁移", () => {
  it("把 headers 明文搬进 vault 并改写配置为引用", async () => {
    const { store, vault, entries, dir } = setup();
    writeLegacyToken(store, dir, "plain-jira");
    const coldStore = new McpConfigStore(path.join(dir, "mcp-servers.json"));
    expect(coldStore.load().source).toBe("fallback");
    const done = await migrateBuiltinHeaderSecrets(coldStore, vault);

    expect(done).toEqual(["mcp-jira:X-JIRA-TOKEN→vault://mcp-jira-token"]);
    expect(entries.get("mcp-jira-token")).toBe("plain-jira");
    const saved = store.load().config.servers.find((s) => s.id === "mcp-jira");
    expect(saved?.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
    // 配置文件落盘后也不含明文。
    expect(fs.readFileSync(path.join(dir, "mcp-servers.json"), "utf8")).not.toContain("plain-jira");
  });

  it("已是引用时不动配置，也不返回迁移项", async () => {
    const { store, vault } = setup();
    expect(await migrateBuiltinHeaderSecrets(store, vault)).toEqual([]);
    expect(vault.set).not.toHaveBeenCalled();
  });

  it("无 vault 时安全跳过", async () => {
    const { store } = setup();
    expect(await migrateBuiltinHeaderSecrets(store, undefined)).toEqual([]);
  });
});
