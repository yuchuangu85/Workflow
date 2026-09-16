import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSourceIndexHandlers,
  registerSourceIndexIpcHandlers,
  type SourceIndexManagerPort,
  type SourceIndexServicePort,
} from "../src/source-index-handlers";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-ipc-"));
  roots.push(root);
  const configFile = path.join(root, "config.json");
  const remoteUrl = "https://user:secret@example.test/repo.git?token=private";
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      version: 1,
      repositories: [
        { id: "local", name: "Local", kind: "local", path: path.join(root, "local") },
        { id: "remote", name: "Remote", kind: "remote", url: remoteUrl, clone: "none" },
        { id: "disabled", kind: "local", path: path.join(root, "disabled"), enabled: false },
      ],
    }),
  );
  const manager: SourceIndexManagerPort = {
    sync: vi.fn(),
    status: vi.fn((id: string) => ({
      id,
      kind: id === "remote" ? "remote" : "local",
      mode: id === "remote" ? "cache" : "local",
      path: path.join(root, id),
      branch: "develop",
      head: id === "remote" ? "abc123" : "def456",
      lastFetchAt: id === "remote" ? "2026-09-11T01:00:00.000Z" : null,
      lastSuccessAt: id === "remote" ? "2026-09-11T01:00:00.000Z" : null,
      lastSuccessHead: id === "remote" ? "abc123" : null,
      stale: id === "remote",
      staleReason: id === "remote" ? `fetch ${remoteUrl} failed` : null,
      staleSince: id === "remote" ? "2026-09-11T02:00:00.000Z" : null,
      sourceIdentity: `source:${id}`,
      lag: null,
      enabled: true,
    })),
    syncOne: vi.fn(async (id: string) => manager.status(id)),
  };
  const service: SourceIndexServicePort = {
    reconcile: vi.fn(),
    build: vi.fn(async () => ({ symbols: 12, vectors: 8 })),
    clear: vi.fn(async (repoId: string) => ({ repoId, cleared: true, symbols: 12, vectors: 8, files: 3 })),
    status: vi.fn((id: string) =>
      id === "local"
        ? {
            head: "def456",
            builtAt: "2026-09-11T03:00:00.000Z",
            symbols: 12,
            vectors: 8,
            warnings: [],
          }
        : null,
    ),
  };
  return {
    root,
    configFile,
    manager,
    service,
    handlers: createSourceIndexHandlers({
      configFile,
      reposRoot: path.join(root, "repos"),
      indexRoot: path.join(root, "index"),
      manager,
      service,
    }),
  };
}

