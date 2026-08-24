import { describe, expect, it, vi } from "vitest";
import type { McpConfigStore, McpManager } from "@mx/mcp-client";
import { createMcpHandlers } from "../src/handlers";

describe("MCP JSON 配置 handler", () => {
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
    const handlers = createMcpHandlers({ store, manager });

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
});
