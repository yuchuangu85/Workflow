import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { HashEmbeddingProvider, type EmbeddingProvider } from "../src/embedding";
import type { SymbolEntry } from "../src/symbols";
import { VectorIndex, type VectorSnapshot } from "../src/vector";

class RecordingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly version: string;
  readonly dimensions: number;
  readonly batches: string[][] = [];
  fail = false;

  constructor(options: { model?: string; version?: string; dimensions?: number } = {}) {
    this.model = options.model ?? "test-model";
    this.version = options.version ?? "v1";
    this.dimensions = options.dimensions ?? 2;
  }

  async embed(texts: string[]): Promise<number[][]> {
    this.batches.push([...texts]);
    if (this.fail) throw new Error("embedding failed");
    return texts.map((text) => {
      if (text === "query") return [1, 1];
      if (text.includes("second body")) return [1, 1];
      return [10, 0];
    });
  }
}

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryStore(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vector-index-"));
  temporaryDirectories.push(directory);
  return path.join(directory, "vectors.json");
}

function entry(file: string, line = 1, signature = `function ${file}()`): SymbolEntry {
  return { repoId: "repo", file, line, symbol: file, kind: ".ts", signature };
}

function snapshotDoc(overrides: Partial<VectorSnapshot["docs"][number]> = {}) {
  return {
    id: "repo:a.ts:1",
    repoId: "repo",
    file: "a.ts",
    line: 1,
    text: "function a()\nreal body",
    vector: [1, 0],
    ...overrides,
  };
}

