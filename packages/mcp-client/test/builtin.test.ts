import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import {
  applyBuiltinEndpoints,
  BUILTIN_SERVER_PRESETS,
  builtinServerDefaults,
  endpointKey,
  isBuiltinServerId,
  missingEndpoints,
} from "../src/builtin";
import { McpConfigStore } from "../src/config-store";
import {
  migrateHeaderSecrets,
  parseVaultRef,
  resolveServerSecrets,
  vaultEntriesOf,
} from "../src/secrets";
import type { McpServerConfig } from "../src/types";

function tempStore(name: string): McpConfigStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mx-builtin-${name}-`));
  return new McpConfigStore(path.join(dir, "mcp-servers.json"));
}

/**
 * 模板不带地址，落盘前必须先补齐（http 缺 url 过不了 schema）。
 * 测试里统一填占位地址，等价于用户在 UI 手填后保存。
 */
function seedConfigs(): McpServerConfig[] {
  return BUILTIN_SERVER_PRESETS.map((preset) =>
    applyBuiltinEndpoints(
      preset,
      Object.fromEntries(
        preset.endpoints.map((field) => [
          endpointKey(field),
          field.kind === "url"
            ? `https://mcp.example.invalid/${preset.server.id}`
            : `https://site.example.invalid/${preset.server.id}`,
        ]),
      ),
    ),
  );
}

