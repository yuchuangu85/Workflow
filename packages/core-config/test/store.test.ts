import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { ConfigStore, projectConfigFile } from "../src/store";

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

  it("语义校验：llm.default 必须存在", () => {
    write(userFile, {
      ...base,
      llm: { default: "missing", providers: [{ id: "gw", kind: "cli", command: "claude" }] },
    });
    const store = new ConfigStore({ userFile });
    const { warnings } = store.load();
    expect(warnings.some((w) => w.path === "/llm/default")).toBe(true);
  });
});
