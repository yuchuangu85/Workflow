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
});
