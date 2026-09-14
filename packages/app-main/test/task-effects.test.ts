import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openDatabase, TaskDao } from "@jira/core-storage";
import { TaskEffects } from "../src/task-effects";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-effects-")); roots.push(root);
  const file = path.join(root, "db.sqlite"); const db = openDatabase(file);
  db.prepare("INSERT INTO ticket (key, title, updated_at) VALUES (?, ?, ?)").run("T-1", "test", "now");
  const tasks = new TaskDao(db);
  tasks.upsert({ id: "task-1", ticket_key: "T-1", phase: "COMMITTED", queue_state: "RUNNING", workspace: null, source_repos: "[]", branch: null, created_at: "now", updated_at: "now" });
  return { file, db, tasks, effects: new TaskEffects(tasks, "task-1") };
}
const input = { kind: "commit", request: { patch: "abc" }, checkpoint: { phase: "COMMITTED", nodeIndex: 10 } };
describe("durable task effects", () => {
  it("claims atomically across runner instances and does not resend pending work", async () => {
    const f = fixture(); let finish!: (value: string) => void;
    const execute = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const first = f.effects.run({ ...input, execute });
    await expect(new TaskEffects(f.tasks, "task-1").run({ ...input, execute })).rejects.toThrow(/结果未知/);
    expect(execute).toHaveBeenCalledTimes(1); finish("sha"); await expect(first).resolves.toBe("sha");
    await expect(f.effects.run({ ...input, execute })).resolves.toBe("sha"); expect(execute).toHaveBeenCalledTimes(1); f.db.close();
  });
  it("remote success with lost response survives process/database reopen; readback recovers without replay", async () => {
    const f = fixture(); const execute = vi.fn(async () => { throw new Error("response lost"); });
    await expect(f.effects.run({ ...input, execute })).rejects.toThrow("response lost"); f.db.close();
    const db = openDatabase(f.file); const effects = new TaskEffects(new TaskDao(db), "task-1");
    const reconcile = vi.fn(async () => "remote-sha");
    await expect(effects.run({ ...input, execute, reconcile })).resolves.toBe("remote-sha");
    expect(execute).toHaveBeenCalledTimes(1); expect(reconcile).toHaveBeenCalledTimes(1); db.close();
  });
  it("unknown readback stays blocked and payload changes cannot create another effect", async () => {
    const f = fixture(); const execute = vi.fn(async () => { throw new Error("timeout"); });
    await expect(f.effects.run({ ...input, execute })).rejects.toThrow("timeout");
    await expect(f.effects.run({ ...input, execute, reconcile: async () => null })).rejects.toThrow(/结果未知/);
    await expect(f.effects.run({ ...input, request: { patch: "changed" }, execute })).rejects.toThrow(/参数/);
    expect(execute).toHaveBeenCalledTimes(1); f.db.close();
  });
  it.each(["repair-patch", "commit", "push", "jira-transition"])("%s: exited sender process leaves a durable claim and no second external write", async (kind) => {
    const f = fixture(); f.db.close();
    const receipt = path.join(path.dirname(f.file), "remote-receipt.txt");
    const modulePath = fileURLToPath(new URL("../src/task-effects.ts", import.meta.url));
    // Execute the current TypeScript source in an independent Node process, not stale dist.
    const script = String.raw`
      const fs = require('node:fs');
      const ts = require('typescript');
      const Module = require('node:module');
      const { openDatabase, TaskDao } = require('@jira/core-storage');
      const [modulePath, file, receipt, kind] = process.argv.slice(1);
      const loaded = new Module(modulePath, module);
      loaded.paths = Module._nodeModulePaths(require('node:path').dirname(modulePath));
      loaded._compile(ts.transpileModule(fs.readFileSync(modulePath, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, modulePath);
      const db = openDatabase(file);
      new loaded.exports.TaskEffects(new TaskDao(db), 'task-1').run({
        kind, request: { patch: 'abc' }, checkpoint: { phase: 'COMMITTED', nodeIndex: 10 },
        execute: async key => { fs.appendFileSync(receipt, key + '\n'); process.exit(91); }
      }).catch(error => { console.error(error); process.exit(92); });
    `;
    const child = spawnSync(process.execPath, ["-e", script, modulePath, f.file, receipt, kind], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 10000 });
    expect(child.stderr).not.toMatch(/Error:/); expect(child.status).toBe(91);
    const db = openDatabase(f.file); const tasks = new TaskDao(db); const execute = vi.fn(async () => "duplicate");
    const effects = new TaskEffects(tasks, "task-1");
    await expect(effects.run({ ...input, kind, execute })).rejects.toThrow(/结果未知/);
    await expect(effects.run({ ...input, kind, execute, reconcile: async key => fs.readFileSync(receipt, "utf8").trim() === key ? "receipt" : null })).resolves.toBe("receipt");
    expect(execute).not.toHaveBeenCalled(); expect(fs.readFileSync(receipt, "utf8").trim().split("\n")).toHaveLength(1);
    expect(tasks.effect("task-1", kind)?.status).toBe("completed"); db.close();
  });

});
