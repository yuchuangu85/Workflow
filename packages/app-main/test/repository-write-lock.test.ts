import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryWriteLocks } from "../src/repository-write-lock";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const children = new Set<ChildProcess>();
const roots: string[] = [];

// Every child loads the actual source and node:sqlite. IPC barriers start contenders together.
const childSource = String.raw`
const fs = require("node:fs");
const { RepositoryWriteLocks } = require(process.env.LOCK_MODULE);
const locks = new RepositoryWriteLocks(process.env.LOCK_ROOT);
if (process.env.PAUSE_FILE) {
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    try { return kill(pid, signal); }
    catch (error) {
      if (error.code === "ESRCH") {
        process.send({ type: "checked-dead" });
        const deadline = Date.now() + 10000;
        while (!fs.existsSync(process.env.PAUSE_FILE)) {
          if (Date.now() > deadline) throw new Error("pause barrier timed out");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
      }
      throw error;
    }
  };
}
let lock;
process.on("message", message => {
  if (message === "acquire") {
    lock = locks.tryAcquire(process.env.REPOSITORY, process.env.TASK_ID);
    process.send({ type: "result", acquired: Boolean(lock), key: lock?.key });
  } else if (message === "release") {
    process.send({ type: "released", released: lock?.release() });
  }
});
process.send({ type: "ready" });
`;

interface Message { type: string; acquired?: boolean; released?: boolean; key?: string }

function message(child: ChildProcess, type: string): Promise<Message> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onMessage = (value: Message) => {
      if (value.type !== type) return;
      cleanup();
      resolve(value);
    };
    const onExit = () => { cleanup(); reject(new Error(`child exited before ${type}`)); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const timeout = setTimeout(() => { cleanup(); reject(new Error(`timeout awaiting ${type}`)); }, 10000);
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "repository-write-lock-"));
  roots.push(root);
  const repository = path.join(root, "repository");
  fs.mkdirSync(repository);
  const lockRoot = path.join(root, "locks");
  const locks = new RepositoryWriteLocks(lockRoot);
  return { root, repository, lockRoot, locks, file: path.join(lockRoot, "repository-locks.sqlite") };
}

