import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { McpConfigStore } from "../src/config-store";
import { semanticIssues, validateMcpConfig } from "../src/schema";
import { migrateHeaderSecrets, resolveServerSecrets, vaultEntriesOf } from "../src/secrets";
import type { McpServerConfig } from "../src/types";

const server = (extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  id: "secure",
  enabled: true,
  transport: "stdio",
  command: "node",
  ...extra,
});

describe("MCP config/security schema", () => {
  it("toolPolicy.requiresApproval 与 server-root quota 的 type/schema 一致", () => {
    const config = {
      version: 1,
      servers: [
        server({
          toolPolicy: { mode: "deny", list: ["unsafe"], requiresApproval: ["mutate"] },
          quota: { qps: 2.5, dailyLimit: 100, maxConcurrent: 3 },
        }),
      ],
    };
    expect(validateMcpConfig(config)).toEqual([]);
    expect(
      validateMcpConfig({
        ...config,
        routing: {
          capabilities: {
            get_issue: { providers: ["mcp:mcp-jira", "rest:jira-rest"] },
          },
        },
      }),
    ).toEqual([]);
  });

  it("quota 非正数、过大值和重复 approval 名称被 schema 拒绝", () => {
    for (const quota of [{ qps: 0 }, { qps: 1001 }, { dailyLimit: 0 }, { maxConcurrent: 101 }]) {
      expect(validateMcpConfig({ version: 1, servers: [server({ quota })] })).not.toEqual([]);
    }
    expect(
      validateMcpConfig({
        version: 1,
        servers: [
          server({
            toolPolicy: { mode: "deny", list: [], requiresApproval: ["mutate", "mutate"] },
          }),
        ],
      }),
    ).not.toEqual([]);
  });

  it("envFile、重复 id 和不安全 URL 都由 validateMcpConfig 阻断且不重复为 warning", () => {
    const envFileConfig = { version: 1 as const, servers: [server({ envFile: "/tmp/.env" })] };
    expect(validateMcpConfig(envFileConfig)).not.toEqual([]);
    expect(semanticIssues(envFileConfig)).toEqual([]);

    expect(
      validateMcpConfig({ version: 1, servers: [server(), server()] }).some((issue) =>
        issue.message.includes("服务器 id 重复"),
      ),
    ).toBe(true);
    expect(
      validateMcpConfig({
        version: 1,
        servers: [
          {
            id: "remote",
            enabled: true,
            transport: "http",
            url: "http://localhost.example/mcp",
          },
        ],
      }).some((issue) => issue.message.includes("HTTPS")),
    ).toBe(true);
  });
});

describe("Vault injection", () => {
  it("同时解析 headers、env 与 auth，原配置只保留引用", async () => {
    const config = server({
      headers: { "X-Service-Token": "vault://header-token", Plain: "safe" },
      env: { API_TOKEN: "vault://env-token", MODE: "read-only" },
      auth: "vault://auth-token",
    });
    expect(vaultEntriesOf(config)).toEqual(["header-token", "env-token", "auth-token"]);
    const resolved = await resolveServerSecrets(config, async (entry) => `secret:${entry}`);
    expect(resolved.headers).toEqual({
      "X-Service-Token": "secret:header-token",
      Plain: "safe",
      Authorization: "Bearer secret:auth-token",
    });
    expect(resolved.env).toEqual({ API_TOKEN: "secret:env-token", MODE: "read-only" });
    expect(resolved.headers?.Authorization).toBe("Bearer secret:auth-token");
    expect(resolved.auth).toBeUndefined();
    expect(config.headers?.["X-Service-Token"]).toBe("vault://header-token");
    expect(config.env?.API_TOKEN).toBe("vault://env-token");
    expect(config.auth).toBe("vault://auth-token");
  });

  it("无 resolver、缺失值、畸形 vault 引用与 envFile 均 fail-closed，错误不含 secret", async () => {
    await expect(resolveServerSecrets(server({ env: { TOKEN: "vault://token" } }))).rejects.toThrow(
      "没有可用的凭证读取通道",
    );
    await expect(
      resolveServerSecrets(server({ auth: "vault://token" }), async () => {
        throw new Error("super-secret-value");
      }),
    ).rejects.not.toThrow("super-secret-value");
    await expect(
      resolveServerSecrets(
        server({ headers: { Authorization: "vault://bad/path" } }),
        async () => "x",
      ),
    ).rejects.toThrow("无效 vault 引用");
    await expect(
      resolveServerSecrets(
        server({ auth: "vault://token", headers: { authorization: "Bearer existing" } }),
        async () => "resolved",
      ),
    ).rejects.toThrow("同时配置 auth 与 authorization");
    await expect(
      resolveServerSecrets(server({ envFile: "/tmp/.env" }), async () => "x"),
    ).rejects.toThrow("envFile 不受支持");
  });
});

