// 向量索引（主设计 §11.2）：函数级切片（符号条目 + 内容窗口）、余弦检索、JSON 持久化。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";
import type { EmbeddingOptions, EmbeddingProvider } from "./embedding";
import type { SymbolEntry } from "./symbols";
import { validateRepoRelativePath } from "./path-security";

const SNAPSHOT_SCHEMA_VERSION = 1;
const DEFAULT_MAX_DOCUMENTS = 10_000;
const DEFAULT_MAX_TEXT_BYTES = 16 * 1024;
const DEFAULT_MAX_TOTAL_TEXT_BYTES = 64 * 1024 * 1024;
const DEFAULT_BATCH_SIZE = 64;
const MAX_STORE_BYTES = 512 * 1024 * 1024;
// The original provider is the shared identity across indexes and all generations/forks.
const activeQueryProviders = new WeakSet<EmbeddingProvider>();

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TypedError("E_TIMEOUT", "vector operation cancelled");
}

export interface VecDoc {
  id: string;
  repoId: string;
  file: string;
  line: number;
  text: string;
  vector: number[];
}

export interface VecHit {
  doc: VecDoc;
  score: number;
}

export interface VectorSnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  embedding: {
    model: string;
    version: string;
    dimensions: number;
  };
  docs: VecDoc[];
}

export interface VectorBuildOptions extends EmbeddingOptions {
  maxDocuments?: number;
  maxTextBytes?: number;
  maxTotalTextBytes?: number;
  batchSize?: number;
  checkBudget?: () => void;
}

interface EmbeddingMetadata {
  readonly model: string;
  readonly version: string;
  readonly dimensions: number;
}

interface PendingDoc {
  doc: Omit<VecDoc, "vector">;
  reusedVector?: number[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isValidVector(value: unknown, dimensions: number): value is number[] {
  if (!Array.isArray(value) || value.length !== dimensions) return false;
  for (let i = 0; i < dimensions; i += 1) {
    if (typeof value[i] !== "number" || !Number.isFinite(value[i])) return false;
  }
  return true;
}

function cloneDoc(doc: VecDoc): VecDoc {
  return { ...doc, vector: [...doc.vector] };
}

function cosine(a: number[], b: number[]): number {
  let scaleA = 0;
  let scaleB = 0;
  for (let i = 0; i < a.length; i += 1) {
    scaleA = Math.max(scaleA, Math.abs(a[i]));
    scaleB = Math.max(scaleB, Math.abs(b[i]));
  }
  if (scaleA === 0 || scaleB === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const scaledA = a[i] / scaleA;
    const scaledB = b[i] / scaleB;
    dot += scaledA * scaledB;
    normA += scaledA * scaledA;
    normB += scaledB * scaledB;
  }
  const score = dot / Math.sqrt(normA * normB);
  return Math.max(-1, Math.min(1, score));
}

function requirePositiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return resolved;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;
  return bytes.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "");
}

function contentWindow(lines: readonly string[], line: number, maxBytes: number): string {
  const start = Math.max(0, line - 3);
  const end = Math.min(lines.length, line + 8);
  return truncateUtf8(lines.slice(start, end).join("\n"), maxBytes);
}

function requireCanonicalRepoRelativePath(value: string): string {
  const validated = validateRepoRelativePath(value);
  if (
    validated !== value ||
    value.split("/").some((segment) => segment.length === 0 || segment === ".")
  ) {
    throw new TypeError("source file must be a canonical repository-relative path");
  }
  return validated;
}

function isCanonicalRepoRelativePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return requireCanonicalRepoRelativePath(value) === value;
  } catch {
    return false;
  }
}

export class VectorIndex {
  private docs = new Map<string, VecDoc>();
  private needsRebuildValue = false;
  private readonly metadata: EmbeddingMetadata;
  private identityProvider: EmbeddingProvider;

  constructor(
    private readonly provider: EmbeddingProvider,
    private readonly storeFile?: string,
  ) {
    this.identityProvider = provider;
    if (!isNonEmptyString(provider.model) || !isNonEmptyString(provider.version)) {
      throw new TypeError("embedding model and version must be non-empty strings");
    }
    if (!Number.isInteger(provider.dimensions) || provider.dimensions <= 0) {
      throw new TypeError("embedding dimensions must be a positive integer");
    }
    this.metadata = Object.freeze({
      model: provider.model,
      version: provider.version,
      dimensions: provider.dimensions,
    });

    if (storeFile && fs.existsSync(storeFile)) {
      try {
        if (fs.statSync(storeFile).size > MAX_STORE_BYTES) {
          this.invalidate();
          return;
        }
        const value: unknown = JSON.parse(fs.readFileSync(storeFile, "utf8"));
        this.loadSnapshot(value);
      } catch {
        this.invalidate();
      }
    }
  }

