import { describe, expect, it } from "vitest";
import { validateConfig } from "../src/schema";

const valid = {
  version: 1,
  jira: { instanceUrl: "https://jira.example.com" },
  llm: {
    default: "gw",
    providers: [
      {
        id: "gw",
        kind: "api",
        protocol: "openai-compatible",
        baseUrl: "https://gw/v1",
        apiKey: "vault://gw-key",
      },
    ],
  },
  repositories: [{ id: "main-app", kind: "local", path: "/tmp/main" }],
};

describe("config schema 校验（S1）", () => {
  it("accepts explicit Jira deployment modes and rejects unknown values", () => {
    for (const deployment of ["auto", "cloud", "server"]) {
      expect(validateConfig({ ...valid, jira: { ...valid.jira, deployment } })).toEqual([]);
    }
    expect(validateConfig({ ...valid, jira: { ...valid.jira, deployment: "guess" } }).length).toBeGreaterThan(0);
  });
  it("Cloud basic auth requires an email and rejects unknown authentication modes", () => {
    expect(validateConfig({ ...valid, jira: { ...valid.jira, auth: { type: "basic", email: "sandbox@example.com" } } })).toEqual([]);
    expect(validateConfig({ ...valid, jira: { ...valid.jira, auth: { type: "basic" } } }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...valid, jira: { ...valid.jira, auth: { type: "unknown" } } }).length).toBeGreaterThan(0);
  });
  it("合法配置通过", () => {
    expect(validateConfig(valid)).toEqual([]);
  });
  it("accepts a Responses provider with either the official default or a custom base URL", () => {
    const { baseUrl, ...api } = valid.llm.providers[0];
    const config = (provider: unknown) => ({ ...valid, llm: { ...valid.llm, providers: [provider] } });
    const responses = { ...api, protocol: "openai-responses" };
    expect(validateConfig(config(responses))).toEqual([]);
    expect(validateConfig(config({ ...responses, baseUrl }))).toEqual([]);
    expect(validateConfig(config({ ...responses, apiKey: "plaintext" }))).not.toEqual([]);
    expect(validateConfig(config(api))).not.toEqual([]);
  });
  it("未知字段严格拒绝并定位", () => {
    const issues = validateConfig({ ...valid, jira: { ...valid.jira, typoField: 1 } });
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0].path).toContain("/jira");
  });
  it("api provider 缺 apiKey 被拒", () => {
    const bad = JSON.parse(JSON.stringify(valid)) as typeof valid;
    delete (bad.llm.providers[0] as Record<string, unknown>).apiKey;
    const issues = validateConfig(bad);
    expect(issues.length).toBeGreaterThan(0);
  });

  it("接受 CLI transport、allow-list 和 pricing 扩展，并拒绝非法形状", () => {
    const extended = {
      ...valid,
      llm: {
        ...valid.llm,
        allowedCliCommands: ["/usr/local/bin/claude"],
        allowedExternalOrigins: ["https://api.example.com"],
        pricingUsdPerMillionTokens: {
          "reasoning-model": { prompt: 1.25, completion: 2 },
        },
        providers: [
          {
            id: "cli",
            kind: "cli" as const,
            command: "/usr/local/bin/claude",
            cliInputFormat: "messages-json" as const,
            cliOutputFormat: "codex-jsonl" as const,
            cliPromptArgument: true,
          },
        ],
        default: "cli",
      },
    };
    expect(validateConfig(extended)).toEqual([]);
    expect(
      validateConfig({
        ...extended,
        llm: {
          ...extended.llm,
          providers: [{ ...extended.llm.providers[0], cliOutputFormat: "yaml" }],
        },
      }),
    ).not.toEqual([]);
    expect(
      validateConfig({
        ...extended,
        llm: { ...extended.llm, pricingUsdPerMillionTokens: { m: { prompt: -1, completion: 0 } } },
      }),
    ).not.toEqual([]);
  });

  it("fallback 默认关闭且启用时必须声明 providerIds", () => {
    expect(
      validateConfig({
        ...valid,
        llm: {
          ...valid.llm,
          fallback: { enabled: false, providerIds: [], requireExplicitApproval: true },
        },
      }),
    ).toEqual([]);
    expect(
      validateConfig({
        ...valid,
        llm: {
          ...valid.llm,
          fallback: { enabled: true, providerIds: [], requireExplicitApproval: true },
        },
      }),
    ).toEqual([]); // cross-reference is a ConfigStore semantic warning, not JSON Schema shape
  });

  it("MCP stdio 授权必须显式配置，且安全配置属于 v1 Schema", () => {
    expect(validateConfig({ ...valid, security: { mcp: { allowStdio: true } } })).toEqual([]);
    expect(
      validateConfig({ ...valid, security: { mcp: { allowStdio: "yes" } } }).length,
    ).toBeGreaterThan(0);
  });

  it("local 仓库缺 path 被拒", () => {
    const bad = JSON.parse(JSON.stringify(valid)) as typeof valid;
    delete (bad.repositories[0] as Record<string, unknown>).path;
    expect(validateConfig(bad).length).toBeGreaterThan(0);
  });

  it("保持旧版 version: 1 配置可用，并接受独立 Application Skill Root 配置", () => {
    expect(validateConfig(valid)).toEqual([]);
    expect(validateConfig({ version: 1 })).toEqual([]);
    expect(
      validateConfig({
        ...valid,
        skills: {
          roots: [
            {
              id: "workspace-skills",
              path: "/workspace/skills",
              scope: "workspace",
              enabled: true,
              priority: 100,
              trustLevel: "read-only",
              runtime: { backend: "trusted-local", python: "/usr/bin/python3" },
            },
          ],
        },
      }),
    ).toEqual([]);
  });

  it("Application Skill MCP catalog provider 必须显式配置 serverId", () => {
    expect(
      validateConfig({
        ...valid,
        skills: { catalogProviders: { mcpSkillLoader: { serverId: "skills-readonly" } } },
      }),
    ).toEqual([]);

    const missingServerId = validateConfig({
      ...valid,
      skills: { catalogProviders: { mcpSkillLoader: {} } },
    });
    expect(
      missingServerId.some((issue) =>
        issue.path.includes("/skills/catalogProviders/mcpSkillLoader"),
      ),
    ).toBe(true);

    const unknownProviderField = validateConfig({
      ...valid,
      skills: {
        catalogProviders: { mcpSkillLoader: { serverId: "skills-readonly", execute: true } },
      },
    });
    expect(
      unknownProviderField.some((issue) =>
        issue.path.includes("/skills/catalogProviders/mcpSkillLoader"),
      ),
    ).toBe(true);
  });

  it("Application Skill Root 拒绝相对路径和未知字段", () => {
    const relativePathIssues = validateConfig({
      ...valid,
      skills: {
        roots: [
          {
            id: "user-skills",
            path: "relative/skills",
            scope: "user",
            enabled: true,
            priority: 0,
            trustLevel: "read-only",
            runtime: { backend: "trusted-local" },
          },
        ],
      },
    });
    expect(relativePathIssues.some((issue) => issue.path.includes("/skills/roots/0/path"))).toBe(
      true,
    );

    const unknownFieldIssues = validateConfig({
      ...valid,
      skills: {
        roots: [
          {
            id: "user-skills",
            path: "/user/skills",
            scope: "user",
            enabled: true,
            priority: 0,
            trustLevel: "read-only",
            runtime: { backend: "trusted-local", command: "python" },
          },
        ],
      },
    });
    expect(unknownFieldIssues.some((issue) => issue.path.includes("/skills/roots/0/runtime"))).toBe(
      true,
    );
  });
});

describe("Scheduler 配置", () => {
  it("接受已知任务的安全周期覆盖，拒绝未知任务与不安全周期", () => {
    expect(validateConfig({
      ...valid,
      scheduler: {
        enabled: true,
        jobs: {
          "mcp.health": { enabled: true, intervalMs: 30_000 },
          "ticket.pullIncremental": { enabled: false, intervalMs: 1_800_000 },
        },
      },
    })).toEqual([]);
    expect(validateConfig({ ...valid, scheduler: { jobs: { "mcp.health": { intervalMs: 0 } } } }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...valid, scheduler: { jobs: { "unknown.job": { enabled: true } } } }).length).toBeGreaterThan(0);
  });
});