describe("credential persistence boundary", () => {
  const credentialNames = [
    "Authorization",
    "pRoXy-aUtHoRiZaTiOn",
    "Cookie",
    "Set-Cookie",
    "X-JIRA-TOKEN",
    "token",
    "KEY",
    "X-Api-Key",
    "apiKey",
    "apikey",
    "AWS_ACCESS_KEY_ID",
    "privateKey",
    "PASSWORD",
    "DB_PASSWORD",
    "passwd",
    "clientSecret",
    "SECRET",
    "CREDENTIALS",
    "AUTH",
    "JIRA_PAT",
    "jwt",
    "bearer",
    "pwd",
  ];

  it.each(["headers", "env"] as const)(
    "%s credential-like names require exact vault references",
    (section) => {
      for (const name of credentialNames) {
        for (const value of [
          "plaintext-must-not-appear",
          "",
          "vault://",
          "vault://bad/path",
          "vault://valid\n",
          " vault://valid",
          "Bearer vault://valid",
        ]) {
          const config = { version: 1, servers: [server({ [section]: { [name]: value } })] };
          const issues = validateMcpConfig(config);
          expect(issues, `${section}.${name}=${JSON.stringify(value)}`).toEqual([
            { path: `/servers/0/${section}/${name}`, message: expect.stringContaining("vault://") },
          ]);
          expect(JSON.stringify(issues)).not.toContain("plaintext-must-not-appear");
        }
        expect(
          validateMcpConfig({
            version: 1,
            servers: [server({ [section]: { [name]: "vault://entry-1" } })],
          }),
        ).toEqual([]);
      }
    },
  );

  it("auth always requires an exact reference, while benign header/env literals remain valid", () => {
    for (const auth of [
      "plaintext-auth",
      "",
      "vault://",
      "vault://token\n",
      "Bearer vault://token",
    ]) {
      const issues = validateMcpConfig({ version: 1, servers: [server({ auth })] });
      expect(issues.length).toBeGreaterThan(0);
      expect(JSON.stringify(issues)).not.toContain("plaintext-auth");
    }
    expect(
      validateMcpConfig({
        version: 1,
        servers: [
          server({
            auth: "vault://auth-entry",
            env: {
              PATH: "/usr/bin",
              JIRA_URL: "https://jira.invalid",
              HOME: "/home/service",
              MODE: "read-only",
              KEYBOARD_LAYOUT: "us",
            },
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              "X-JIRA-URL": "https://jira.invalid",
            },
          }),
        ],
      }),
    ).toEqual([]);
  });

  it("save rejects plaintext before disk writes or change events; legacy load fails closed", () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-credential-config-"));
    try {
      const file = join(root, "mcp.json");
      const store = new McpConfigStore(file);
      store.save({ version: 1, servers: [server()] });
      const original = readFileSync(file, "utf8");
      const changed = vi.fn();
      store.on("change", changed);
      for (const patch of [
        { headers: { Authorization: "disk-secret" } },
        { env: { API_KEY: "disk-secret" } },
        { auth: "disk-secret" },
      ]) {
        expect(() => store.save({ servers: [server(patch)] })).toThrow("配置校验失败");
        expect(readFileSync(file, "utf8")).toBe(original);
      }
      expect(changed).not.toHaveBeenCalled();
      writeFileSync(
        file,
        JSON.stringify({ version: 1, servers: [server({ env: { TOKEN: "legacy-secret" } })] }),
      );
      const loaded = new McpConfigStore(file).load();
      expect(loaded.source).toBe("fallback");
      expect(loaded.config.servers).toEqual([]);
      expect(JSON.stringify(loaded.warnings)).not.toContain("legacy-secret");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolved internal configs still work but cannot be persisted", async () => {
    const config = server({
      headers: { Authorization: "vault://header" },
      env: { TOKEN: "vault://env" },
    });
    const resolved = await resolveServerSecrets(config, async () => "resolved-in-memory");
    expect(await resolveServerSecrets(resolved)).toBe(resolved);
    expect(validateMcpConfig({ version: 1, servers: [resolved] })).toHaveLength(2);
    expect(validateMcpConfig({ version: 1, servers: [config] })).toEqual([]);
  });

  it("explicit legacy header migration yields a persistable reference without exposing the value", async () => {
    const original = server({ headers: { "X-JIRA-TOKEN": "legacy-secret" } });
    expect(validateMcpConfig({ version: 1, servers: [original] })).toHaveLength(1);
    const write = vi.fn(async () => undefined);
    const migrated = await migrateHeaderSecrets(
      original,
      [{ header: "X-JIRA-TOKEN", entry: "jira-token" }],
      write,
    );
    expect(write).toHaveBeenCalledWith("jira-token", "legacy-secret");
    expect(validateMcpConfig({ version: 1, servers: [migrated.config] })).toEqual([]);
    expect(JSON.stringify(migrated)).not.toContain("legacy-secret");
  });
});
