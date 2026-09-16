import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRepoHandlers, registerIpcHandlers } from "../src/handlers";
import { createSourceIndexHandlers } from "../src/source-index-handlers";
import type { IpcMainHandlePort } from "../src/ipc-security";

const originalHome = process.env.MX_AGENT_HOME;
const roots: string[] = [];

afterEach(() => {
  if (originalHome === undefined) delete process.env.MX_AGENT_HOME;
  else process.env.MX_AGENT_HOME = originalHome;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("production source index IPC registration", () => {
  it("reconciles persisted add/remove config before reporting success", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-repo-write-reconcile-"));
    roots.push(root);
    const configFile = path.join(root, "config.json");
    let calls = 0;
    const repo = createRepoHandlers({
      configFile,
      sourceIndex: { list() {
        calls++;
        const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
        expect(config.repositories).toHaveLength(calls === 1 ? 1 : 0);
        if (calls === 2) throw new Error("reconciliation failed");
        return [];
      } },
    });
    const added = repo.add({ path: root });
    expect(calls).toBe(1);
    expect(() => repo.remove({ id: added.id })).toThrow("reconciliation failed");
    expect(calls).toBe(2);
  });

  it("serves local sync, persisted build totals, and status through registerIpcHandlers", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-registration-"));
    roots.push(root);
    const home = path.join(root, "home");
    const source = path.join(root, "source");
    fs.mkdirSync(home);
    fs.mkdirSync(source);
    process.env.MX_AGENT_HOME = home;

    fs.writeFileSync(path.join(source, "Main.ts"), "export function Main() {}\n");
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
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ version: 1, repositories: [{ id: "local", kind: "local", path: source }] }),
    );

    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcMain: IpcMainHandlePort = {
      handle(channel, listener) {
        registered.set(channel, listener);
      },
    };
    registerIpcHandlers(ipcMain, () => undefined);

    const sync = await registered.get("repo.sync")?.({}, { id: "local" });
    expect(sync).toMatchObject({ id: "local", kind: "local", sourceIdentity: expect.any(String) });

    const build = await registered.get("index.build")?.({}, { repoId: "local" });
    expect(build).toMatchObject({
      repoId: "local",
      symbols: 1,
      vectors: expect.any(Number),
      files: 1,
      status: { repoId: "local", symbols: 1, files: 1 },
    });
    expect(fs.existsSync(path.join(home, "index", "index.json"))).toBe(true);

    const status = await registered.get("index.status")?.({}, { repoId: "local" });
    expect(status).toEqual({
      local: expect.objectContaining({
        repoId: "local",
        symbols: 1,
        vectors: expect.any(Number),
        files: 1,
        builtAt: expect.any(String),
      }),
    });

    const cleared = await registered.get("index.clear")?.({}, { repoId: "local" });
    expect(cleared).toMatchObject({ repoId: "local", cleared: true, symbols: 1, files: 1 });
    expect(fs.existsSync(path.join(source, "Main.ts"))).toBe(true);
    expect(await registered.get("index.status")?.({}, { repoId: "local" })).toEqual({ local: null });
    const afterClear = JSON.parse(fs.readFileSync(path.join(home, "index", "index.json"), "utf8"));
    expect(afterClear.repos).toEqual([]);
    expect(afterClear.symbols).toEqual([]);

    // Removal must persist the pruning before returning, without a follow-up list/status call.
    expect(await registered.get("repo.remove")?.({}, { id: "local" })).toEqual({ ok: true });
    const snapshot = JSON.parse(fs.readFileSync(path.join(home, "index", "index.json"), "utf8"));
    expect(snapshot.repos).toEqual([]);
    expect(snapshot.symbols).toEqual([]);
    fs.writeFileSync(path.join(source, "Main.ts"), "export function Changed() {}\n");
    const configFile = path.join(home, "config.json");
    const restarted = createSourceIndexHandlers({
      configFile, reposRoot: path.join(home, "repos"), indexRoot: path.join(home, "index"),
    });
    fs.writeFileSync(configFile, JSON.stringify({
      version: 1,
      repositories: [{ id: "local", kind: "local", path: source }],
    }));
    expect(restarted.status({ repoId: "local" })).toEqual({ local: null });
  });
});