async function startChild(lockRoot: string, repository: string, taskId: string, pauseFile = "") {
  const child = spawn(process.execPath, ["--import", "tsx", "-e", childSource], {
    cwd: packageRoot,
    env: {
      ...process.env,
      LOCK_MODULE: path.join(packageRoot, "src", "repository-write-lock.ts"),
      LOCK_ROOT: lockRoot, REPOSITORY: repository, TASK_ID: taskId, PAUSE_FILE: pauseFile,
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  children.add(child);
  child.stderr?.resume();
  child.once("exit", () => children.delete(child));
  await message(child, "ready");
  return child;
}

function acquire(child: ChildProcess) {
  const result = message(child, "result");
  child.send("acquire");
  return result;
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function killChild(child: ChildProcess) {
  child.kill("SIGKILL");
  await exited(child);
}

function withDb<T>(file: string, operation: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try { return operation(db); } finally { db.close(); }
}

function ownerJson(file: string, key: string): string {
  return withDb(file, (db) => String(db.prepare("SELECT owner FROM repository_locks WHERE key = ?").get(key)?.owner));
}

function setOwner(file: string, key: string, owner: string) {
  withDb(file, (db) => db.prepare("UPDATE repository_locks SET owner = ? WHERE key = ?").run(owner, key));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...children].map(killChild));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("RepositoryWriteLocks (built-in node:sqlite)", () => {
  it("has read-only canonical keys, aliases share locks, and different source roots are independent", () => {
    const f = fixture();
    const alias = path.join(f.root, "alias");
    const other = path.join(f.root, "worktree");
    fs.symlinkSync(f.repository, alias, "dir");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, ".git"), `gitdir: ${f.repository}/.git/worktrees/other\n`);
    expect(f.locks.keyFor(alias)).toBe(f.locks.keyFor(f.repository));
    expect(f.locks.keyFor(other)).not.toBe(f.locks.keyFor(f.repository));
    expect(fs.existsSync(f.lockRoot)).toBe(false);
    const held = f.locks.tryAcquire(f.repository, "first")!;
    expect(held).not.toBeNull();
    expect(new RepositoryWriteLocks(f.lockRoot).tryAcquire(alias, "alias")).toBeNull();
    const independent = f.locks.tryAcquire(other, "other")!;
    expect(independent).not.toBeNull();
    expect(independent.release()).toBe(true);
    expect(held.release()).toBe(true);
  });

  it("persists identity in a real SQLite database and an uncached obsolete release preserves its successor", () => {
    const f = fixture();
    const first = f.locks.tryAcquire(f.repository, "first")!;
    const original = JSON.parse(ownerJson(f.file, first.key));
    expect(fs.readFileSync(f.file).subarray(0, 16).toString()).toBe("SQLite format 3\u0000");
    expect(original).toMatchObject({ host: os.hostname(), pid: process.pid, taskId: "first" });
    // Simulate ownership replacement before first.release() was ever called: not just its cached path.
    withDb(f.file, (db) => db.prepare("DELETE FROM repository_locks WHERE key = ?").run(first.key));
    const second = f.locks.tryAcquire(f.repository, "second")!;
    expect(first.release()).toBe(true);
    expect(first.release()).toBe(true);
    expect(JSON.parse(ownerJson(f.file, second.key)).taskId).toBe("second");
    expect(f.locks.tryAcquire(f.repository, "third")).toBeNull();
    expect(second.release()).toBe(true);
    expect(second.release()).toBe(true);
  });

  it("never reclaims alive, foreign, malformed, EPERM or unknown-error owners", () => {
    const f = fixture();
    const held = f.locks.tryAcquire(f.repository, "first")!;
    const original = ownerJson(f.file, held.key);
    const owner = JSON.parse(original);
    expect(f.locks.tryAcquire(f.repository, "alive")).toBeNull();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("dead"), { code: "ESRCH" });
    });
    const invalid = ["not-json", "null", "{}", ...[
      { host: `${os.hostname()}-foreign` }, { version: 2 }, { pid: -1 }, { pid: 1.5 },
      { pid: "123" }, { pid: 2_147_483_648 }, { token: "" }, { token: "not-a-token" },
      { taskId: "" }, { repositoryPath: "/other" }, { createdAt: "invalid" },
    ].map((change) => JSON.stringify({ ...owner, ...change }))];
    for (const value of invalid) {
      setOwner(f.file, held.key, value);
      expect(f.locks.tryAcquire(f.repository, "blocked")).toBeNull();
      expect(ownerJson(f.file, held.key)).toBe(value);
    }
    expect(kill).not.toHaveBeenCalled();
    setOwner(f.file, held.key, original);
    for (const code of ["EPERM", "EACCES", "UNKNOWN"]) {
      kill.mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
      expect(f.locks.tryAcquire(f.repository, "blocked")).toBeNull();
      expect(ownerJson(f.file, held.key)).toBe(original);
    }
  });

  it("returns null/false on busy acquire/release and retries release without losing ownership", () => {
    const f = fixture();
    const held = f.locks.tryAcquire(f.repository, "first")!;
    withDb(f.file, (db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const start = Date.now();
        expect(f.locks.tryAcquire(f.repository, "blocked")).toBeNull();
        expect(held.release()).toBe(false);
        expect(Date.now() - start).toBeLessThan(2000);
      } finally { db.exec("ROLLBACK"); }
    });
    expect(f.locks.tryAcquire(f.repository, "still-owned")).toBeNull();
    expect(held.release()).toBe(true);
    expect(f.locks.tryAcquire(f.repository, "successor")?.release()).toBe(true);
  });

  it("rolls back if COMMIT is busy and does not return an uncommitted handle", () => {
    const f = fixture();
    expect(f.locks.tryAcquire(f.repository, "initialize")?.release()).toBe(true);
    withDb(f.file, (reader) => {
      reader.exec("BEGIN; SELECT * FROM repository_locks");
      try { expect(f.locks.tryAcquire(f.repository, "cannot-commit")).toBeNull(); }
      finally { reader.exec("ROLLBACK"); }
    });
    expect(withDb(f.file, (db) => db.prepare("SELECT * FROM repository_locks").all())).toEqual([]);
    expect(f.locks.tryAcquire(f.repository, "after-rollback")?.release()).toBe(true);
  });

  it("does not confirm or cache release when its DELETE cannot commit", () => {
    const f = fixture();
    const held = f.locks.tryAcquire(f.repository, "owner")!;
    withDb(f.file, (reader) => {
      reader.exec("BEGIN; SELECT * FROM repository_locks");
      try { expect(held.release()).toBe(false); }
      finally { reader.exec("ROLLBACK"); }
    });
    expect(f.locks.tryAcquire(f.repository, "still-owned")).toBeNull();
    expect(held.release()).toBe(true);
    expect(f.locks.tryAcquire(f.repository, "successor")?.release()).toBe(true);
  });

  it("does not swallow non-busy database errors", () => {
    const f = fixture();
    fs.mkdirSync(f.lockRoot);
    fs.writeFileSync(f.file, "not a sqlite database");
    expect(() => f.locks.tryAcquire(f.repository, "broken")).toThrow();
  });

  it("excludes simultaneous child contenders even on first database creation", async () => {
    const f = fixture();
    const contenders = await Promise.all(Array.from({ length: 8 }, (_, i) => startChild(f.lockRoot, f.repository, `task-${i}`)));
    const results = await Promise.all(contenders.map(acquire));
    expect(results.filter((result) => result.acquired)).toHaveLength(1);
  });

  it("excludes cross-process aliases but permits a different repository", async () => {
    const f = fixture();
    const alias = path.join(f.root, "alias");
    const other = path.join(f.root, "other");
    fs.symlinkSync(f.repository, alias, "dir");
    fs.mkdirSync(other);
    const owner = await startChild(f.lockRoot, f.repository, "owner");
    expect((await acquire(owner)).acquired).toBe(true);
    const aliasChild = await startChild(f.lockRoot, alias, "alias");
    const otherChild = await startChild(f.lockRoot, other, "other");
    expect((await acquire(aliasChild)).acquired).toBe(false);
    expect((await acquire(otherChild)).acquired).toBe(true);
    const released = message(owner, "released");
    owner.send("release");
    expect((await released).released).toBe(true);
    expect((await acquire(aliasChild)).acquired).toBe(true);
  });

  it("has exactly one winner under repeated simultaneous stale takeovers after SIGKILL", async () => {
    const f = fixture();
    let owner = await startChild(f.lockRoot, f.repository, "original");
    expect((await acquire(owner)).acquired).toBe(true);
    const contenders = await Promise.all(Array.from({ length: 8 }, (_, i) => startChild(f.lockRoot, f.repository, `reclaimer-${i}`)));
    for (let round = 0; round < 4; round += 1) {
      await killChild(owner);
      const results = await Promise.all(contenders.map(acquire));
      expect(results.filter((result) => result.acquired)).toHaveLength(1);
      const winner = results.findIndex((result) => result.acquired);
      owner = contenders.splice(winner, 1)[0]!;
      expect(f.locks.tryAcquire(f.repository, "parent-contender")).toBeNull();
    }
  });

  it.each(["resume", "die"])("serializes a paused ESRCH decision when the reclaimer will %s", async (outcome) => {
    const f = fixture();
    const original = await startChild(f.lockRoot, f.repository, "original");
    expect((await acquire(original)).acquired).toBe(true);
    await killChild(original);
    const before = ownerJson(f.file, f.locks.keyFor(f.repository));
    const paused = await startChild(f.lockRoot, f.repository, "paused", path.join(f.root, "resume"));
    const checked = message(paused, "checked-dead");
    paused.send("acquire");
    await checked;
    const competitor = await startChild(f.lockRoot, f.repository, "competitor");
    expect((await acquire(competitor)).acquired).toBe(false);
    expect(ownerJson(f.file, f.locks.keyFor(f.repository))).toBe(before);
    if (outcome === "die") {
      await killChild(paused);
      expect((await acquire(competitor)).acquired).toBe(true);
    } else {
      const resumed = message(paused, "result");
      fs.writeFileSync(path.join(f.root, "resume"), "go");
      expect((await resumed).acquired).toBe(true);
      expect((await acquire(competitor)).acquired).toBe(false);
    }
    expect(f.locks.tryAcquire(f.repository, "parent")).toBeNull();
  });
});