describe("source index production IPC", () => {
  it("enriches enabled repositories and redacts credentials from UI status", () => {
    const f = fixture();
    expect(f.handlers.list()).toEqual([
      expect.objectContaining({
        id: "local",
        kind: "local",
        status: expect.objectContaining({ head: "def456" }),
        index: expect.objectContaining({ symbols: 12 }),
      }),
      expect.objectContaining({
        id: "remote",
        kind: "remote",
        url: "https://example.test/repo.git",
        status: expect.objectContaining({
          stale: true,
          staleReason: "fetch https://example.test/repo.git failed",
        }),
        index: null,
      }),
    ]);
    expect(JSON.stringify(f.handlers.list())).not.toContain("secret");
    expect(JSON.stringify(f.handlers.list())).not.toContain("private");
    expect(f.manager.sync).toHaveBeenCalledWith([
      expect.objectContaining({ id: "local" }),
      expect.objectContaining({ id: "remote" }),
    ]);
  });

  it("syncs manager configuration before each service reconciliation", () => {
    const f = fixture();
    expect(f.manager.sync).toHaveBeenCalledTimes(1);
    const calls: string[] = [];
    vi.mocked(f.manager.sync).mockImplementation(() => { calls.push("sync"); });
    vi.mocked(f.service.reconcile).mockImplementation(() => { calls.push("reconcile"); });
    f.handlers.list();
    expect(calls).toEqual(["sync", "reconcile"]);
  });

  it("uses the real workspace source-index service for a local repository", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-real-"));
    roots.push(root);
    const source = path.join(root, "source");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "Main.ts"), "export function Main() { return 'body'; }\n");
    execFileSync("git", ["init"], { cwd: source, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: source, stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "-m",
        "initial",
      ],
      { cwd: source, stdio: "ignore" },
    );
    const configFile = path.join(root, "config.json");
    fs.writeFileSync(
      configFile,
      JSON.stringify({ repositories: [{ id: "real", kind: "local", path: source }] }),
    );
    const handlers = createSourceIndexHandlers({
      configFile,
      reposRoot: path.join(root, "repos"),
      indexRoot: path.join(root, "index"),
    });

    await expect(handlers.build({ repoId: "real" })).resolves.toMatchObject({
      repoId: "real",
      symbols: 1,
      status: { repoId: "real", symbols: 1 },
    });
    expect(handlers.list()).toEqual([
      expect.objectContaining({ id: "real", index: expect.objectContaining({ symbols: 1 }) }),
    ]);
    expect(fs.existsSync(path.join(root, "index", "index.json"))).toBe(true);
  });

  it("prunes removed repositories before restart and same-id re-add", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-reconcile-"));
    roots.push(root);
    const source = path.join(root, "source");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "Old.ts"), "export function Old() {}\n");
    const options = {
      configFile: path.join(root, "config.json"),
      reposRoot: path.join(root, "repos"),
      indexRoot: path.join(root, "index"),
    };
    const repository = { id: "same", kind: "local", path: source };
    const configure = (repositories: unknown[]) =>
      fs.writeFileSync(options.configFile, JSON.stringify({ repositories }));
    configure([repository]);
    const handlers = createSourceIndexHandlers(options);
    await handlers.build({ repoId: "same" });

    // Configured identities must be loaded before constructor restore/reconciliation.
    expect(createSourceIndexHandlers(options).status({ repoId: "same" })).toMatchObject({
      same: { symbols: 1 },
    });
    configure([]);
    expect(handlers.list()).toEqual([]);
    const persisted = JSON.parse(fs.readFileSync(path.join(options.indexRoot, "index.json"), "utf8"));
    expect(persisted.repos).toEqual([]);
    expect(persisted.symbols).toEqual([]);

    const restarted = createSourceIndexHandlers(options);
    fs.unlinkSync(path.join(source, "Old.ts"));
    fs.writeFileSync(path.join(source, "New.ts"), "export function New() {}\n");
    configure([repository]);
    expect(restarted.status({ repoId: "same" })).toEqual({ same: null });
    expect(createSourceIndexHandlers(options).status({ repoId: "same" })).toEqual({ same: null });
    await restarted.build({ repoId: "same" });
    const rebuilt = JSON.parse(fs.readFileSync(path.join(options.indexRoot, "index.json"), "utf8"));
    expect(rebuilt.symbols.map((entry: { symbol: string }) => entry.symbol)).toEqual(["New"]);
  });

  it("validates payloads and the repository config shape", async () => {
    const f = fixture();
    await expect(f.handlers.sync({ id: "../remote" })).rejects.toThrow("id 不合法");
    await expect(f.handlers.sync({ id: "disabled" })).rejects.toThrow("仓库未启用或未配置");
    await expect(f.handlers.build({ repoId: "missing" })).rejects.toThrow(
      "仓库未启用或未配置",
    );
    await expect(f.handlers.clear({ repoId: "disabled" })).rejects.toThrow(
      "仓库未启用或未配置",
    );
    await expect(f.handlers.clear({ repoId: "../local" })).rejects.toThrow("repoId 不合法");
    await expect(f.handlers.clear({ repoId: "local", indexRoot: "/tmp/other" })).rejects.toThrow(
      "清理索引只接受 repoId",
    );
    await expect(
      f.handlers.build({ repoId: "local", allowLargeVectors: "yes" }),
    ).rejects.toThrow("allowLargeVectors 必须是布尔值");
    expect(() => f.handlers.status("local")).toThrow("请求载荷必须是对象");

    const lastGoodIds = f.handlers.list().map((repository) => repository.id);
    for (const invalid of [
      { id: "bad-enabled", kind: "local", path: "/tmp/source", enabled: "yes" },
      { id: "bad-branch", kind: "local", path: "/tmp/source", branch: 7 },
      { id: "bad-clone", kind: "remote", url: "https://example.test/repo.git", clone: "deep" },
    ]) {
      fs.writeFileSync(f.configFile, JSON.stringify({ version: 1, repositories: [invalid] }));
      expect(f.handlers.list().map((repository) => repository.id)).toEqual(lastGoodIds);
    }
  });

  it("syncs, builds, reports status, and registers the production channels", async () => {
    const f = fixture();
    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    registerSourceIndexIpcHandlers(
      { handle: (channel, listener) => registered.set(channel, listener) },
      f.handlers,
    );
    expect([...registered.keys()]).toEqual(["repo.sync", "index.build", "index.clear", "index.status"]);

    await registered.get("repo.sync")?.({}, { id: "remote" });
    expect(f.manager.syncOne).toHaveBeenCalledWith("remote");
    await expect(
      registered.get("index.build")?.({}, { repoId: "local", allowLargeVectors: true }),
    ).resolves.toMatchObject({
      repoId: "local",
      symbols: 12,
      vectors: 8,
      status: { symbols: 12 },
    });
    expect(f.service.build).toHaveBeenCalledWith("local", { allowLargeVectors: true });
    await expect(registered.get("index.clear")?.({}, { repoId: "local" })).resolves.toEqual({
      repoId: "local", cleared: true, symbols: 12, vectors: 8, files: 3,
    });
    expect(f.service.clear).toHaveBeenCalledWith("local");
    expect(registered.get("index.status")?.({}, {})).toEqual({
      local: expect.objectContaining({ symbols: 12 }),
      remote: null,
    });
  });
});

describe("source index Scheduler ports", () => {
  it("only runs repositories explicitly configured for schedule without IPC re-entry", async () => {
    const f = fixture();
    fs.writeFileSync(
      f.configFile,
      JSON.stringify({
        repositories: [
          { id: "local", kind: "local", path: path.join(f.root, "local"), sync: "schedule" },
          { id: "remote", kind: "remote", url: "https://example.test/repo.git", sync: "schedule" },
        ],
      }),
    );

    await expect(f.handlers.scheduledSync()).resolves.toEqual({ performed: true, repositoryIds: ["remote"] });
    await expect(f.handlers.scheduledIndex()).resolves.toEqual({ performed: true, repositoryIds: ["local", "remote"] });
    expect(f.manager.syncOne).toHaveBeenCalledWith("remote");
    expect(f.service.build).toHaveBeenCalledWith("local");
    expect(f.service.build).toHaveBeenCalledWith("remote");
  });
});
