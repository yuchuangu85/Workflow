import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RepoManager } from "../src/manager";
import { SourceIndexService } from "../src/service";
import { HashEmbeddingProvider } from "../src/embedding";
import { execGit } from "../src/git";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(embedding = new HashEmbeddingProvider(), budgets = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-generation-")); roots.push(root);
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
  manager.sync([{ id: "a", kind: "local", path: repo }]);
  const options = { manager, embedding, indexRoot: path.join(root, "index"), budgets };
  return { root, repo, manager, options, service: new SourceIndexService(options) };
}
class RecordingEmbedding extends HashEmbeddingProvider {
  calls: string[][] = [];
  fail = false;
  gate?: Promise<void>;
  override async embed(texts: string[]): Promise<number[][]> {
    this.calls.push(texts);
    await this.gate;
    if (this.fail) throw new Error("embedding unavailable");
    return super.embed(texts);
  }
}
const locate = (service: SourceIndexService, query: string) => service.locate({ kind: "symbol", query });

describe("atomic index generations", () => {
  it("replaces deleted/renamed files, notices dirty worktree with identical HEAD, reuses unchanged embeddings", async () => {
    const embedding = new RecordingEmbedding(); const f = fixture(embedding);
    fs.writeFileSync(path.join(f.repo, "old.ts"), "export function Old() {\n return 'body secret needle';\n}\n");
    fs.writeFileSync(path.join(f.repo, "keep.ts"), "export class Keep {}\n");
    await execGit(f.repo, ["init"]); await execGit(f.repo, ["add", "."]);
    await execGit(f.repo, ["-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-m", "MX-42 initial"]);
    await f.service.build("a"); const head = f.manager.status("a").head;
    expect(embedding.calls.flat().some((text) => text.includes("body secret needle"))).toBe(true);
    embedding.calls = []; await f.service.build("a"); expect(embedding.calls).toHaveLength(0);
    fs.renameSync(path.join(f.repo, "old.ts"), path.join(f.repo, "new.ts"));
    fs.writeFileSync(path.join(f.repo, "new.ts"), "export function New() {}\n");
    await f.service.build("a");
    expect(f.manager.status("a").head).toBe(head);
    expect(await locate(f.service, "Old")).toEqual([]);
    expect(await locate(f.service, "New")).toMatchObject([{ file: "new.ts", repoId: "a" }]);
    expect(embedding.calls.flat().some((text) => text.includes("Keep"))).toBe(false);
    const restored = new SourceIndexService(f.options);
    expect(await locate(restored, "Old")).toEqual([]);
    expect(await locate(restored, "New")).toHaveLength(1);
    expect((await restored.locate({ kind: "semantic", query: "Old" })).every((hit) => hit.file !== "old.ts")).toBe(true);
  });

  it("keeps symbols and vectors from one generation while embedding fails or is in flight", async () => {
    const embedding = new RecordingEmbedding(); const f = fixture(embedding);
    fs.writeFileSync(path.join(f.repo, "a.kt"), "class Old {}\n"); await f.service.build("a");
    fs.writeFileSync(path.join(f.repo, "a.kt"), "class New {}\n");
    let release!: () => void; embedding.gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = f.service.build("a"); const same = f.service.build("a");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await locate(f.service, "Old")).toHaveLength(1);
    expect(await locate(f.service, "New")).toHaveLength(0);
    release(); await Promise.all([pending, same]);
    expect(await locate(f.service, "New")).toHaveLength(1);
    fs.writeFileSync(path.join(f.repo, "a.kt"), "class Failed {}\n"); embedding.fail = true;
    await expect(f.service.build("a")).rejects.toThrow("embedding unavailable");
    expect(await locate(f.service, "Failed")).toEqual([]);
    expect(await locate(new SourceIndexService(f.options), "New")).toHaveLength(1);
  });

  it("bounds memory/input and degrades large repositories to symbol-only without deleting old state on failure", async () => {
    const embedding = new RecordingEmbedding(); const f = fixture(embedding, { vectorFileThreshold: 1, maxSourceBytes: 120 });
    fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n");
    fs.writeFileSync(path.join(f.repo, "b.kt"), "class B {}\n");
    const result = await f.service.build("a"); expect(result.vectors).toBe(0);
    expect(f.service.status("a")?.warnings.join(" ")).toContain("符号"); expect(embedding.calls).toEqual([]);
    fs.writeFileSync(path.join(f.repo, "c.kt"), "class C {}\n" + "x".repeat(200));
    await expect(f.service.build("a")).rejects.toThrow(/预算/);
    expect(await locate(f.service, "A")).toHaveLength(1);
    expect(await locate(f.service, "C")).toHaveLength(0);
  });

  it("isolates repositories, serializes simultaneous publications and rejects stale config identities", async () => {
    const f = fixture(); const second = path.join(f.root, "second"); fs.mkdirSync(second);
    fs.writeFileSync(path.join(f.repo, "a.kt"), "class Shared {}\n");
    fs.writeFileSync(path.join(second, "b.kt"), "class Shared {}\n");
    f.manager.sync([{ id: "a", kind: "local", path: f.repo }, { id: "b", kind: "local", path: second }]);
    await Promise.all([f.service.build("a"), f.service.build("b")]);
    expect(await locate(f.service, "Shared")).toHaveLength(2);
    expect(await f.service.locate({ query: "Shared", kind: "symbol", repos: ["b"] })).toMatchObject([{ repoId: "b", file: "b.kt" }]);
    expect(await locate(new SourceIndexService(f.options), "Shared")).toHaveLength(2);
    f.manager.sync([{ id: "a", kind: "local", path: second }]);
    expect(await locate(f.service, "Shared")).toEqual([]);
    await f.service.build("a"); expect(await locate(f.service, "Shared")).toMatchObject([{ repoId: "a", file: "b.kt" }]);
  });

  it("recovers a corrupt or incompatible combined snapshot through rebuild", async () => {
    const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n"); await f.service.build("a");
    fs.writeFileSync(path.join(f.options.indexRoot, "index.json"), "{broken");
    const recovered = new SourceIndexService(f.options); expect(await locate(recovered, "A")).toHaveLength(1);
    await recovered.build("a"); expect(await locate(new SourceIndexService(f.options), "A")).toHaveLength(1);
  });
});

