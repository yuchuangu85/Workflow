import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "../src/skill-root-store";
import { validateConfig } from "../src/schema";

function fixture(): { dir: string; configFile: string; store: SkillRootStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-skill-roots-"));
  const configFile = path.join(dir, "config.json");
  return { dir, configFile, store: new SkillRootStore(configFile) };
}

describe("SkillRootStore", () => {
  it("persists explicit Node/Shell interpreter paths and rejects relative or container host paths", () => {
    const { dir, configFile, store } = fixture();
    const root = {
      id: "scripts",
      path: dir,
      scope: "user",
      enabled: true,
      priority: 0,
      trustLevel: "trusted-local",
      runtime: { backend: "trusted-local", node: path.join(dir, "node"), shell: path.join(dir, "sh") },
    };
    store.save(root);
    expect(store.list()[0]!.runtime).toEqual(root.runtime);
    expect(validateConfig(JSON.parse(fs.readFileSync(configFile, "utf8")))).toEqual([]);
    for (const runtime of [
      { backend: "trusted-local", node: "node" },
      { backend: "trusted-local", shell: "sh" },
      { backend: "container", node: path.join(dir, "node") },
      { backend: "container", shell: path.join(dir, "sh") },
    ]) {
      expect(() => store.save({ ...root, runtime })).toThrow();
    }
  });

  it("在 version: 1 配置中持久化 Root，并保留旧配置字段", () => {
    const { dir, configFile, store } = fixture();
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        jira: { instanceUrl: "https://jira.example" },
        logging: { retentionDays: 7 },
      }),
    );
    const rootPath = path.join(dir, "skills");
    fs.mkdirSync(rootPath);

    const saved = store.save({
      id: "workspace-skills",
      path: rootPath,
      scope: "workspace",
      enabled: true,
      priority: 100,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local", python: "/usr/bin/python3" },
    });

    expect(saved.status).toBe("available");
    const persisted = JSON.parse(fs.readFileSync(configFile, "utf8")) as Record<string, unknown>;
    expect(persisted.jira).toEqual({ instanceUrl: "https://jira.example" });
    expect(persisted.logging).toEqual({ retentionDays: 7 });
    expect(validateConfig(persisted)).toEqual([]);
  });

  it("保留暂时不可用的目录配置，不会回退或隐式添加 Root", () => {
    const { dir, store } = fixture();
    const missing = path.join(dir, "missing");
    expect(store.list()).toEqual([]);
    expect(store.listEnabled()).toEqual([]);
    store.save({
      id: "missing-skills",
      path: missing,
      scope: "user",
      enabled: true,
      priority: 5,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    });

    expect(store.list()).toEqual([
      expect.objectContaining({ id: "missing-skills", path: missing, status: "unavailable" }),
    ]);
    expect(store.listEnabled().map((root) => root.id)).toEqual(["missing-skills"]);

    fs.mkdirSync(missing);
    expect(store.list()[0]).toMatchObject({
      id: "missing-skills",
      path: missing,
      status: "available",
    });

    store.save({
      id: "missing-skills",
      path: missing,
      scope: "user",
      enabled: false,
      priority: 5,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    });
    expect(store.listEnabled()).toEqual([]);
  });

  it("workspace 作用域优先于 user，同作用域按 priority 降序", () => {
    const { dir, store } = fixture();
    const root = (id: string, scope: "user" | "workspace", priority: number) => ({
      id,
      path: path.join(dir, id),
      scope,
      enabled: true,
      priority,
      trustLevel: "read-only" as const,
      runtime: { backend: "trusted-local" as const },
    });
    store.save(root("user-high", "user", 999));
    store.save(root("workspace-low", "workspace", 1));
    store.save(root("workspace-high", "workspace", 10));

    expect(store.list().map((item) => item.id)).toEqual([
      "workspace-high",
      "workspace-low",
      "user-high",
    ]);
  });

  it("支持修改与删除，并拒绝非法 IPC 载荷", () => {
    const { dir, store } = fixture();
    const rootPath = path.join(dir, "skills");
    store.save({
      id: "user-skills",
      path: rootPath,
      scope: "user",
      enabled: true,
      priority: 0,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    });
    store.save({
      id: "user-skills",
      path: rootPath,
      scope: "workspace",
      enabled: false,
      priority: 20,
      trustLevel: "sandboxed",
      runtime: {
        backend: "container",
        container: {
          engine: "podman",
          image: "registry.example/skill@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          network: "none",
        },
      },
    });
    expect(store.list()[0]).toMatchObject({
      id: "user-skills",
      scope: "workspace",
      enabled: false,
      priority: 20,
    });

    expect(() =>
      store.save({
        id: "bad",
        path: "relative/path",
        scope: "user",
        enabled: true,
        priority: 0,
        trustLevel: "read-only",
        runtime: { backend: "trusted-local" },
      }),
    ).toThrow(/absolute|\u7edd对/);
    expect(() =>
      store.save({
        id: "mutable-container",
        path: rootPath,
        scope: "user",
        enabled: true,
        priority: 0,
        trustLevel: "sandboxed",
        runtime: {
          backend: "container",
          container: { engine: "docker", image: "python:3.12", network: "none" },
        },
      }),
    ).toThrow(/sha256 digest/);
    expect(() => store.delete("unknown")).toThrow(/不存在/);
    expect(store.delete("user-skills")).toEqual({ ok: true });
    expect(store.list()).toEqual([]);
  });

  it("损坏或语义非法热更新时保留 last-good，并通过 ConfigStore 原子恢复保存", () => {
    const { dir, configFile, store } = fixture();
    const firstPath = path.join(dir, "first");
    const secondPath = path.join(dir, "second");
    fs.mkdirSync(firstPath);
    fs.mkdirSync(secondPath);
    store.save({
      id: "first",
      path: firstPath,
      scope: "user",
      enabled: true,
      priority: 1,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    });

    fs.writeFileSync(configFile, '{"version":1,');
    expect(store.list().map((root) => root.id)).toEqual(["first"]);

    fs.writeFileSync(
      configFile,
      JSON.stringify({ version: 1, llm: { default: "missing", providers: [] } }),
    );
    expect(store.list().map((root) => root.id)).toEqual(["first"]);

    store.save({
      id: "second",
      path: secondPath,
      scope: "workspace",
      enabled: true,
      priority: 2,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    });
    expect(store.list().map((root) => root.id)).toEqual(["second", "first"]);
    expect(validateConfig(JSON.parse(fs.readFileSync(configFile, "utf8")))).toEqual([]);
    expect(fs.readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

});