describe("VectorIndex persistence and rebuild", () => {
  it("captures immutable embedding metadata at construction", () => {
    let model = "initial-model";
    const provider: EmbeddingProvider = {
      get model() {
        return model;
      },
      version: "v1",
      dimensions: 2,
      async embed(texts) {
        return texts.map(() => [1, 0]);
      },
    };
    const index = new VectorIndex(provider);
    model = "changed-model";

    expect(index.exportSnapshot().embedding.model).toBe("initial-model");
  });

  it("fails fork, build, and search if provider identity changes after vectors exist", async () => {
    let model = "initial-model";
    const provider: EmbeddingProvider = {
      get model() {
        return model;
      },
      version: "v1",
      dimensions: 2,
      async embed(texts) {
        return texts.map(() => [1, 0]);
      },
    };
    const index = new VectorIndex(provider);
    await index.build("repo", [entry("a.ts")], () => "real body");
    const previous = index.exportSnapshot();
    model = "replacement-model";

    expect(() => index.fork()).toThrow("embedding provider identity changed");
    await expect(index.build("repo", [entry("a.ts")], () => "real body")).rejects.toThrow(
      "embedding provider identity changed",
    );
    await expect(index.search("query", 1)).rejects.toThrow("embedding provider identity changed");
    expect(index.exportSnapshot()).toEqual(previous);
    expect(index.exportSnapshot().embedding.model).toBe("initial-model");
  });

  it("preserves original fork metadata and rejects provider changes after forking", async () => {
    let version = "v1";
    const provider: EmbeddingProvider = {
      model: "test-model",
      get version() {
        return version;
      },
      dimensions: 2,
      async embed(texts) {
        return texts.map(() => [1, 0]);
      },
    };
    const index = new VectorIndex(provider);
    await index.build("repo", [entry("a.ts")], () => "real body");
    const fork = index.fork();
    version = "v2";

    expect(fork.exportSnapshot().embedding.version).toBe("v1");
    await expect(fork.search("query", 1)).rejects.toThrow("embedding provider identity changed");
    await expect(fork.build("repo", [entry("a.ts")], () => "real body")).rejects.toThrow(
      "embedding provider identity changed",
    );
    expect(fork.exportSnapshot().docs).toHaveLength(1);
  });

  it("persists model, version, and dimensions and reloads a compatible snapshot", async () => {
    const store = temporaryStore();
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider, store);

    await index.build("repo", [entry("a.ts")], async () => "real body");

    const persisted = JSON.parse(fs.readFileSync(store, "utf8")) as VectorSnapshot;
    expect(persisted.embedding).toEqual({ model: "test-model", version: "v1", dimensions: 2 });
    expect(persisted.docs).toHaveLength(1);
    const loaded = new VectorIndex(new RecordingProvider(), store);
    expect(loaded.size).toBe(1);
    expect(loaded.needsRebuild).toBe(false);
  });

  it.each([
    ["corrupt JSON", "{"],
    ["legacy array", JSON.stringify([snapshotDoc()])],
    [
      "model mismatch",
      JSON.stringify({
        schemaVersion: 1,
        embedding: { model: "other", version: "v1", dimensions: 2 },
        docs: [snapshotDoc()],
      }),
    ],
    [
      "version mismatch",
      JSON.stringify({
        schemaVersion: 1,
        embedding: { model: "test-model", version: "v0", dimensions: 2 },
        docs: [snapshotDoc()],
      }),
    ],
    [
      "dimension mismatch",
      JSON.stringify({
        schemaVersion: 1,
        embedding: { model: "test-model", version: "v1", dimensions: 3 },
        docs: [snapshotDoc({ vector: [1, 0, 0] })],
      }),
    ],
  ])("loads %s as an empty index needing rebuild without throwing", (_name, contents) => {
    const store = temporaryStore();
    fs.writeFileSync(store, contents);

    expect(() => new VectorIndex(new RecordingProvider(), store)).not.toThrow();
    const index = new VectorIndex(new RecordingProvider(), store);
    expect(index.size).toBe(0);
    expect(index.needsRebuild).toBe(true);
  });

  it("validates snapshots all-or-nothing and empties on invalid input", () => {
    const index = new VectorIndex(new RecordingProvider());
    expect(
      index.loadSnapshot({
        schemaVersion: 1,
        embedding: { model: "test-model", version: "v1", dimensions: 2 },
        docs: [snapshotDoc(), snapshotDoc({ id: "repo:b.ts:1", vector: [1, Number.NaN] })],
      }),
    ).toBe(false);
    expect(index.size).toBe(0);
    expect(index.needsRebuild).toBe(true);
  });

  it("clears a repository on an empty build without calling embed", async () => {
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider);
    await index.build("repo", [entry("a.ts")], () => "real body");
    provider.batches.length = 0;

    expect(await index.build("repo", [], () => null)).toBe(0);

    expect(index.size).toBe(0);
    expect(provider.batches).toEqual([]);
  });

  it("rejects an oversized persisted store before parsing it", () => {
    const store = temporaryStore();
    fs.writeFileSync(store, "");
    fs.truncateSync(store, 513 * 1024 * 1024);

    const index = new VectorIndex(new RecordingProvider(), store);

    expect(index.size).toBe(0);
    expect(index.needsRebuild).toBe(true);
  });

  it("fails closed when maxDocuments is saturated and preserves the prior generation", async () => {
    const store = temporaryStore();
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider, store);
    await index.build("repo", [entry("old.ts")], () => "old body");
    const previousSnapshot = index.exportSnapshot();
    const previousFile = fs.readFileSync(store, "utf8");

    await expect(
      index.build(
        "repo",
        [entry("a.ts"), entry("b.ts")],
        (file) => `${file} body`,
        { maxDocuments: 1 },
      ),
    ).rejects.toThrow("vector document budget exceeded");

    expect(index.exportSnapshot()).toEqual(previousSnapshot);
    expect(fs.readFileSync(store, "utf8")).toBe(previousFile);
  });

  it("fails closed when maxTotalTextBytes is saturated", async () => {
    const index = new VectorIndex(new RecordingProvider());
    await index.build("repo", [entry("old.ts")], () => "old body");
    const previousSnapshot = index.exportSnapshot();

    await expect(
      index.build("repo", [entry("a.ts"), entry("b.ts")], () => "12345", {
        maxTextBytes: 5,
        maxTotalTextBytes: 9,
      }),
    ).rejects.toThrow("vector total text budget exceeded");

    expect(index.exportSnapshot()).toEqual(previousSnapshot);
  });

  it("reads and splits a source file only once per build", async () => {
    const index = new VectorIndex(new RecordingProvider());
    let reads = 0;

    await index.build(
      "repo",
      [entry("shared.ts", 1), entry("shared.ts", 20)],
      () => {
        reads += 1;
        return Array.from({ length: 30 }, (_, line) => `line ${line + 1}`).join("\n");
      },
    );

    expect(reads).toBe(1);
    expect(index.size).toBe(2);
  });

  it.each(["/tmp/a.ts", "C:\\temp\\a.ts", "dir\\a.ts", "./a.ts", "dir//a.ts", "a/../b.ts"])(
    "rejects non-canonical build path %s without replacing existing state",
    async (file) => {
      const index = new VectorIndex(new RecordingProvider());
      await index.build("repo", [entry("old.ts")], () => "old body");
      const previous = index.exportSnapshot();

      await expect(index.build("repo", [entry(file)], () => "body")).rejects.toThrow();
      expect(index.exportSnapshot()).toEqual(previous);
    },
  );

  it.each(["/tmp/a.ts", "dir\\a.ts", "./a.ts", "dir//a.ts", "a/../b.ts"])(
    "rejects non-canonical snapshot path %s all-or-nothing",
    (file) => {
      const index = new VectorIndex(new RecordingProvider());
      const doc = snapshotDoc({ id: `repo:${file}:1`, file });

      expect(
        index.loadSnapshot({
          schemaVersion: 1,
          embedding: { model: "test-model", version: "v1", dimensions: 2 },
          docs: [doc],
        }),
      ).toBe(false);
      expect(index.size).toBe(0);
      expect(index.needsRebuild).toBe(true);
    },
  );

  it("atomically replaces one repository including deleted and renamed files", async () => {
    const index = new VectorIndex(new RecordingProvider());
    const bodies = new Map([
      ["a.ts", "first body"],
      ["b.ts", "second body"],
      ["renamed.ts", "second body"],
    ]);
    await index.build("repo", [entry("a.ts"), entry("b.ts")], (file) => bodies.get(file) ?? null);

    await index.build("repo", [entry("renamed.ts")], (file) => bodies.get(file) ?? null);

    const docs = index.exportSnapshot().docs;
    expect(docs.map((doc) => doc.file)).toEqual(["renamed.ts"]);
  });

  it("reuses an embedding when id and text are unchanged across builds", async () => {
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider);
    await index.build("repo", [entry("a.ts")], () => "real body");
    expect(provider.batches).toHaveLength(1);

    await index.build("repo", [entry("a.ts")], () => "real body");

    expect(provider.batches).toHaveLength(1);
    expect(index.size).toBe(1);
  });

  it("preserves the prior map and persistence file when embedding fails", async () => {
    const store = temporaryStore();
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider, store);
    await index.build("repo", [entry("a.ts")], () => "first body");
    const previousFile = fs.readFileSync(store, "utf8");
    const previousSnapshot = index.exportSnapshot();
    provider.fail = true;

    await expect(index.build("repo", [entry("b.ts")], () => "second body")).rejects.toThrow(
      "embedding failed",
    );

    expect(index.exportSnapshot()).toEqual(previousSnapshot);
    expect(fs.readFileSync(store, "utf8")).toBe(previousFile);
  });

  it("requires real content, passes bounded body text, and embeds in bounded batches", async () => {
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider);
    const entries = [entry("missing.ts"), entry("a.ts"), entry("b.ts"), entry("c.ts")];

    const count = await index.build(
      "repo",
      entries,
      async (file) => (file === "missing.ts" ? null : `${file} actual source body`),
      { maxDocuments: 3, maxTextBytes: 64, batchSize: 2 },
    );

    expect(count).toBe(3);
    expect(provider.batches.map((batch) => batch.length)).toEqual([2, 1]);
    expect(provider.batches.flat().every((text) => text.includes("actual source body"))).toBe(true);
    expect(provider.batches.flat().some((text) => text.includes("missing.ts"))).toBe(false);
    expect(provider.batches.flat().every((text) => Buffer.byteLength(text, "utf8") <= 64)).toBe(true);
  });

  it("uses true cosine similarity instead of an unnormalized dot product", async () => {
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider);
    await index.build("repo", [entry("first.ts"), entry("second.ts")], (file) =>
      file === "second.ts" ? "second body" : "first body",
    );

    const hits = await index.search("query", 1);

    expect(hits).toHaveLength(1);
    expect(hits[0].doc.file).toBe("second.ts");
    expect(hits[0].score).toBeCloseTo(1);
  });

  it("computes finite cosine scores for huge finite vector components", async () => {
    const provider = new RecordingProvider();
    provider.embed = async () => [[Number.MAX_VALUE, Number.MAX_VALUE]];
    const index = new VectorIndex(provider);
    expect(
      index.loadSnapshot({
        schemaVersion: 1,
        embedding: { model: "test-model", version: "v1", dimensions: 2 },
        docs: [
          snapshotDoc({ vector: [Number.MAX_VALUE, Number.MAX_VALUE] }),
          snapshotDoc({
            id: "repo:b.ts:1",
            file: "b.ts",
            vector: [Number.MAX_VALUE, 0],
          }),
        ],
      }),
    ).toBe(true);

    const hits = await index.search("huge query", 2);

    expect(hits.map((hit) => hit.score).every(Number.isFinite)).toBe(true);
    expect(hits[0].score).toBeCloseTo(1);
    expect(hits[1].score).toBeCloseTo(Math.SQRT1_2);
  });

  it("allows HashEmbeddingProvider subclasses to override string metadata", async () => {
    class CustomHashProvider extends HashEmbeddingProvider {
      override readonly model: string = "custom-hash";
      override readonly version: string = "2";
    }

    const snapshot = new VectorIndex(new CustomHashProvider()).exportSnapshot();
    expect(snapshot.embedding).toMatchObject({ model: "custom-hash", version: "2" });
  });

  it("returns detached vectors only for retained search hits", async () => {
    const index = new VectorIndex(new RecordingProvider());
    await index.build(
      "repo",
      [entry("a.ts"), entry("b.ts"), entry("c.ts")],
      (file) => `${file} body`,
    );

    const hits = await index.search("query", 1);
    hits[0].doc.vector[0] = 999;

    expect(index.exportSnapshot().docs.every((doc) => doc.vector[0] !== 999)).toBe(true);
  });

  it("forks without persistence and exports detached JSON-safe snapshots", async () => {
    const store = temporaryStore();
    const index = new VectorIndex(new RecordingProvider(), store);
    await index.build("repo", [entry("a.ts")], () => "real body");
    const fork = index.fork();
    const exported = fork.exportSnapshot();
    exported.docs[0].vector[0] = 999;

    expect(index.exportSnapshot().docs[0].vector[0]).not.toBe(999);
    await fork.build("repo", [entry("b.ts")], () => "second body");
    expect(index.exportSnapshot().docs[0].file).toBe("a.ts");
    expect(JSON.parse(fs.readFileSync(store, "utf8")).docs[0].file).toBe("a.ts");
  });

  it("rejects sparse vectors even when their array length matches dimensions", async () => {
    const provider = new RecordingProvider();
    provider.embed = async () => {
      const sparse = new Array<number>(2);
      sparse[0] = 1;
      return [sparse];
    };
    const index = new VectorIndex(provider);

    await expect(index.build("repo", [entry("a.ts")], () => "real body")).rejects.toThrow(
      "invalid vector",
    );
    expect(index.size).toBe(0);
  });

  it("rejects non-finite or wrong-dimension vectors without changing state", async () => {
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider);
    await index.build("repo", [entry("a.ts")], () => "first body");
    const previous = index.exportSnapshot();
    provider.embed = async () => [[Number.POSITIVE_INFINITY, 0]];

    await expect(index.build("repo", [entry("b.ts")], () => "second body")).rejects.toThrow(
      "invalid vector",
    );
    expect(index.exportSnapshot()).toEqual(previous);
  });
});