it("indexes cache and shallow snapshots with real bodies and pinned blame", async () => {
  const embedding = new RecordingEmbedding(); const f = fixture(embedding);
  fs.writeFileSync(path.join(f.repo, "source.kt"), "\nclass Remote {\n  fun run() { println(\"unique body evidence\") }\n}\n");
  await execGit(f.repo, ["init", "--initial-branch=main"]);
  await execGit(f.repo, ["add", "."]);
  await execGit(f.repo, ["-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-m", "MX-99 remote source"]);
  const head = await execGit(f.repo, ["rev-parse", "HEAD"]);
  f.manager.sync([
    { id: "cache", kind: "remote", url: f.repo, branch: "main", clone: "none" },
    { id: "shallow", kind: "remote", url: f.repo, branch: "main", clone: "shallow" },
  ]);
  for (const id of ["cache", "shallow"]) {
    await f.manager.syncOne(id); await f.service.build(id);
    expect(await f.service.locate({ kind: "symbol", query: "Remote", repos: [id] })).toMatchObject([{ file: "source.kt", line: 2, repoId: id }]);
    expect(await f.service.blame(id, "source.kt", 3)).toMatchObject({ hash: head, ticketRefs: ["MX-99"] });
  }
  expect(embedding.calls.flat().every((text) => text.includes("unique body evidence"))).toBe(true);
  fs.renameSync(path.join(f.repo, "source.kt"), path.join(f.repo, "renamed.kt"));
  fs.writeFileSync(path.join(f.repo, "renamed.kt"), "class Renamed {}\n");
  await execGit(f.repo, ["add", "-A"]);
  await execGit(f.repo, ["-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-m", "MX-100 rename"]);
  await f.manager.syncOne("cache");
  // A locate result from the previous index can still be blamed at its original snapshot.
  expect(await f.service.blame("cache", "source.kt", 3)).toMatchObject({ hash: head });
  await f.service.build("cache");
  expect(await f.service.locate({ kind: "symbol", query: "Remote", repos: ["cache"] })).toEqual([]);
  expect(await f.service.locate({ kind: "symbol", query: "Remote", repos: ["shallow"] })).toHaveLength(1);
});

