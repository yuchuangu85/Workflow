import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { ConfigStore, projectConfigFile, semanticIssues } from "../src/store";
import { validateConfig } from "../src/schema";
import { DEFAULT_BUDGETS_CONFIG, DEFAULT_DATA_LIFECYCLE_CONFIG } from "../src/types";

const base = {
  version: 1,
  jira: { instanceUrl: "https://jira.example.com" },
};

function write(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

describe("ConfigStore（S1）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-config-"));
  const userFile = path.join(root, "config.json");
  const projectFile = projectConfigFile(path.join(root, "proj"));

  it("用户级 + 项目级合并（project > user，数组整体替换）", () => {
    write(userFile, {
      ...base,
      logging: { retentionDays: 7 },
      repositories: [{ id: "a", kind: "local", path: "/tmp/a" }],
    });
    write(projectFile, {
      logging: { retentionDays: 3 },
      repositories: [{ id: "b", kind: "remote", url: "https://git.example.com/mx/b.git" }],
    });
    const store = new ConfigStore({ userFile, projectFile });
    const { config, warnings } = store.load();
    expect(config.logging?.retentionDays).toBe(3);
    expect(config.repositories?.map((r) => r.id)).toEqual(["b"]);
    expect(warnings).toEqual([]);
  });

  it("非法配置 fail-safe 回退上次可用", () => {
    write(userFile, { ...base, logging: { retentionDays: 7 } });
    fs.rmSync(projectFile, { force: true });
    const store = new ConfigStore({ userFile });
    const first = store.load();
    expect(first.source).toBe("loaded");
    write(userFile, { ...base, jira: { instanceUrl: "not-a-uri" } });
    const second = store.load();
    expect(second.source).toBe("fallback");
    expect(second.config.logging?.retentionDays).toBe(7);
    expect(second.warnings.length).toBeGreaterThan(0);
  });

  it("语义校验：default/fallback provider、CLI allow-list、origin 和 endpoint 必须一致", () => {
    const config = {
      ...base,
      llm: {
        default: "missing",
        allowedCliCommands: ["claude"],
        allowedExternalOrigins: ["https://api.example.com/path"],
        providers: [
          { id: "cli", kind: "cli" as const, command: "claude" },
          { id: "api", kind: "api" as const, baseUrl: "ftp://api.example.com/v1" },
        ],
        fallback: {
          enabled: true,
          providerIds: ["missing"],
          requireExplicitApproval: true as const,
        },
      },
    };
    const issues = semanticIssues(config);
    expect(issues.some((w) => w.path === "/llm/default")).toBe(true);
    expect(issues.some((w) => w.path === "/llm/fallback/providerIds")).toBe(true);
    expect(issues.some((w) => w.path.includes("allowedCliCommands"))).toBe(true);
    expect(issues.some((w) => w.path.includes("allowedExternalOrigins"))).toBe(true);
    expect(issues.some((w) => w.path.includes("/baseUrl"))).toBe(true);

    expect(
      semanticIssues({
        ...base,
        llm: {
          default: "cli",
          allowExternalApi: true,
          allowedCliCommands: ["/usr/local/bin/claude"],
          providers: [{ id: "cli", kind: "cli", command: "/usr/local/bin/claude" }],
        },
      }),
    ).toEqual([]);
  });

  it("CLI 同时要求命令 allow-list 和 allowExternalApi，且不能与 origin allow-list 共存", () => {
    const cliConfig = (overrides: Record<string, unknown> = {}) => ({
      ...base,
      llm: {
        default: "cli",
        providers: [{ id: "cli", kind: "cli" as const, command: "/usr/local/bin/claude" }],
        ...overrides,
      },
    });
    const noTrust = semanticIssues(cliConfig());
    expect(noTrust.some((issue) => issue.message.includes("allowedCliCommands"))).toBe(true);
    expect(noTrust.some((issue) => issue.message.includes("allowExternalApi=true"))).toBe(true);

    expect(
      semanticIssues(
        cliConfig({
          allowExternalApi: true,
          allowedCliCommands: ["/usr/local/bin/claude"],
        }),
      ),
    ).toEqual([]);

    const originRestricted = semanticIssues(
      cliConfig({
        allowExternalApi: true,
        allowedCliCommands: ["/usr/local/bin/claude"],
        allowedExternalOrigins: [],
      }),
    );
    expect(originRestricted.some((issue) => issue.message.includes("禁止使用 CLI"))).toBe(true);
  });

  it("allowExternalApi 控制公网 endpoint，缺省 origin 列表允许显式目的地，存在时精确限制", () => {
    const endpointConfig = (allowExternalApi: boolean, allowedExternalOrigins?: string[]) => ({
      ...base,
      llm: {
        default: "api",
        allowExternalApi,
        ...(allowedExternalOrigins ? { allowedExternalOrigins } : {}),
        providers: [{ id: "api", kind: "api" as const, baseUrl: "https://api.example.com/v1" }],
      },
    });
    expect(
      semanticIssues(endpointConfig(false)).some((issue) => issue.path.endsWith("/baseUrl")),
    ).toBe(true);
    expect(semanticIssues(endpointConfig(true))).toEqual([]);
    expect(
      semanticIssues(endpointConfig(true, ["https://other.example.com"])).some((issue) =>
        issue.message.includes("allowedExternalOrigins"),
      ),
    ).toBe(true);
    expect(semanticIssues(endpointConfig(true, ["https://api.example.com"]))).toEqual([]);
    expect(
      semanticIssues({
        ...base,
        llm: {
          default: "local",
          providers: [{ id: "local", kind: "api", baseUrl: "http://127.0.0.1:8787/v1" }],
        },
      }),
    ).toEqual([]);
  });

  it("仅明确本地地址免 allowExternalApi，未知 .internal/.local host 仍按外部目的地处理", () => {
    for (const endpoint of [
      "http://localhost:8787/v1",
      "http://127.42.0.1:8787/v1",
      "http://10.0.0.1/v1",
      "http://172.16.0.1/v1",
      "http://172.31.255.255/v1",
      "http://192.168.1.1/v1",
      "http://[::1]:8787/v1",
      "http://[fc00::1]/v1",
      "http://[fd00::1]/v1",
    ]) {
      expect(
        semanticIssues({
          ...base,
          llm: { default: "api", providers: [{ id: "api", kind: "api", baseUrl: endpoint }] },
        }),
      ).toEqual([]);
    }

    for (const endpoint of [
      "http://service.internal/v1",
      "http://service.local/v1",
      "http://169.254.1.1/v1",
      "http://[fe80::1]/v1",
    ]) {
      expect(
        semanticIssues({
          ...base,
          llm: { default: "api", providers: [{ id: "api", kind: "api", baseUrl: endpoint }] },
        }).some((issue) => issue.message.includes("allowExternalApi=true")),
      ).toBe(true);
    }
  });

  it("provider endpoint 拒绝 userinfo 和 hash，但允许普通 query", () => {
    for (const endpoint of [
      "https://user:pass@api.example.com/v1",
      "https://api.example.com/v1#fragment",
    ]) {
      expect(
        semanticIssues({
          ...base,
          llm: {
            default: "api",
            allowExternalApi: true,
            providers: [{ id: "api", kind: "api", baseUrl: endpoint }],
          },
        }).some((issue) => issue.message.includes("HTTP(S)")),
      ).toBe(true);
    }
    expect(
      semanticIssues({
        ...base,
        llm: {
          default: "api",
          allowExternalApi: true,
          providers: [{ id: "api", kind: "api", baseUrl: "https://api.example.com/v1?mode=test" }],
        },
      }),
    ).toEqual([]);
  });

  it("origin allow-list 拒绝 userinfo、query、fragment、路径和非 canonical origin", () => {
    for (const origin of [
      "https://user:pass@api.example.com",
      "https://api.example.com?token=1",
      "https://api.example.com#fragment",
      "https://api.example.com/v1",
      "https://api.example.com/",
      "ftp://api.example.com",
      "http://127.0.0.1:8787",
      "http://localhost:8787",
    ]) {
      const issues = semanticIssues({
        ...base,
        llm: {
          default: "api",
          providers: [{ id: "api", kind: "api" }],
          allowedExternalOrigins: [origin],
        },
      });
      expect(issues.some((issue) => issue.path.includes("allowedExternalOrigins"))).toBe(true);
    }
  });

  it("运行时 pricing 拒绝 NaN 和 Infinity", () => {
    const issues = semanticIssues({
      ...base,
      llm: {
        default: "api",
        providers: [{ id: "api", kind: "api" }],
        pricingUsdPerMillionTokens: {
          m: { prompt: Number.NaN, completion: Number.POSITIVE_INFINITY },
        },
      },
    });
    expect(issues.map((issue) => issue.path)).toEqual([
      "/llm/pricingUsdPerMillionTokens/m/prompt",
      "/llm/pricingUsdPerMillionTokens/m/completion",
    ]);
  });

  it("语义校验：llm.default 必须存在", () => {
    write(userFile, {
      ...base,
      llm: { default: "missing", providers: [{ id: "gw", kind: "cli", command: "claude" }] },
    });
    const store = new ConfigStore({ userFile });
    const { warnings } = store.load();
    expect(warnings.some((w) => w.path === "/llm/default")).toBe(true);
  });

  it("语义错误 fail-safe：不激活也不覆盖持久化 last-good", () => {
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-config-semantic-"));
    const isolatedFile = path.join(isolatedRoot, "config.json");
    const good = { ...base, logging: { retentionDays: 14 } };
    write(isolatedFile, good);
    expect(new ConfigStore({ userFile: isolatedFile }).load()).toMatchObject({ source: "loaded" });

    write(isolatedFile, {
      ...base,
      llm: {
        default: "missing",
        allowExternalApi: true,
        providers: [
          {
            id: "actual",
            kind: "api",
            protocol: "openai-compatible",
            baseUrl: "https://api.example.com/v1",
            apiKey: "vault://actual-key",
          },
        ],
      },
    });
    const failed = new ConfigStore({ userFile: isolatedFile }).load();
    expect(failed.source).toBe("fallback");
    expect(failed.config.logging?.retentionDays).toBe(14);
    expect(JSON.parse(fs.readFileSync(`${isolatedFile}.last-good.json`, "utf8"))).toEqual(good);
  });

  it("损坏 JSON 冷启动时回退持久化 last-good", () => {
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-config-json-"));
    const isolatedFile = path.join(isolatedRoot, "config.json");
    const good = { ...base, logging: { retentionDays: 21 } };
    write(isolatedFile, good);
    expect(new ConfigStore({ userFile: isolatedFile }).load().source).toBe("loaded");

    fs.writeFileSync(isolatedFile, '{"version": 1,');
    const recovered = new ConfigStore({ userFile: isolatedFile }).load();
    expect(recovered.source).toBe("fallback");
    expect(recovered.config).toEqual(good);
    expect(recovered.warnings).toEqual([
      { path: isolatedFile, message: "配置文件不是合法 JSON" },
    ]);
  });

  it("save 原子持久化配置并拒绝语义不安全配置", () => {
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-config-save-"));
    const isolatedFile = path.join(isolatedRoot, "config.json");
    const store = new ConfigStore({ userFile: isolatedFile });
    const good = { ...base, logging: { retentionDays: 9 } };
    expect(store.save(good)).toMatchObject({ source: "loaded", warnings: [] });
    expect(JSON.parse(fs.readFileSync(isolatedFile, "utf8"))).toEqual(good);
    expect(fs.readdirSync(isolatedRoot).some((file) => file.endsWith(".tmp"))).toBe(false);

    const bad = {
      ...base,
      llm: {
        default: "missing",
        allowExternalApi: true,
        providers: [
          {
            id: "actual",
            kind: "api",
            protocol: "openai-compatible",
            baseUrl: "https://api.example.com/v1",
            apiKey: "vault://actual-key",
          },
        ],
      },
    };
    const rejected = store.save(bad);
    expect(rejected.source).toBe("fallback");
    expect(rejected.warnings.some((issue) => issue.path === "/llm/default")).toBe(true);
    expect(JSON.parse(fs.readFileSync(isolatedFile, "utf8"))).toEqual(good);
  });

  it("dataLifecycle/budgets 接受安全配置并可通过显式默认值合并", () => {
    const configured = {
      ...base,
      dataLifecycle: {
        autoCleanup: true,
        workspaceRetentionDays: 14,
        backupsKeep: 2,
        rules: {
          attachments: { mode: "automatic", retentionDays: 5, maxBytes: 1024 },
          preferences: { mode: "manual", retentionDays: 90 },
        },
      },
      budgets: {
        freeDiskBytes: {
          softLimit: 3 * 1024 ** 3,
          hardLimit: 2 * 1024 ** 3,
          softAction: "warn",
          hardAction: "reject",
        },
      },
      scheduler: { jobs: { "workspace.cleanup": { enabled: true, intervalMs: 86_400_000 } } },
    };
    expect(validateConfig(configured)).toEqual([]);
    expect(
      validateConfig({
        ...base,
        dataLifecycle: { rules: { unknown: { mode: "manual" } } },
      }).some((issue) => issue.path === "/dataLifecycle/rules"),
    ).toBe(true);

    write(userFile, base);
    const loaded = new ConfigStore({
      userFile,
      defaults: {
        dataLifecycle: DEFAULT_DATA_LIFECYCLE_CONFIG,
        budgets: DEFAULT_BUDGETS_CONFIG,
      },
    }).load();
    expect(loaded.config.dataLifecycle).toEqual(DEFAULT_DATA_LIFECYCLE_CONFIG);
    expect(loaded.config.budgets).toEqual({});
  });

  it("dataLifecycle/budgets 拒绝危险形状、未知预算和缺失动作", () => {
    expect(
      validateConfig({
        ...base,
        dataLifecycle: { autoCleanup: false, workspaceRetentionDays: -1 },
      }).some((issue) => issue.path === "/dataLifecycle/workspaceRetentionDays"),
    ).toBe(true);
    expect(
      validateConfig({
        ...base,
        budgets: { freeDiskBytes: { hardLimit: 1024 } },
      }).some((issue) => issue.path === "/budgets/freeDiskBytes"),
    ).toBe(true);
    expect(
      validateConfig({
        ...base,
        budgets: { unknownBudget: { softLimit: 1, softAction: "warn" } },
      }).some((issue) => issue.path === "/budgets"),
    ).toBe(true);
  });

  it("Schema 错误在语义校验前 fail-safe，不因畸形嵌套字段抛异常", () => {
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-config-shape-"));
    const isolatedFile = path.join(isolatedRoot, "config.json");
    const good = { ...base, logging: { retentionDays: 5 } };
    write(isolatedFile, good);
    const store = new ConfigStore({ userFile: isolatedFile });
    expect(store.load().source).toBe("loaded");

    write(isolatedFile, {
      ...base,
      llm: {
        default: "api",
        providers: [{ id: "api", kind: "api" }],
        fallback: { enabled: true },
      },
    });
    expect(() => store.load()).not.toThrow();
    expect(store.load()).toMatchObject({ source: "fallback", config: good });
  });
});