describe("query embedding cancellation and provider-wide admission", () => {
  it("aborts a cooperative provider through nested forks and releases its active request", async () => {
    let active = 0;
    let calls = 0;
    let receivedSignal: AbortSignal | undefined;
    const provider: EmbeddingProvider = {
      model: "cancel-aware", version: "1", dimensions: 2,
      embed(_texts, options) {
        receivedSignal = options?.signal;
        calls += 1;
        if (!options?.signal) return Promise.resolve([[1, 0]]);
        active += 1;
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => {
            active -= 1;
            reject(new Error("provider aborted"));
          }, { once: true });
        });
      },
    };
    const index = new VectorIndex(provider);
    const fork = index.fork().fork();
    const controller = new AbortController();
    const query = fork.search("query", 1, undefined, { signal: controller.signal });
    const rejected = expect(query).rejects.toMatchObject({ code: "E_TIMEOUT" });
    await Promise.resolve();
    expect(active).toBe(1);
    expect(receivedSignal).toBe(controller.signal);
    controller.abort();
    await rejected;
    expect(active).toBe(0);
    await expect(index.search("next", 1)).resolves.toEqual([]);
    expect(calls).toBe(2);
  });

  it.each(["resolve", "reject"] as const)(
    "keeps detached noncooperative queries reserved until actual %s, across every fork/index",
    async (settlement) => {
      let calls = 0;
      let resolveRequest!: (value: number[][]) => void;
      let rejectRequest!: (error: Error) => void;
      const provider: EmbeddingProvider = {
        model: "ignores-abort", version: "1", dimensions: 2,
        embed() {
          calls += 1;
          return new Promise((resolve, reject) => {
            resolveRequest = resolve;
            rejectRequest = reject;
          });
        },
      };
      const index = new VectorIndex(provider);
      const fork = index.fork().fork();
      const independent = new VectorIndex(provider);
      const controller = new AbortController();
      const query = fork.search("detached", 1, undefined, { signal: controller.signal });
      const aborted = expect(query).rejects.toMatchObject({ code: "E_TIMEOUT" });
      await Promise.resolve();
      await expect(independent.search("concurrent", 1)).rejects.toMatchObject({ code: "E_TASK_STATE" });
      controller.abort();
      await aborted;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        for (const target of [index, fork, independent, index.fork()]) {
          await expect(target.search("retry", 1)).rejects.toMatchObject({ code: "E_TASK_STATE" });
        }
      }
      expect(calls).toBe(1);
      if (settlement === "resolve") resolveRequest([[1, 0]]);
      else rejectRequest(new Error("late detached failure"));
      // Let the handled provider settlement release the reservation.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const next = independent.search("next", 1);
      await Promise.resolve();
      expect(calls).toBe(2);
      resolveRequest([[1, 0]]);
      await expect(next).resolves.toEqual([]);
    },
  );

  it("pre-aborted searches and Hash embeddings do not start work or occupy a slot", async () => {
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider);
    const controller = new AbortController();
    controller.abort();
    await expect(index.search("query", 1, undefined, { signal: controller.signal }))
      .rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(provider.batches).toHaveLength(0);
    await expect(new HashEmbeddingProvider().embed(["body"], { signal: controller.signal }))
      .rejects.toMatchObject({ code: "E_TIMEOUT" });
    await expect(index.search("query", 1)).resolves.toEqual([]);
    expect(provider.batches).toHaveLength(1);
  });

  it("releases the slot after synchronous provider failure", async () => {
    let calls = 0;
    const provider: EmbeddingProvider = {
      model: "throws", version: "1", dimensions: 2,
      embed() {
        calls += 1;
        if (calls === 1) throw new Error("synchronous failure");
        return Promise.resolve([[1, 0]]);
      },
    };
    const index = new VectorIndex(provider);
    await expect(index.search("query", 1)).rejects.toThrow("synchronous failure");
    await expect(index.fork().search("query", 1)).resolves.toEqual([]);
    expect(calls).toBe(2);
  });

  it("propagates build cancellation through fork and never publishes an aborted batch", async () => {
    const provider = new RecordingProvider();
    const index = new VectorIndex(provider);
    await index.build("repo", [entry("old.ts")], () => "old body");
    const fork = index.fork();
    const before = fork.exportSnapshot();
    const controller = new AbortController();
    const originalEmbed = provider.embed.bind(provider);
    const cancellableProvider: EmbeddingProvider = provider;
    cancellableProvider.embed = async (texts, options) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort();
      return originalEmbed(texts); // Even ignored cancellation cannot publish.
    };
    await expect(fork.build("repo", [entry("new.ts")], () => "new body", {
      signal: controller.signal,
    })).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(fork.exportSnapshot()).toEqual(before);
    expect(index.exportSnapshot()).toEqual(before);
  });
});