it("uses hard memory and per-file bounds, allows explicit large-vector confirmation, and falls back on slow semantic queries", async () => {
  const embedding = new RecordingEmbedding(); const f = fixture(embedding, { vectorFileThreshold: 1, semanticLatencyMs: 10 });
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n"); fs.writeFileSync(path.join(f.repo, "b.kt"), "class B {}\n");
  await f.service.build("a"); expect(f.service.status("a")?.symbolOnly).toBe(true);
  await f.service.build("a", { allowLargeVectors: true }); expect(f.service.status("a")?.vectors).toBe(2);
  let release!: () => void; embedding.gate = new Promise<void>((resolve) => { release = resolve; });
  expect(await f.service.locate({ kind: "semantic", query: "A" })).toMatchObject([{ hitBy: "symbol", symbol: "A" }]); release();
  const memoryBounded = new SourceIndexService({ ...f.options, budgets: { maxMemoryBytes: 1 } });
  await expect(memoryBounded.build("a")).rejects.toThrow(/内存预算/);
  const fileBounded = new SourceIndexService({ ...f.options, budgets: { maxFileBytes: 1 } });
  await expect(fileBounded.build("a")).rejects.toThrow(/读取预算/);
  expect(await locate(fileBounded, "A")).toHaveLength(1);
});

it("rebuilds both sides on embedding metadata changes instead of serving mismatched vectors", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n"); await f.service.build("a");
  const embed = new RecordingEmbedding();
  const custom = { model: "new-model", version: "next", dimensions: embed.dimensions, embed: (texts: string[]) => embed.embed(texts) };
  const restored = new SourceIndexService({ ...f.options, embedding: custom });
  expect(await locate(restored, "A")).toHaveLength(1);
  expect(embed.calls.length).toBeGreaterThan(0);
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.options.indexRoot, "index.json"), "utf8"));
  expect(snapshot.vectors.embedding.model).toBe("new-model");
});

it("aborted builds leave the durable generation untouched", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n"); await f.service.build("a");
  const before = fs.readFileSync(path.join(f.options.indexRoot, "index.json"), "utf8");
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class B {}\n");
  const controller = new AbortController(); controller.abort();
  await expect(f.service.build("a", { signal: controller.signal })).rejects.toThrow(/取消/);
  expect(fs.readFileSync(path.join(f.options.indexRoot, "index.json"), "utf8")).toBe(before);
  expect(await locate(f.service, "A")).toHaveLength(1);
});


it("disk publication failure rolls back both indexes and leaves the previous restart snapshot", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n"); await f.service.build("a");
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class B {}\n");
  const store = path.join(f.options.indexRoot, "index.json");
  const backup = store + ".backup";
  fs.renameSync(store, backup); fs.mkdirSync(store);
  try { await expect(f.service.build("a")).rejects.toThrow(); }
  finally { fs.rmdirSync(store); fs.renameSync(backup, store); }
  expect(await locate(f.service, "A")).toHaveLength(1);
  expect(await locate(f.service, "B")).toEqual([]);
  expect(await locate(new SourceIndexService(f.options), "A")).toHaveLength(1);
  expect(fs.readdirSync(f.options.indexRoot)).toEqual(["index.json"]);
});

it("publishes model migration for all repositories once, never a partial successful prefix", async () => {
  const f = fixture(); const b = path.join(f.root, "b"); fs.mkdirSync(b);
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n"); fs.writeFileSync(path.join(b, "b.kt"), "class B {}\n");
  f.manager.sync([{ id: "a", kind: "local", path: f.repo }, { id: "b", kind: "local", path: b }]);
  await f.service.build("a"); await f.service.build("b");
  const file = path.join(f.options.indexRoot, "index.json"); const before = fs.readFileSync(file, "utf8");
  const old = new HashEmbeddingProvider();
  const next = new SourceIndexService({ ...f.options, embedding: {
    model: "new", version: "2", dimensions: old.dimensions,
    embed: async (texts) => { if (texts.some((text) => text.includes("class B"))) throw new Error("B migration failed"); return old.embed(texts); },
  } });
  await expect(next.locate({ kind: "symbol", query: "A" })).rejects.toThrow("B migration failed");
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect(next.status("a")).toBeNull(); expect(next.status("b")).toBeNull();
});

