import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { McpConfigStore, type McpManager } from "@mx/mcp-client";
import { createJiraMcpHandlers, createMcpHandlers } from "../src/handlers";
import { JiraMcpConfigStore, type JiraTicketSource } from "../src/jira-mcp-source";

describe("MCP JSON 配置 handler", () => {
  it("重连 handler 校验服务器 id 并委托 manager", async () => {
    const reconnect = vi.fn(async (id: string) => ({
      id,
      state: "READY",
      toolsCount: 2,
    }));
    const handlers = createMcpHandlers({
      store: {} as McpConfigStore,
      manager: {
        reconnect,
        listServers: () => [{ id: "jira", state: "FAILED", toolsCount: 0 }],
      } as unknown as McpManager,
      exportRoot: fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-export-")),
    });

    await expect(handlers.reconnect({})).rejects.toThrow(/服务器 id/);
    await expect(handlers.reconnect({ id: "jira" })).resolves.toMatchObject({
      id: "jira",
      state: "READY",
    });
    expect(reconnect).toHaveBeenCalledWith("jira");
  });

  it("按 id 原子合并服务器并同步 manager", () => {
    const save = vi.fn(() => ({ config: { version: 1, servers: [] }, diff: ["servers"] }));
    const store = {
      load: () => ({
        config: {
          version: 1 as const,
          servers: [{ id: "existing", enabled: true, transport: "stdio" as const, command: "old" }],
        },
        warnings: [],
        source: "loaded" as const,
      }),
      save,
    } as unknown as McpConfigStore;
    const manager = { sync: vi.fn() } as unknown as McpManager;
    const handlers = createMcpHandlers({
      store,
      manager,
      exportRoot: fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-export-")),
    });

    const result = handlers.importConfig({
      version: 1,
      defaults: { retry: { max: 2 } },
      servers: [
        { id: "existing", enabled: true, transport: "stdio", command: "new" },
        { id: "remote", enabled: true, transport: "http", url: "https://mcp.example.com" },
      ],
    });

    expect(result).toEqual({
      imported: 1,
      updated: 1,
      total: 2,
      ids: ["existing", "remote"],
    });
    expect(save).toHaveBeenCalledWith({
      defaults: { retry: { max: 2 } },
      servers: [
        expect.objectContaining({ id: "existing", command: "new" }),
        expect.objectContaining({ id: "remote", transport: "http" }),
      ],
    });
    expect(manager.sync).toHaveBeenCalledOnce();
  });

  it("拒绝同一批 JSON 中的重复服务器 id，且不写入", () => {
    const save = vi.fn();
    const store = {
      load: () => ({
        config: { version: 1 as const, servers: [] },
        warnings: [],
        source: "loaded" as const,
      }),
      save,
    } as unknown as McpConfigStore;
    const handlers = createMcpHandlers({
      store,
      manager: { sync: vi.fn() } as unknown as McpManager,
      exportRoot: fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-export-")),
    });

    expect(() =>
      handlers.importConfig({
        version: 1,
        servers: [
          { id: "same", enabled: true, transport: "stdio", command: "a" },
          { id: "same", enabled: true, transport: "stdio", command: "b" },
        ],
      }),
    ).toThrow(/重复服务器 id/);
    expect(save).not.toHaveBeenCalled();
  });

  it("通过受信文件选择结果导出可再次导入的 JSON 文件", async () => {
    const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-export-"));
    const selectedPath = path.join(exportRoot, "chosen-mcp-config");
    const selectExportPath = vi.fn(async () => selectedPath);
    const config = {
      version: 1 as const,
      defaults: { retry: { max: 2 } },
      servers: [
        { id: "local", enabled: true, transport: "stdio" as const, command: "npx" },
        { id: "remote", enabled: false, transport: "http" as const, url: "https://mcp.test" },
      ],
    };
    const handlers = createMcpHandlers({
      store: {
        load: () => ({ config, warnings: [], source: "loaded" as const }),
      } as unknown as McpConfigStore,
      manager: { sync: vi.fn() } as unknown as McpManager,
      exportRoot,
      selectExportPath,
    });

    const result = await handlers.exportConfig();

    expect(result.count).toBe(2);
    expect(result.canceled).toBe(false);
    expect(result.fileName).toBe("chosen-mcp-config.json");
    expect(selectExportPath).toHaveBeenCalledWith(
      expect.stringMatching(/^mcp-servers-\d{8}T\d{6}Z\.json$/),
    );
    expect(JSON.parse(result.content)).toEqual(config);
    expect(JSON.parse(fs.readFileSync(result.path, "utf8"))).toEqual(config);
    expect(path.dirname(result.path)).toBe(exportRoot);
  });

  it("取消文件选择时不写入导出文件", async () => {
    const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-export-"));
    const handlers = createMcpHandlers({
      store: {
        load: () => ({
          config: { version: 1 as const, servers: [] },
          warnings: [],
          source: "loaded" as const,
        }),
      } as unknown as McpConfigStore,
      manager: { sync: vi.fn() } as unknown as McpManager,
      exportRoot,
      selectExportPath: async () => null,
    });

    const result = await handlers.exportConfig();

    expect(result.canceled).toBe(true);
    expect(result.path).toBe("");
    expect(fs.readdirSync(exportRoot)).toEqual([]);
  });

  it("配置校验已回退时拒绝导出，避免备份错误配置", async () => {
    const handlers = createMcpHandlers({
      store: {
        load: () => ({
          config: { version: 1 as const, servers: [] },
          warnings: [{ path: "servers", message: "invalid" }],
          source: "fallback" as const,
        }),
      } as unknown as McpConfigStore,
      manager: { sync: vi.fn() } as unknown as McpManager,
      exportRoot: fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-export-")),
    });

    await expect(handlers.exportConfig()).rejects.toThrow(/不能导出回退配置/);
  });
});

describe("Jira MCP 配置 handler", () => {
  it("只允许绑定已存在的 MCP 服务器并支持拨测", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-jira-mcp-handler-"));
    const mcpStore = new McpConfigStore(path.join(dir, "mcp-servers.json"));
    mcpStore.save({
      servers: [{ id: "jira-prod", enabled: true, transport: "http", url: "https://mcp.test" }],
    });
    const store = new JiraMcpConfigStore(path.join(dir, "jira-mcp.json"));
    const source = {
      searchPage: vi.fn(async () => ({ issues: [], startAt: 0, total: 9, isLast: true })),
    } as unknown as JiraTicketSource;
    const handlers = createJiraMcpHandlers({ store, source, mcpStore });

    expect(() =>
      handlers.saveConfig({
        version: 1,
        serverId: "missing",
      }),
    ).toThrow(/服务器不存在/);

    handlers.saveConfig({
      version: 1,
      serverId: "jira-prod",
    });
    expect(handlers.getConfig()).toMatchObject({ configured: true });
    await expect(handlers.test()).resolves.toEqual({ ok: true, count: 0, total: 9 });
  });
});