describe("内置 MCP 服务器", () => {
  it("内置预设的 Token 位只存 vault 引用，不含明文", () => {
    expect(BUILTIN_SERVER_PRESETS.map((p) => p.server.id)).toEqual(["mcp-confluence", "mcp-jira"]);
    for (const preset of BUILTIN_SERVER_PRESETS) {
      expect(preset.secrets.length).toBeGreaterThan(0);
      for (const field of preset.secrets) {
        expect(preset.server.headers?.[field.header]).toBe(`vault://${field.entry}`);
      }
      // 除引用位外没有其他形似 token 的明文值。
      for (const [key, value] of Object.entries(preset.server.headers ?? {})) {
        if (key.toUpperCase().includes("TOKEN")) expect(parseVaultRef(value)).not.toBeNull();
      }
    }
    expect(isBuiltinServerId("mcp-jira")).toBe(true);
    expect(isBuiltinServerId("something-else")).toBe(false);
  });

  it("模板不含任何服务地址，地址位全部声明为待填", () => {
    // 应用不内置站点/服务端地址：整份预设里不该出现任何 URL。
    expect(JSON.stringify(BUILTIN_SERVER_PRESETS.map((p) => p.server))).not.toMatch(/https?:\/\//);
    for (const preset of BUILTIN_SERVER_PRESETS) {
      expect(preset.server.url).toBeUndefined();
      expect(preset.endpoints.length).toBeGreaterThan(0);
      // 每个模板都要求填 MCP 服务端地址本身。
      expect(preset.endpoints.some((f) => f.kind === "url")).toBe(true);
      // 站点地址位对应的请求头在模板里留空，等用户填。
      for (const field of preset.endpoints) {
        if (field.kind === "header") {
          expect(preset.server.headers?.[field.header!]).toBeUndefined();
        }
      }
      // 未填任何地址时，缺失清单就是全部地址位。
      expect(missingEndpoints(preset, {})).toEqual(preset.endpoints.map((f) => f.label));
    }
  });

  it("填入地址后得到可保存配置，凭证位仍是引用", () => {
    const preset = BUILTIN_SERVER_PRESETS.find((p) => p.server.id === "mcp-jira")!;

    const config = applyBuiltinEndpoints(preset, {
      url: " https://mcp.example.invalid/jira/mcp ",
      "X-JIRA-URL": "https://jira.example.invalid",
    });

    // 前后空格被裁掉，避免用户粘贴时带进空白。
    expect(config.url).toBe("https://mcp.example.invalid/jira/mcp");
    expect(config.headers?.["X-JIRA-URL"]).toBe("https://jira.example.invalid");
    expect(config.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
    expect(missingEndpoints(preset, { url: config.url, ...config.headers })).toEqual([]);
    // 模板对象本身不被改写。
    expect(preset.server.url).toBeUndefined();
  });

  it("只填一半地址时缺失清单点名剩下的项", () => {
    const preset = BUILTIN_SERVER_PRESETS.find((p) => p.server.id === "mcp-confluence")!;
    expect(missingEndpoints(preset, { url: "https://mcp.example.invalid/confluence/mcp" })).toEqual(
      ["Confluence 站点地址"],
    );
    // 空白串等同未填。
    expect(missingEndpoints(preset, { url: "   ", "X-Confluence-URL": "  " })).toHaveLength(2);
  });

  it("播种只补缺失项，不覆盖用户已改配置", () => {
    const store = tempStore("seed");
    const first = store.seedBuiltins(seedConfigs());
    expect(first.added).toEqual(["mcp-confluence", "mcp-jira"]);

    // 模板副本本身不含地址，改名前先补上地址才能落盘。
    expect(builtinServerDefaults("mcp-jira")?.url).toBeUndefined();
    const seeded = seedConfigs().find((s) => s.id === "mcp-jira")!;
    store.upsertServer({ ...seeded, name: "我的 Jira" });
    const second = store.seedBuiltins(seedConfigs());
    expect(second.added).toEqual([]);
    expect(second.config.servers.find((s) => s.id === "mcp-jira")?.name).toBe("我的 Jira");
  });

  it("被删除的内置服务器不会在下次播种时复活，清除记录后可恢复", () => {
    const store = tempStore("removed");
    store.seedBuiltins(seedConfigs());
    store.removeServer("mcp-jira");
    store.markBuiltinRemoved("mcp-jira");

    const afterRemoval = store.seedBuiltins(seedConfigs());
    expect(afterRemoval.added).toEqual([]);
    expect(afterRemoval.config.servers.map((s) => s.id)).toEqual(["mcp-confluence"]);

    store.clearBuiltinRemoved("mcp-jira");
    const restored = store.seedBuiltins(seedConfigs());
    expect(restored.added).toEqual(["mcp-jira"]);
  });
});

describe("请求头凭证解析", () => {
  const server: McpServerConfig = {
    id: "mcp-jira",
    enabled: true,
    transport: "http",
    url: "https://example.invalid/mcp",
    headers: { "X-JIRA-URL": "https://jira.invalid", "X-JIRA-TOKEN": "vault://mcp-jira-token" },
  };

  it("只解析 vault 引用位，其余请求头原样透传", async () => {
    expect(vaultEntriesOf(server)).toEqual(["mcp-jira-token"]);
    const resolved = await resolveServerSecrets(server, async () => "real-token");
    expect(resolved.headers).toEqual({
      "X-JIRA-URL": "https://jira.invalid",
      "X-JIRA-TOKEN": "real-token",
    });
    // 原配置不被改写，避免明文回流到配置存储。
    expect(server.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
  });

  it("凭证缺失时报错且错误信息不含值", async () => {
    await expect(
      resolveServerSecrets(server, async () => {
        throw new Error("entry missing");
      }),
    ).rejects.toThrow("vault 条目 mcp-jira-token 未配置");
    await expect(resolveServerSecrets(server, async () => "")).rejects.toThrow("为空");
    await expect(resolveServerSecrets(server)).rejects.toThrow("没有可用的凭证读取通道");
  });

  it("无 vault 引用时原样返回", async () => {
    const plain: McpServerConfig = { id: "p", enabled: true, transport: "stdio", command: "npx" };
    expect(await resolveServerSecrets(plain, async () => "x")).toBe(plain);
  });
});

describe("遗留明文凭证迁移", () => {
  const fields = [{ header: "X-JIRA-TOKEN", entry: "mcp-jira-token" }];
  const withPlain = (value: string): McpServerConfig => ({
    id: "mcp-jira",
    enabled: true,
    transport: "http",
    url: "https://example.invalid/jira/mcp",
    headers: { "X-JIRA-URL": "https://jira.example.invalid", "X-JIRA-TOKEN": value },
  });

  it("明文搬进 vault 并把 headers 换成引用", async () => {
    const written = new Map<string, string>();
    const { config, migrated } = await migrateHeaderSecrets(
      withPlain("plain-token-value"),
      fields,
      async (entry, value) => void written.set(entry, value),
    );
    expect(config.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
    // 非凭证位不受影响。
    expect(config.headers?.["X-JIRA-URL"]).toBe("https://jira.example.invalid");
    expect(written.get("mcp-jira-token")).toBe("plain-token-value");
    expect(migrated).toEqual([
      { serverId: "mcp-jira", header: "X-JIRA-TOKEN", entry: "mcp-jira-token" },
    ]);
  });

  it("已是引用时不写 vault 也不改配置对象", async () => {
    const already = withPlain("vault://mcp-jira-token");
    let writes = 0;
    const { config, migrated } = await migrateHeaderSecrets(already, fields, async () => {
      writes += 1;
    });
    expect(config).toBe(already);
    expect(migrated).toEqual([]);
    expect(writes).toBe(0);
  });

  it("vault 已有同名条目时只改引用，不覆盖用户后填的值", async () => {
    let writes = 0;
    const { config, migrated } = await migrateHeaderSecrets(
      withPlain("stale-token"),
      fields,
      async () => {
        writes += 1;
      },
      ["mcp-jira-token"],
    );
    expect(writes).toBe(0);
    expect(config.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
    expect(migrated).toHaveLength(1);
  });

  it("凭证位为空或缺失时不迁移", async () => {
    for (const value of ["", undefined]) {
      const server = withPlain("x");
      if (value === undefined) delete server.headers?.["X-JIRA-TOKEN"];
      else server.headers!["X-JIRA-TOKEN"] = value;
      const { migrated } = await migrateHeaderSecrets(server, fields, async () => {
        throw new Error("不应写入");
      });
      expect(migrated).toEqual([]);
    }
  });
});