it("rejects dirty edits between reading and publication even when HEAD is unchanged", async () => {
  const embedding = new RecordingEmbedding(); const f = fixture(embedding);
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class Old {}\n"); await f.service.build("a");
  const file = path.join(f.options.indexRoot, "index.json"); const before = fs.readFileSync(file, "utf8");
  let release!: () => void; embedding.gate = new Promise<void>((resolve) => { release = resolve; });
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class Read {}\n");
  const build = f.service.build("a");
  while (!embedding.calls.flat().some((text) => text.includes("class Read"))) await new Promise((resolve) => setTimeout(resolve, 1));
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class Changed {}\n"); release();
  await expect(build).rejects.toThrow(/构建期间改变/);
  expect(fs.readFileSync(file, "utf8")).toBe(before); expect(await locate(f.service, "Old")).toHaveLength(1);
});

it("durably reconciles removal so restart and readding the same identity cannot resurrect old data", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.kt"), "class Old {}\n"); await f.service.build("a");
  f.manager.sync([]); f.service.reconcile();
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class New {}\n");
  const restored = new SourceIndexService(f.options);
  f.manager.sync([{ id: "a", kind: "local", path: f.repo }]); restored.reconcile();
  expect(restored.status("a")).toBeNull(); expect(await locate(restored, "Old")).toEqual([]);
  await restored.build("a"); expect(await locate(restored, "New")).toHaveLength(1);
});

it("semantic timeout cancels cooperative providers and bounds noncooperative ones", async () => {
  const f = fixture(undefined, { semanticLatencyMs: 10 });
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n");
  const hash = new HashEmbeddingProvider(); let active = 0; let queries = 0;
  const provider = { model: "cooperative", version: "1", dimensions: hash.dimensions,
    embed: (texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]> => {
      if (texts[0] !== "A") return hash.embed(texts);
      active++; queries++;
      return new Promise((_, reject) => options?.signal?.addEventListener("abort", () => { active--; reject(new Error("cancelled")); }, { once: true }));
    },
  };
  const cooperative = new SourceIndexService({ ...f.options, embedding: provider });
  await cooperative.build("a");
  expect(await cooperative.locate({ kind: "semantic", query: "A" })).toMatchObject([{ hitBy: "symbol" }]);
  expect(active).toBe(0); expect(queries).toBe(1);
  let release!: (value: number[][]) => void;
  const noncooperative = new SourceIndexService({ ...f.options, embedding: {
    model: "noncooperative", version: "1", dimensions: hash.dimensions,
    embed: (texts) => texts[0] === "A" ? new Promise((resolve) => { queries++; release = resolve; }) : hash.embed(texts),
  } });
  await noncooperative.build("a");
  expect(await noncooperative.locate({ kind: "semantic", query: "A" })).toMatchObject([{ hitBy: "symbol" }]);
  for (let i = 0; i < 5; i++) await expect(noncooperative.locate({ kind: "semantic", query: "A" })).rejects.toMatchObject({ code: "E_TASK_STATE" });
  expect(queries).toBe(2); release(await hash.embed(["A"]));
});

it("fails the whole migration for a configured remote lacking a pinned snapshot and never serves its cached index", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n");
  await execGit(f.repo, ["init", "--initial-branch=main"]); await execGit(f.repo, ["add", "."]);
  await execGit(f.repo, ["-c", "user.name=Test", "-c", "user.email=t@t", "commit", "-m", "seed"]);
  f.manager.sync([{ id: "a", kind: "local", path: f.repo }, { id: "remote", kind: "remote", url: f.repo, branch: "main", clone: "none" }]);
  await f.service.build("a"); await f.manager.syncOne("remote"); await f.service.build("remote");
  fs.unlinkSync(path.join(f.root, "repos", "remote.snapshot.json"));
  const restored = new SourceIndexService(f.options);
  expect(restored.status("remote")).toBeNull();
  expect(await restored.locate({ kind: "symbol", query: "A", repos: ["remote"] })).toEqual([]);
  const file = path.join(f.options.indexRoot, "index.json"); const before = fs.readFileSync(file, "utf8");
  const hash = new HashEmbeddingProvider();
  const migration = new SourceIndexService({ ...f.options, embedding: { model: "v2", version: "2", dimensions: hash.dimensions, embed: (texts) => hash.embed(texts) } });
  await expect(migration.locate({ kind: "symbol", query: "A" })).rejects.toThrow(/快照/);
  expect(fs.readFileSync(file, "utf8")).toBe(before);
});

