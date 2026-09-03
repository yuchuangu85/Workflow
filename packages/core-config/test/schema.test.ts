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
  it("合法配置通过", () => {
    expect(validateConfig(valid)).toEqual([]);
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
    expect(missingServerId.some((issue) => issue.path.includes("/skills/catalogProviders/mcpSkillLoader"))).toBe(true);

    const unknownProviderField = validateConfig({
      ...valid,
      skills: { catalogProviders: { mcpSkillLoader: { serverId: "skills-readonly", execute: true } } },
    });
    expect(unknownProviderField.some((issue) => issue.path.includes("/skills/catalogProviders/mcpSkillLoader"))).toBe(true);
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