  async build(
    repoId: string,
    entries: SymbolEntry[],
    readContent: (file: string) => string | null | Promise<string | null>,
    options: VectorBuildOptions = {},
  ): Promise<number> {
    this.assertProviderIdentity();
    checkAbort(options.signal);
    const maxDocuments = requirePositiveInteger(
      options.maxDocuments,
      DEFAULT_MAX_DOCUMENTS,
      "maxDocuments",
    );
    const maxTextBytes = requirePositiveInteger(
      options.maxTextBytes,
      DEFAULT_MAX_TEXT_BYTES,
      "maxTextBytes",
    );
    const maxTotalTextBytes = requirePositiveInteger(
      options.maxTotalTextBytes,
      DEFAULT_MAX_TOTAL_TEXT_BYTES,
      "maxTotalTextBytes",
    );
    const batchSize = requirePositiveInteger(options.batchSize, DEFAULT_BATCH_SIZE, "batchSize");
    if (!isNonEmptyString(repoId)) throw new TypeError("repoId must be a non-empty string");

    const pending: PendingDoc[] = [];
    const seenIds = new Set<string>();
    const linesByFile = new Map<string, Promise<readonly string[] | null>>();
    let totalTextBytes = 0;
    for (const entry of entries) {
      checkAbort(options.signal);
      options.checkBudget?.();
      const file = requireCanonicalRepoRelativePath(entry.file);
      if (!Number.isInteger(entry.line) || entry.line <= 0) {
        throw new TypeError("source line must be a positive integer");
      }
      const id = `${repoId}:${file}:${entry.line}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      let linesPromise = linesByFile.get(file);
      if (!linesPromise) {
        linesPromise = Promise.resolve()
          .then(() => readContent(file))
          .then((content) => (content === null || content.length === 0 ? null : content.split(/\r?\n/)));
        linesByFile.set(file, linesPromise);
      }
      const lines = await linesPromise;
      checkAbort(options.signal);
      if (!lines) continue;
      const text = contentWindow(lines, entry.line, maxTextBytes);
      if (text.length === 0) continue;
      if (pending.length >= maxDocuments) {
        throw new RangeError("vector document budget exceeded");
      }
      const textBytes = Buffer.byteLength(text, "utf8");
      if (totalTextBytes + textBytes > maxTotalTextBytes) {
        throw new RangeError("vector total text budget exceeded");
      }
      totalTextBytes += textBytes;
      const existing = this.docs.get(id);
      pending.push({
        doc: { id, repoId, file, line: entry.line, text },
        reusedVector:
          existing?.text === text && isValidVector(existing.vector, this.metadata.dimensions)
            ? [...existing.vector]
            : undefined,
      });
    }

    const builtDocs: VecDoc[] = new Array(pending.length);
    const misses: Array<{ index: number; text: string }> = [];
    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      if (item.reusedVector) {
        builtDocs[i] = { ...item.doc, vector: item.reusedVector };
      } else {
        misses.push({ index: i, text: item.doc.text });
      }
    }

    for (let offset = 0; offset < misses.length; offset += batchSize) {
      checkAbort(options.signal);
      options.checkBudget?.();
      const batch = misses.slice(offset, offset + batchSize);
      const vectors = await this.provider.embed(batch.map((item) => item.text), { signal: options.signal });
      checkAbort(options.signal);
      this.assertProviderIdentity();
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error("embedding provider returned an unexpected vector count");
      }
      for (let i = 0; i < batch.length; i += 1) {
        const vector = vectors[i];
        if (!isValidVector(vector, this.metadata.dimensions)) {
          throw new Error("embedding provider returned an invalid vector");
        }
        const target = batch[i];
        builtDocs[target.index] = { ...pending[target.index].doc, vector: [...vector] };
      }
    }

    checkAbort(options.signal);
    this.assertProviderIdentity();
    options.checkBudget?.();
    const nextDocs = new Map<string, VecDoc>();
    for (const [id, doc] of this.docs) {
      if (doc.repoId !== repoId) nextDocs.set(id, doc);
    }
    for (const doc of builtDocs) nextDocs.set(doc.id, doc);

    if (this.storeFile) this.persistSnapshot(this.snapshotFor(nextDocs));
    this.docs = nextDocs;
    this.needsRebuildValue = false;
    return builtDocs.length;
  }

  async search(
    query: string,
    topK: number,
    repos?: string[],
    options: EmbeddingOptions = {},
  ): Promise<VecHit[]> {
    this.assertProviderIdentity();
    checkAbort(options.signal);
    if (!Number.isInteger(topK) || topK <= 0) return [];
    const vectors = await this.embedQuery(query, options.signal);
    checkAbort(options.signal);
    this.assertProviderIdentity();
    if (vectors.length !== 1 || !isValidVector(vectors[0], this.metadata.dimensions)) {
      throw new Error("embedding provider returned an invalid query vector");
    }
    const queryVector = vectors[0];
    const allowedRepos = repos ? new Set(repos) : undefined;
    const hits: VecHit[] = [];
    for (const doc of this.docs.values()) {
      if (allowedRepos && !allowedRepos.has(doc.repoId)) continue;
      const hit = { doc, score: cosine(queryVector, doc.vector) };
      let insertAt = hits.findIndex((current) => hit.score > current.score);
      if (insertAt < 0) insertAt = hits.length;
      if (insertAt < topK) hits.splice(insertAt, 0, hit);
      if (hits.length > topK) hits.pop();
    }
    return hits.map((hit) => ({ doc: cloneDoc(hit.doc), score: hit.score }));
  }

  fork(): VectorIndex {
    this.assertProviderIdentity();
    const sourceProvider = this.provider;
    const forkProvider: EmbeddingProvider = {
      model: this.metadata.model,
      version: this.metadata.version,
      dimensions: this.metadata.dimensions,
      embed: (texts, options) => sourceProvider.embed(texts, options),
    };
    const fork = new VectorIndex(forkProvider);
    fork.identityProvider = this.identityProvider;
    fork.docs = new Map(this.docs);
    fork.needsRebuildValue = this.needsRebuildValue;
    return fork;
  }

  exportSnapshot(): VectorSnapshot {
    return this.snapshotFor(this.docs);
  }

  loadSnapshot(value: unknown): boolean {
    const parsed = this.parseSnapshot(value);
    if (!parsed) {
      this.invalidate();
      return false;
    }
    this.docs = parsed;
    this.needsRebuildValue = false;
    return true;
  }

  get size(): number {
    return this.docs.size;
  }

  get needsRebuild(): boolean {
    return this.needsRebuildValue;
  }

  private embedQuery(query: string, signal?: AbortSignal): Promise<number[][]> {
    const owner = this.identityProvider;
    if (activeQueryProviders.has(owner)) {
      throw new TypedError("E_TASK_STATE", "query embedding is still in flight");
    }
    activeQueryProviders.add(owner);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        // Stop waiting, but do not release the reservation until the provider settles.
        reject(new TypedError("E_TIMEOUT", "query embedding cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const settled = (): void => {
        activeQueryProviders.delete(owner);
        signal?.removeEventListener("abort", onAbort);
      };
      // Also converts synchronous provider throws into a handled rejection.
      void Promise.resolve().then(() => {
        checkAbort(signal);
        this.assertProviderIdentity();
        return this.provider.embed([query], { signal });
      }).then(
        (vectors) => { settled(); resolve(vectors); },
        (error: unknown) => { settled(); reject(error); },
      );
    });
  }

  private assertProviderIdentity(): void {
    if (
      this.identityProvider.model !== this.metadata.model ||
      this.identityProvider.version !== this.metadata.version ||
      this.identityProvider.dimensions !== this.metadata.dimensions
    ) {
      throw new Error("embedding provider identity changed after index construction");
    }
  }

  private snapshotFor(docs: Map<string, VecDoc>): VectorSnapshot {
    return {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      embedding: { ...this.metadata },
      docs: [...docs.values()].map(cloneDoc),
    };
  }

  private parseSnapshot(value: unknown): Map<string, VecDoc> | null {
    if (!isRecord(value) || value.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) return null;
    if (!isRecord(value.embedding) || !Array.isArray(value.docs)) return null;
    if (
      value.embedding.model !== this.metadata.model ||
      value.embedding.version !== this.metadata.version ||
      value.embedding.dimensions !== this.metadata.dimensions
    ) {
      return null;
    }

    const parsed = new Map<string, VecDoc>();
    for (const item of value.docs) {
      if (
        !isRecord(item) ||
        !isNonEmptyString(item.id) ||
        !isNonEmptyString(item.repoId) ||
        !isCanonicalRepoRelativePath(item.file) ||
        !Number.isInteger(item.line) ||
        (item.line as number) <= 0 ||
        !isNonEmptyString(item.text) ||
        !isValidVector(item.vector, this.metadata.dimensions) ||
        item.id !== `${item.repoId}:${item.file}:${item.line as number}` ||
        parsed.has(item.id)
      ) {
        return null;
      }
      parsed.set(item.id, {
        id: item.id,
        repoId: item.repoId,
        file: item.file,
        line: item.line as number,
        text: item.text,
        vector: [...item.vector],
      });
    }
    return parsed;
  }

  private invalidate(): void {
    this.docs = new Map();
    this.needsRebuildValue = true;
  }

  private persistSnapshot(snapshot: VectorSnapshot): void {
    if (!this.storeFile) return;
    const directory = path.dirname(this.storeFile);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = path.join(
      directory,
      `.${path.basename(this.storeFile)}.${process.pid}.${Date.now()}.tmp`,
    );
    try {
      const serialized = JSON.stringify(snapshot);
      if (Buffer.byteLength(serialized, "utf8") > MAX_STORE_BYTES) {
        throw new Error("vector store exceeds the persistence size limit");
      }
      fs.writeFileSync(temporary, serialized, "utf8");
      fs.renameSync(temporary, this.storeFile);
    } catch (error) {
      try {
        fs.rmSync(temporary, { force: true });
      } catch {
        // Preserve the original persistence error.
      }
      throw error;
    }
  }
}