it("large-vector authorization applies only to its requested repository during migration", async () => {
  const f = fixture(undefined, { vectorFileThreshold: 1 });
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class A {}\n"); fs.writeFileSync(path.join(f.repo, "b.kt"), "class B {}\n");
  f.manager.sync([{ id: "a", kind: "local", path: f.repo }, { id: "b", kind: "local", path: f.repo }]);
  await f.service.build("a"); await f.service.build("b");
  const hash = new HashEmbeddingProvider();
  const migrated = new SourceIndexService({ ...f.options, embedding: { model: "v2", version: "2", dimensions: hash.dimensions, embed: (texts) => hash.embed(texts) } });
  await migrated.build("a", { allowLargeVectors: true });
  expect(migrated.status("a")?.vectors).toBe(2);
  expect(migrated.status("b")).toMatchObject({ vectors: 0, symbolOnly: true });
});

it("clears only the requested repository durably and permits an explicit rebuild", async () => {
  const f = fixture();
  const second = path.join(f.root, "second"); fs.mkdirSync(second);
  fs.writeFileSync(path.join(f.repo, "a.ts"), "export class OnlyA {}\n");
  fs.writeFileSync(path.join(second, "b.ts"), "export class OnlyB {}\n");
  f.manager.sync([
    { id: "a", kind: "local", path: f.repo },
    { id: "b", kind: "local", path: second },
  ]);
  await f.service.build("a"); await f.service.build("b");

  const result = await f.service.clear("a");
  expect(result).toMatchObject({ repoId: "a", cleared: true, symbols: 1, files: 1 });
  expect(await locate(f.service, "OnlyA")).toEqual([]);
  expect(await locate(f.service, "OnlyB")).toMatchObject([{ repoId: "b", file: "b.ts" }]);
  expect(fs.existsSync(path.join(f.repo, "a.ts"))).toBe(true);
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.options.indexRoot, "index.json"), "utf8"));
  expect(snapshot.repos.map((repo: { repoId: string }) => repo.repoId)).toEqual(["b"]);
  expect(snapshot.symbols.every((entry: { repoId: string }) => entry.repoId === "b")).toBe(true);
  expect(snapshot.vectors.docs.every((doc: { repoId: string }) => doc.repoId === "b")).toBe(true);

  const restarted = new SourceIndexService(f.options);
  expect(await locate(restarted, "OnlyA")).toEqual([]);
  expect(await locate(restarted, "OnlyB")).toMatchObject([{ repoId: "b" }]);
  await restarted.build("a");
  expect(await locate(restarted, "OnlyA")).toMatchObject([{ repoId: "a" }]);
});

it("atomically reloads a guarded clear tombstone and returns the original result on retry", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class A {}\n");
  await f.service.build("a");
  const expected = { ...f.service.expectedGeneration("a")!, idempotencyKey: "claim-atomic-clear" };

  const result = await f.service.clear("a", expected);
  expect(result).toMatchObject({ repoId: "a", cleared: true, symbols: 1, files: 1 });
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.options.indexRoot, "index.json"), "utf8"));
  expect(snapshot.repos).toEqual([]);
  expect(snapshot.clearTombstones).toEqual([expect.objectContaining({
    schemaVersion: 1,
    idempotencyKey: expected.idempotencyKey,
    repoId: "a",
    sourceIdentity: expected.sourceIdentity,
    generationToken: expected.generationToken,
    result,
  })]);

  const restarted = new SourceIndexService(f.options);
  await expect(restarted.clear("a", expected)).resolves.toEqual(result);
  await expect(restarted.clear("a", { ...expected, idempotencyKey: "different-operation" }))
    .rejects.toMatchObject({ code: "E_TASK_STATE" });
  await expect(restarted.clear("a")).resolves.toMatchObject({ cleared: false });
});

it("fails closed for a tombstone mismatch or an independently rebuilt generation", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class Before {}\n");
  await f.service.build("a");
  const expected = { ...f.service.expectedGeneration("a")!, idempotencyKey: "claim-generation-bound" };
  const original = await f.service.clear("a", expected);
  fs.writeFileSync(path.join(f.repo, "a.ts"), "export class After {}\n");
  await f.service.build("a");
  const rebuilt = f.service.expectedGeneration("a")!;

  await expect(f.service.clear("a", expected)).resolves.toEqual(original);
  await expect(f.service.clear("a", { ...rebuilt, idempotencyKey: expected.idempotencyKey }))
    .rejects.toMatchObject({ code: "E_TASK_STATE" });
  await expect(f.service.clear("a", { ...expected, idempotencyKey: "new-operation" }))
    .rejects.toMatchObject({ code: "E_TASK_STATE" });
  expect(await locate(f.service, "After")).toMatchObject([{ repoId: "a" }]);
});

it("loads legacy format-1 snapshots that do not contain clear tombstones", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class Legacy {}\n");
  await f.service.build("a");
  const store = path.join(f.options.indexRoot, "index.json");
  const snapshot = JSON.parse(fs.readFileSync(store, "utf8"));
  delete snapshot.clearTombstones;
  fs.writeFileSync(store, JSON.stringify(snapshot));

  const restarted = new SourceIndexService(f.options);
  expect(await locate(restarted, "Legacy")).toMatchObject([{ repoId: "a" }]);
});

it("rejects an unknown repository clear without changing the durable snapshot", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class A {}\n");
  await f.service.build("a");
  const store = path.join(f.options.indexRoot, "index.json"); const before = fs.readFileSync(store, "utf8");
  await expect(f.service.clear("missing")).rejects.toMatchObject({ code: "E_NOT_FOUND" });
  expect(fs.readFileSync(store, "utf8")).toBe(before);
  expect(await locate(f.service, "A")).toMatchObject([{ repoId: "a" }]);
});

it("fails closed rather than clearing an incompatible snapshot before safe rebuild", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class A {}\n");
  await f.service.build("a");
  const store = path.join(f.options.indexRoot, "index.json"); const before = fs.readFileSync(store, "utf8");
  const hash = new HashEmbeddingProvider();
  const incompatible = new SourceIndexService({
    ...f.options,
    embedding: { model: "v2", version: "2", dimensions: hash.dimensions, embed: (texts) => hash.embed(texts) },
  });
  await expect(incompatible.clear("a")).rejects.toMatchObject({ code: "E_TASK_STATE" });
  expect(fs.readFileSync(store, "utf8")).toBe(before);
});

it("serializes an in-flight build, clear, and subsequent rebuild in that order", async () => {
  const embedding = new RecordingEmbedding(); const f = fixture(embedding);
  fs.writeFileSync(path.join(f.repo, "a.ts"), "export class Initial {}\n");
  await f.service.build("a");
  fs.writeFileSync(path.join(f.repo, "a.ts"), "export class Before {}\n");
  let release!: () => void; embedding.gate = new Promise<void>((resolve) => { release = resolve; });
  const order: string[] = [];
  const inFlight = f.service.build("a").then((result) => { order.push("build-before"); return result; });
  while (embedding.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  const clear = f.service.clear("a").then((result) => {
    order.push("clear");
    fs.writeFileSync(path.join(f.repo, "a.ts"), "export class After {}\n");
    return result;
  });
  const rebuild = f.service.build("a").then((result) => { order.push("build-after"); return result; });
  release();
  await Promise.all([inFlight, clear, rebuild]);
  expect(order).toEqual(["build-before", "clear", "build-after"]);
  expect(embedding.calls).toHaveLength(3);
  expect(await locate(f.service, "Initial")).toEqual([]);
  expect(await locate(f.service, "Before")).toEqual([]);
  expect(await locate(f.service, "After")).toMatchObject([{ repoId: "a" }]);
});

it("rejects a lifecycle clear when a queued build publishes after its expected generation", async () => {
  const embedding = new RecordingEmbedding(); const f = fixture(embedding);
  fs.writeFileSync(path.join(f.repo, "a.ts"), "export class Before {}\n");
  await f.service.build("a");
  const expected = f.service.expectedGeneration("a")!;
  fs.writeFileSync(path.join(f.repo, "a.ts"), "export class After {}\n");
  let release!: () => void; embedding.gate = new Promise<void>((resolve) => { release = resolve; });
  const build = f.service.build("a");
  while (embedding.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  const clear = f.service.clear("a", expected);
  release();
  await expect(build).resolves.toMatchObject({ repoId: "a" });
  await expect(clear).rejects.toMatchObject({ code: "E_TASK_STATE" });
  expect(await locate(f.service, "After")).toMatchObject([{ repoId: "a" }]);
});

it("fails closed when a direct clear wins before a guarded lifecycle clear", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class A {}\n");
  await f.service.build("a");
  const expected = f.service.expectedGeneration("a")!;
  const direct = f.service.clear("a");
  const lifecycle = f.service.clear("a", expected);
  await expect(direct).resolves.toMatchObject({ cleared: true });
  await expect(lifecycle).rejects.toMatchObject({ code: "E_TASK_STATE" });
  expect(f.service.status("a")).toBeNull();
});

it("runs a build after a guarded lifecycle clear rather than losing the rebuild", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class Before {}\n");
  await f.service.build("a");
  const expected = f.service.expectedGeneration("a")!;
  fs.writeFileSync(path.join(f.repo, "a.ts"), "export class After {}\n");
  const clear = f.service.clear("a", expected);
  const build = f.service.build("a");
  await expect(clear).resolves.toMatchObject({ cleared: true });
  await expect(build).resolves.toMatchObject({ repoId: "a" });
  expect(await locate(f.service, "Before")).toEqual([]);
  expect(await locate(f.service, "After")).toMatchObject([{ repoId: "a" }]);
});

it("runs a build queued after a failed clear once persistence is restored", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class A {}\n");
  await f.service.build("a");
  fs.writeFileSync(path.join(f.repo, "a.ts"), "export class B {}\n");
  const store = path.join(f.options.indexRoot, "index.json"); const backup = store + ".backup";
  fs.renameSync(store, backup); fs.mkdirSync(store);
  const clear = f.service.clear("a");
  const restored = clear.catch(() => {
    fs.rmdirSync(store); fs.renameSync(backup, store);
  });
  const build = f.service.build("a");
  await expect(clear).rejects.toThrow();
  await restored;
  await expect(build).resolves.toMatchObject({ repoId: "a" });
  expect(await locate(f.service, "B")).toMatchObject([{ repoId: "a" }]);
});

it("rejects a same-id repository rebinding without changing its old snapshot", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.ts"), "export class A {}\n");
  await f.service.build("a");
  const store = path.join(f.options.indexRoot, "index.json"); const before = fs.readFileSync(store, "utf8");
  const replacement = path.join(f.root, "replacement"); fs.mkdirSync(replacement);
  f.manager.sync([{ id: "a", kind: "local", path: replacement }]);
  await expect(f.service.clear("a")).rejects.toMatchObject({ code: "E_TASK_STATE" });
  expect(fs.readFileSync(store, "utf8")).toBe(before);
});

it("removal invalidates incompatible durable caches before a compatible provider can resurrect them", async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.repo, "a.kt"), "class Old {}\n"); await f.service.build("a");
  const hash = new HashEmbeddingProvider();
  const incompatible = new SourceIndexService({ ...f.options, embedding: { model: "v2", version: "2", dimensions: hash.dimensions, embed: (texts) => hash.embed(texts) } });
  f.manager.sync([]); incompatible.reconcile();
  fs.writeFileSync(path.join(f.repo, "a.kt"), "class New {}\n");
  f.manager.sync([{ id: "a", kind: "local", path: f.repo }]);
  const restored = new SourceIndexService(f.options);
  expect(await locate(restored, "Old")).toEqual([]);
  expect(await locate(restored, "New")).toHaveLength(1);
});
