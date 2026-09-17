// A single durable generation owns symbols, vectors and source fingerprints.
// Build privately; publish only after embedding AND atomic persistence succeed.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { TypedError } from "@jira/shared-ipc";
import { createLogger } from "@jira/shared-telemetry";
import { HashEmbeddingProvider, type EmbeddingProvider } from "./embedding";
import { blameLine, type BlameLine } from "./blame";
import { SymbolIndex, isSourceFile, scanSymbols, type SymbolEntry } from "./symbols";
import { VectorIndex } from "./vector";
import type { RepoManager } from "./manager";
import { resolveRepoFile, validateRepoRelativePath } from "./path-security";

const log = createLogger("source.index");
export interface LocateRequest {
  query: string;
  kind: "symbol" | "semantic";
  topK?: number;
  repos?: string[];
}
export interface Suspect {
  repoId: string;
  file: string;
  line: number;
  symbol?: string;
  score: number;
  hitBy: "symbol" | "semantic";
  evidence: string;
}
export interface IndexBudgets {
  vectorFileThreshold: number;
  maxFiles: number;
  maxFileBytes: number;
  maxSourceBytes: number;
  maxMemoryBytes: number;
  maxSymbols: number;
  maxVectorDocuments: number;
  maxVectorTextBytes: number;
  maxStoreBytes: number;
  batchSize: number;
  warnBuildMs: number;
  symbolLatencyMs: number;
  semanticLatencyMs: number;
}
export const DEFAULT_INDEX_BUDGETS: Readonly<IndexBudgets> = Object.freeze({
  vectorFileThreshold: 200_000,
  maxFiles: 1_000_000,
  maxFileBytes: 2 * 1024 * 1024,
  maxSourceBytes: 256 * 1024 * 1024,
  maxMemoryBytes: 1024 * 1024 * 1024,
  maxSymbols: 500_000,
  maxVectorDocuments: 100_000,
  maxVectorTextBytes: 64 * 1024 * 1024,
  maxStoreBytes: 256 * 1024 * 1024,
  batchSize: 64,
  warnBuildMs: 10 * 60 * 1000,
  symbolLatencyMs: 50,
  semanticLatencyMs: 500,
});
export interface IndexStatus {
  repoId: string;
  sourceIdentity: string;
  mode: "local" | "cache" | "shallow";
  head: string | null;
  builtAt: string;
  symbols: number;
  vectors: number;
  files: number;
  sourceBytes: number;
  changedFiles: number;
  removedFiles: number;
  symbolOnly: boolean;
  warnings: string[];
}
/** Aggregate-only result for clearing one repository's rebuildable index data. */
export interface IndexClearResult {
  repoId: string;
  cleared: boolean;
  symbols: number;
  vectors: number;
  files: number;
  sourceBytes: number;
}
export interface IndexExpectedGeneration {
  sourceIdentity: string;
  generationToken: string;
  /** Required for a lifecycle clear whose durable result must survive adapter/runtime crashes. */
  idempotencyKey?: string;
}
interface IndexClearTombstone {
  schemaVersion: 1;
  idempotencyKey: string;
  repoId: string;
  sourceIdentity: string;
  generationToken: string;
  result: IndexClearResult;
}
interface RepoGeneration extends IndexStatus {
  fingerprints: Array<{ file: string; hash: string }>;
}
interface Generation {
  symbols: SymbolIndex;
  vectors: VectorIndex;
  repos: Map<string, RepoGeneration>;
}
export interface SourceIndexServiceOptions {
  manager: RepoManager;
  embedding?: EmbeddingProvider;
  indexRoot?: string;
  budgets?: Partial<IndexBudgets>;
  onWarning?: (repoId: string, warning: string) => void;
}
export interface BuildOptions {
  allowLargeVectors?: boolean;
  signal?: AbortSignal;
}

export class SourceIndexService {
  private generation: Generation;
  private readonly budgets: IndexBudgets;
  private readonly storeFile?: string;
  private tail: Promise<unknown> = Promise.resolve();
  private needsRebuild = false;
  private durableSources = new Map<string, string>();
  private clearTombstones = new Map<string, IndexClearTombstone>();
  private readonly pending = new Map<string, Promise<IndexStatus>>();
  private readonly pendingClears = new Map<string, Promise<IndexClearResult>>();

  constructor(private readonly options: SourceIndexServiceOptions) {
    this.budgets = { ...DEFAULT_INDEX_BUDGETS, ...options.budgets };
    for (const value of Object.values(this.budgets)) {
      if (!Number.isSafeInteger(value) || value < 1)
        throw new TypedError("E_VALIDATION", "索引预算必须是正整数");
    }
    this.storeFile = options.indexRoot ? path.join(options.indexRoot, "index.json") : undefined;
    this.generation = {
      symbols: new SymbolIndex(),
      vectors: new VectorIndex(options.embedding ?? new HashEmbeddingProvider()),
      repos: new Map(),
    };
    this.restore();
    this.reconcile();
  }

  /** Serialize publications across repos; coalesce duplicate builds for one repo. */
  build(repoId: string, options: BuildOptions = {}): Promise<IndexStatus> {
    const clearing = this.pendingClear(repoId);
    if (clearing) {
      // A requested build is recovery work as well as publication work. Do not lose it merely
      // because an earlier clear failed its fail-closed or persistence checks.
      return clearing.then(
        () => this.build(repoId, options),
        () => this.build(repoId, options),
      );
    }
    const existing = this.pending.get(repoId);
    if (existing) return existing;
    const work = this.tail.then(async () => {
      this.options.manager.sourceIdentity(repoId); // Reject unknown targets before changing durable state.
      if (this.needsRebuild) {
        await this.rebuildAll(options, repoId);
        const status = this.status(repoId);
        if (!status) throw new TypedError("E_NOT_FOUND", "仓库没有可读索引: " + repoId);
        return status;
      }
      return this.buildGeneration(repoId, options);
    });
    this.pending.set(repoId, work);
    this.tail = work.catch(() => undefined);
    void work
      .finally(() => {
        if (this.pending.get(repoId) === work) this.pending.delete(repoId);
      })
      .catch(() => undefined);
    return work;
  }

  status(repoId: string): IndexStatus | null {
    const entry = this.generation.repos.get(repoId);
    if (!entry || !this.isCurrent(entry)) return null;
    const { fingerprints, ...status } = entry;
    void fingerprints; // Internal content hashes are not part of the public status DTO.
    return { ...status, warnings: [...status.warnings] };
  }

  /**
   * Remove only one configured repository from the shared durable snapshot.
   * This never touches repository configuration, local source files, or clone storage.
   */
  expectedGeneration(repoId: string): IndexExpectedGeneration | null {
    const current = this.generation.repos.get(repoId);
    if (!current || !this.isCurrent(current)) return null;
    return {
      sourceIdentity: current.sourceIdentity,
      generationToken: this.generationToken(current),
    };
  }

  clear(repoId: string, expected?: IndexExpectedGeneration): Promise<IndexClearResult> {
    if (expected?.idempotencyKey !== undefined && expected.idempotencyKey.length === 0) {
      return Promise.reject(new TypedError("E_VALIDATION", "索引清理幂等键不能为空"));
    }
    const pendingKey = this.clearKey(repoId, expected);
    const existing = this.pendingClears.get(pendingKey);
    if (existing) return existing;
    const work = this.tail.then(() => {
      if (this.needsRebuild) {
        throw new TypedError("E_TASK_STATE", "索引快照需要安全重建后才能清理");
      }
      const tombstoneKey = expected?.idempotencyKey
        ? this.clearTombstoneKey(repoId, { ...expected, idempotencyKey: expected.idempotencyKey })
        : undefined;
      const tombstone = tombstoneKey ? this.clearTombstones.get(tombstoneKey) : undefined;
      if (tombstone) return { ...tombstone.result };
      if (
        expected?.idempotencyKey &&
        [...this.clearTombstones.values()].some(
          (entry) => entry.idempotencyKey === expected.idempotencyKey,
        )
      ) {
        throw new TypedError("E_TASK_STATE", "索引清理幂等键属于不同代次");
      }
      const sourceIdentity = this.options.manager.sourceIdentity(repoId);
      const current = this.generation.repos.get(repoId);
      if (!current) {
        if (expected) throw new TypedError("E_TASK_STATE", "索引代次已变化，请刷新后重试清理");
        return { repoId, cleared: false, symbols: 0, vectors: 0, files: 0, sourceBytes: 0 };
      }
      if (current.sourceIdentity !== sourceIdentity) {
        throw new TypedError("E_TASK_STATE", "仓库配置已变化，请刷新后重试清理");
      }
      if (
        expected &&
        (expected.sourceIdentity !== current.sourceIdentity ||
          expected.generationToken !== this.generationToken(current))
      ) {
        throw new TypedError("E_TASK_STATE", "索引代次已变化，请刷新后重试清理");
      }
      const result: IndexClearResult = {
        repoId,
        cleared: true,
        symbols: current.symbols,
        vectors: current.vectors,
        files: current.files,
        sourceBytes: current.sourceBytes,
      };
      const vectors = this.generation.vectors.fork();
      const snapshot = vectors.exportSnapshot();
      snapshot.docs = snapshot.docs.filter((doc) => doc.repoId !== repoId);
      if (!vectors.loadSnapshot(snapshot))
        throw new TypedError("E_VALIDATION", "无法清理仓库索引快照");
      const repos = new Map(this.generation.repos);
      repos.delete(repoId);
      const next: Generation = {
        symbols: new SymbolIndex(
          this.generation.symbols.entries().filter((entry) => entry.repoId !== repoId),
        ),
        vectors,
        repos,
      };
      const clearTombstones = new Map(this.clearTombstones);
      if (tombstoneKey && expected?.idempotencyKey) {
        clearTombstones.set(tombstoneKey, {
          schemaVersion: 1,
          idempotencyKey: expected.idempotencyKey,
          repoId,
          sourceIdentity: expected.sourceIdentity,
          generationToken: expected.generationToken,
          result,
        });
      }
      this.persist(
        next,
        () => this.checkHardBudget(),
        () => undefined,
        [...next.repos.values()].reduce((sum, repo) => sum + repo.sourceBytes, 0),
        false,
        clearTombstones,
      );
      this.generation = next;
      this.clearTombstones = clearTombstones;
      return result;
    });
    this.pendingClears.set(pendingKey, work);
    this.tail = work.catch(() => undefined);
    void work
      .finally(() => {
        if (this.pendingClears.get(pendingKey) === work) this.pendingClears.delete(pendingKey);
      })
      .catch(() => undefined);
    return work;
  }

  /** Reconcile config removals durably, not merely filter their search results. */
  private pendingClear(repoId: string): Promise<IndexClearResult> | undefined {
    const prefix = `${repoId}\0`;
    for (const [key, work] of this.pendingClears) if (key.startsWith(prefix)) return work;
    return undefined;
  }

  private clearKey(repoId: string, expected?: IndexExpectedGeneration): string {
    return expected
      ? `${repoId}\0guarded\0${expected.sourceIdentity}\0${expected.generationToken}\0${expected.idempotencyKey ?? ""}`
      : `${repoId}\0direct`;
  }

  private clearTombstoneKey(
    repoId: string,
    expected: IndexExpectedGeneration & { idempotencyKey: string },
  ): string {
    return `${expected.idempotencyKey}\0${repoId}\0${expected.sourceIdentity}\0${expected.generationToken}`;
  }

  private generationToken(entry: RepoGeneration): string {
    return createHash("sha256")
      .update(
        JSON.stringify({
          repoId: entry.repoId,
          sourceIdentity: entry.sourceIdentity,
          mode: entry.mode,
          head: entry.head,
          builtAt: entry.builtAt,
          symbols: entry.symbols,
          vectors: entry.vectors,
          files: entry.files,
          sourceBytes: entry.sourceBytes,
          changedFiles: entry.changedFiles,
          removedFiles: entry.removedFiles,
          symbolOnly: entry.symbolOnly,
          warnings: entry.warnings,
          fingerprints: entry.fingerprints,
        }),
      )
      .digest("hex");
  }

  reconcile(): void {
    const removedDurable = [...this.durableSources].some(([id, identity]) => {
      try {
        return this.options.manager.sourceIdentity(id) !== identity;
      } catch {
        return true;
      }
    });
    if (this.needsRebuild && removedDurable) {
      // Incompatible vectors cannot be pruned as trusted documents. Invalidate their
      // entire cache durably, retaining a rebuild marker for the remaining sources.
      const empty: Generation = {
        symbols: new SymbolIndex(),
        vectors: new VectorIndex(this.options.embedding ?? new HashEmbeddingProvider()),
        repos: new Map(),
      };
      this.persist(
        empty,
        () => this.checkHardBudget(),
        () => undefined,
        0,
        true,
      );
      this.generation = empty;
      return;
    }
    const kept = [...this.generation.repos.values()].filter((repo) => this.sameSource(repo));
    if (kept.length === this.generation.repos.size) return;
    const ids = new Set(kept.map((repo) => repo.repoId));
    const vectors = this.generation.vectors.fork();
    const snapshot = vectors.exportSnapshot();
    snapshot.docs = snapshot.docs.filter((doc) => ids.has(doc.repoId));
    if (!vectors.loadSnapshot(snapshot)) throw new TypedError("E_VALIDATION", "无法协调索引快照");
    const next: Generation = {
      symbols: new SymbolIndex(
        this.generation.symbols.entries().filter((entry) => ids.has(entry.repoId)),
      ),
      vectors,
      repos: new Map(kept.map((repo) => [repo.repoId, repo])),
    };
    this.persist(
      next,
      () => this.checkHardBudget(),
      () => undefined,
      0,
    );
    this.generation = next;
  }

  private checkHardBudget(signal?: AbortSignal): void {
    if (signal?.aborted) throw new TypedError("E_ABORTED", "源码索引构建已取消");
    if (process.memoryUsage().rss > this.budgets.maxMemoryBytes)
      throw new TypedError(
        "E_VALIDATION",
        "源码索引内存预算超限，保留旧索引；请缩小范围或分批构建",
      );
  }

  /** Compatibility migration is a transaction over ALL repositories, not a prefix of them. */
  private async rebuildAll(options: BuildOptions = {}, requiredRepoId?: string): Promise<void> {
    if (!this.needsRebuild) return;
    const check = (): void => this.checkHardBudget(options.signal);
    check();
    const staging = new SourceIndexService({
      manager: this.options.manager,
      embedding: this.options.embedding,
      budgets: this.budgets,
    });
    const identities = new Map(
      this.options.manager.ids().map((id) => [id, this.options.manager.sourceIdentity(id)]),
    );
    for (const id of identities.keys()) {
      await staging.build(id, {
        signal: options.signal,
        allowLargeVectors: id === requiredRepoId ? options.allowLargeVectors : undefined,
      });
    }
    if (
      this.options.manager.ids().length !== identities.size ||
      [...identities].some(([id, identity]) => {
        try {
          return this.options.manager.sourceIdentity(id) !== identity;
        } catch {
          return true;
        }
      })
    )
      throw new TypedError("E_TASK_STATE", "仓库配置在构建期间改变");
    for (const record of staging.generation.repos.values()) {
      check();
      const status = this.options.manager.status(record.repoId);
      if (status.head !== record.head)
        throw new TypedError("E_TASK_STATE", "源码快照在构建期间改变");
      if (status.mode === "local") await this.verifyWorkingTree(record, check);
    }
    // Revalidate after the awaited file pass as configuration can change during it.
    if (
      this.options.manager.ids().length !== identities.size ||
      [...identities].some(([id, identity]) => {
        try {
          return this.options.manager.sourceIdentity(id) !== identity;
        } catch {
          return true;
        }
      }) ||
      [...staging.generation.repos.values()].some(
        (record) => this.options.manager.status(record.repoId).head !== record.head,
      )
    ) {
      throw new TypedError("E_TASK_STATE", "源码配置或快照在构建期间改变");
    }
    const next = staging.generation;
    this.persist(
      next,
      check,
      (message) => {
        for (const record of next.repos.values())
          if (!record.warnings.includes(message)) record.warnings.push(message);
      },
      [...next.repos.values()].reduce((sum, repo) => sum + repo.sourceBytes, 0),
    );
    this.generation = next;
    this.needsRebuild = false;
  }

  private async verifyWorkingTree(record: RepoGeneration, check: () => void): Promise<void> {
    const status = this.options.manager.status(record.repoId);
    const remaining = new Map(record.fingerprints.map((entry) => [entry.file, entry.hash]));
    let files = 0;
    for await (const file of this.walk(status.path)) {
      check();
      files++;
      if (files > this.budgets.maxFiles)
        throw new TypedError("E_VALIDATION", "源码索引文件数预算超限");
      if (!isSourceFile(file)) continue;
      const content = await this.options.manager.readFile(
        record.repoId,
        file,
        undefined,
        this.budgets.maxFileBytes,
      );
      const hash = createHash("sha256").update(content).digest("hex");
      if (remaining.get(file) !== hash)
        throw new TypedError("E_TASK_STATE", "本地源码在构建期间改变，请重新构建");
      remaining.delete(file);
    }
    if (remaining.size || files !== record.files)
      throw new TypedError("E_TASK_STATE", "本地源码文件集在构建期间改变，请重新构建");
  }

  private sameSource(entry: RepoGeneration): boolean {
    try {
      return this.options.manager.sourceIdentity(entry.repoId) === entry.sourceIdentity;
    } catch {
      return false;
    }
  }

  private isCurrent(entry: RepoGeneration): boolean {
    if (!this.sameSource(entry)) return false;
    if (entry.mode === "local") return true;
    const status = this.options.manager.status(entry.repoId);
    return status.head !== null && status.head === entry.head;
  }

  private async buildGeneration(repoId: string, buildOptions: BuildOptions): Promise<IndexStatus> {
    const start = performance.now();
    const warnings: string[] = [];
    const warn = (message: string): void => {
      if (warnings.includes(message)) return;
      warnings.push(message);
      log.warn({ repoId, warning: message }, "index budget warning");
      try {
        this.options.onWarning?.(repoId, message);
      } catch {
        /* Observer cannot affect publication. */
      }
    };
    const checkBudget = (): void => {
      this.checkHardBudget(buildOptions.signal);
      if (performance.now() - start > this.budgets.warnBuildMs)
        warn("构建超过时长预算，后台继续；检索使用旧索引");
    };
    checkBudget();
    const status = this.options.manager.status(repoId);
    if (status.mode !== "local" && !status.head)
      throw new TypedError("E_NOT_FOUND", "远程仓库没有可读快照，请先同步");
    const previous = this.generation.repos.get(repoId);
    const compatible = previous?.sourceIdentity === status.sourceIdentity ? previous : undefined;
    const hashes = new Map(compatible?.fingerprints.map((entry) => [entry.file, entry.hash]));
    const priorEntries = new Map<string, SymbolEntry[]>();
    if (compatible)
      for (const entry of this.generation.symbols.entries(repoId)) {
        const list = priorEntries.get(entry.file) ?? [];
        list.push(entry);
        priorEntries.set(entry.file, list);
      }
    const contents = new Map<string, string>();
    const fingerprints: RepoGeneration["fingerprints"] = [];
    const entries: SymbolEntry[] = [];
    let files = 0;
    let sourceBytes = 0;
    let changedFiles = 0;
    const candidates =
      status.mode === "local"
        ? this.walk(status.path)
        : await this.options.manager.listFiles(repoId, status.head!);
    for await (const file of candidates) {
      checkBudget();
      files++;
      if (files > this.budgets.maxFiles)
        throw new TypedError("E_VALIDATION", "源码索引文件数预算超限");
      if (!isSourceFile(file)) continue;
      const safeFile = validateRepoRelativePath(file);
      // Manager rechecks symlinks and enforces per-file read limits, including remote blobs.
      const content = await this.options.manager.readFile(
        repoId,
        safeFile,
        status.mode === "local" ? undefined : status.head!,
        this.budgets.maxFileBytes,
      );
      sourceBytes += Buffer.byteLength(content);
      if (sourceBytes > this.budgets.maxSourceBytes)
        throw new TypedError("E_VALIDATION", "源码索引正文预算超限，请缩小索引范围");
      const hash = createHash("sha256").update(content).digest("hex");
      fingerprints.push({ file: safeFile, hash });
      contents.set(safeFile, content);
      if (hashes.get(safeFile) === hash) entries.push(...(priorEntries.get(safeFile) ?? []));
      else {
        changedFiles++;
        entries.push(...scanSymbols(repoId, safeFile, content));
      }
      if (entries.length > this.budgets.maxSymbols)
        throw new TypedError("E_VALIDATION", "源码符号数预算超限");
    }
    checkBudget();
    const symbolOnly =
      files > this.budgets.vectorFileThreshold && buildOptions.allowLargeVectors !== true;
    if (symbolOnly) warn("超大仓默认仅建符号索引；向量索引需显式确认");
    const currentFiles = new Set(fingerprints.map((entry) => entry.file));
    const removedFiles = [...hashes.keys()].filter((file) => !currentFiles.has(file)).length;
    const vectors = this.generation.vectors.fork();
    const vectorCount = await vectors.build(
      repoId,
      symbolOnly ? [] : entries,
      (file) => contents.get(file) ?? null,
      {
        maxDocuments: this.budgets.maxVectorDocuments,
        maxTotalTextBytes: this.budgets.maxVectorTextBytes,
        batchSize: this.budgets.batchSize,
        checkBudget,
        signal: buildOptions.signal,
      },
    );
    contents.clear();
    checkBudget();
    // Configuration changes or HEAD advancement during the build cannot publish mismatched provenance.
    const latest = this.options.manager.status(repoId);
    if (latest.sourceIdentity !== status.sourceIdentity || latest.head !== status.head)
      throw new TypedError("E_TASK_STATE", "源码快照在构建期间改变，请重新构建");

    const record: RepoGeneration = {
      repoId,
      sourceIdentity: status.sourceIdentity,
      mode: status.mode,
      head: status.head,
      builtAt: new Date().toISOString(),
      symbols: entries.length,
      vectors: vectorCount,
      files,
      sourceBytes,
      changedFiles,
      removedFiles,
      symbolOnly,
      warnings,
      fingerprints,
    };
    if (status.mode === "local") await this.verifyWorkingTree(record, checkBudget);
    const finalStatus = this.options.manager.status(repoId);
    if (finalStatus.sourceIdentity !== status.sourceIdentity || finalStatus.head !== status.head)
      throw new TypedError("E_TASK_STATE", "源码快照在构建期间改变，请重新构建");
    const repos = new Map(this.generation.repos);
    repos.set(repoId, record);
    for (const [id, repo] of repos) if (!this.sameSource(repo)) repos.delete(id);
    const ids = new Set(repos.keys());
    const symbols = new SymbolIndex(
      this.generation.symbols
        .entries()
        .filter((entry) => ids.has(entry.repoId) && entry.repoId !== repoId),
    );
    symbols.replace(repoId, entries);
    const vectorSnapshot = vectors.exportSnapshot();
    vectorSnapshot.docs = vectorSnapshot.docs.filter((doc) => ids.has(doc.repoId));
    if (!vectors.loadSnapshot(vectorSnapshot))
      throw new TypedError("E_VALIDATION", "无法发布索引快照");
    const next = { symbols, vectors, repos };
    this.persist(next, checkBudget, warn, sourceBytes);
    this.generation = next; // No await between successful durable write and in-memory swap.
    return this.status(repoId)!;
  }

  private async *walk(root: string, relative = "", depth = 0): AsyncGenerator<string> {
    if (depth > 64) throw new TypedError("E_VALIDATION", "源码目录深度预算超限");
    const dir = await fs.promises.opendir(path.join(root, relative));
    for await (const entry of dir) {
      if (entry.isSymbolicLink()) continue;
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (![".git", "node_modules", "dist"].includes(entry.name))
          yield* this.walk(root, file, depth + 1);
      } else if (entry.isFile()) yield file;
    }
  }

  private persist(
    next: Generation,
    checkBudget: () => void,
    warn: (message: string) => void,
    sourceBytes: number,
    rebuildRequired = false,
    clearTombstones = this.clearTombstones,
  ): void {
    if (!this.storeFile) return;
    const snapshot = {
      format: 1,
      rebuildRequired,
      repos: [...next.repos.values()],
      symbols: next.symbols.entries(),
      vectors: next.vectors.exportSnapshot(),
      clearTombstones: [...clearTombstones.values()],
    };
    let text = JSON.stringify(snapshot);
    checkBudget();
    if (Buffer.byteLength(text) > this.budgets.maxStoreBytes)
      throw new TypedError("E_VALIDATION", "源码索引磁盘预算超限");
    if (
      sourceBytes > 0 &&
      Buffer.byteLength(text) >
        [...next.repos.values()].reduce((sum, repo) => sum + repo.sourceBytes, 0) * 0.3
    ) {
      warn("索引磁盘体积超过源码 30%，建议缩小范围或清理");
      text = JSON.stringify(snapshot);
    }
    if (Buffer.byteLength(text) > this.budgets.maxStoreBytes)
      throw new TypedError("E_VALIDATION", "源码索引磁盘预算超限");
    fs.mkdirSync(path.dirname(this.storeFile), { recursive: true });
    const temp = `${this.storeFile}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      checkBudget();
      fs.renameSync(temp, this.storeFile);
      this.durableSources = new Map([...next.repos].map(([id, repo]) => [id, repo.sourceIdentity]));
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  private restore(): void {
    if (!this.storeFile || !fs.existsSync(this.storeFile)) return;
    this.needsRebuild = true;
    try {
      if (fs.statSync(this.storeFile).size > this.budgets.maxStoreBytes) return;
      const value = JSON.parse(fs.readFileSync(this.storeFile, "utf8")) as Record<string, unknown>;
      if (value.format !== 1 || !Array.isArray(value.repos) || !Array.isArray(value.symbols))
        return;
      const repos = new Map<string, RepoGeneration>();
      for (const raw of value.repos) {
        if (!validRepo(raw) || repos.has(raw.repoId)) return;
        repos.set(raw.repoId, raw);
      }
      this.durableSources = new Map([...repos].map(([id, repo]) => [id, repo.sourceIdentity]));
      const clearTombstones = new Map<string, IndexClearTombstone>();
      if (value.clearTombstones !== undefined) {
        if (!Array.isArray(value.clearTombstones)) return;
        for (const raw of value.clearTombstones) {
          if (!validClearTombstone(raw)) return;
          const key = this.clearTombstoneKey(raw.repoId, raw);
          if (clearTombstones.has(key)) return;
          clearTombstones.set(key, raw);
        }
      }
      this.clearTombstones = clearTombstones;
      if (value.rebuildRequired === true) return;
      const knownFiles = new Map(
        [...repos].map(([id, repo]) => [id, new Set(repo.fingerprints.map((f) => f.file))]),
      );
      const symbolCounts = new Map<string, number>();
      const vectorCounts = new Map<string, number>();
      const symbols: SymbolEntry[] = [];
      for (const raw of value.symbols) {
        if (!validSymbol(raw) || !knownFiles.get(raw.repoId)?.has(raw.file)) return;
        symbols.push(raw);
        symbolCounts.set(raw.repoId, (symbolCounts.get(raw.repoId) ?? 0) + 1);
      }
      const vectors = this.generation.vectors.fork();
      if (!vectors.loadSnapshot(value.vectors)) return;
      for (const doc of vectors.exportSnapshot().docs) {
        if (!knownFiles.get(doc.repoId)?.has(doc.file)) return;
        vectorCounts.set(doc.repoId, (vectorCounts.get(doc.repoId) ?? 0) + 1);
      }
      for (const repo of repos.values()) {
        if (
          (symbolCounts.get(repo.repoId) ?? 0) !== repo.symbols ||
          (vectorCounts.get(repo.repoId) ?? 0) !== repo.vectors
        )
          return;
      }
      this.generation = { symbols: new SymbolIndex(symbols), vectors, repos };
      this.needsRebuild = false;
    } catch {
      log.warn({}, "索引损坏或不兼容，等待安全重建");
    }
  }

  async locate(req: LocateRequest): Promise<Suspect[]> {
    if (
      !req ||
      typeof req.query !== "string" ||
      !["symbol", "semantic"].includes(req.kind) ||
      (req.repos !== undefined &&
        (!Array.isArray(req.repos) || req.repos.some((id) => typeof id !== "string")))
    )
      throw new TypedError("E_VALIDATION", "无效索引查询");
    const topK = req.topK ?? 20;
    if (!Number.isSafeInteger(topK) || topK < 1 || topK > 1000)
      throw new TypedError("E_VALIDATION", "topK 必须在 1 到 1000 之间");
    if (this.needsRebuild) {
      // Share the publication queue with normal builds; an error leaves old file bytes untouched.
      const migration = this.tail.then(() => this.rebuildAll());
      this.tail = migration.catch(() => undefined);
      await migration;
    }
    const generation = this.generation;
    const repos = [...generation.repos.values()]
      .filter((entry) => this.isCurrent(entry) && (!req.repos || req.repos.includes(entry.repoId)))
      .map((entry) => entry.repoId);
    const symbolHits = (): Suspect[] =>
      generation.symbols
        .find({ symbol: req.query }, repos, topK)
        .map((e) => ({
          repoId: e.repoId,
          file: e.file,
          line: e.line,
          symbol: e.symbol,
          score: 1,
          hitBy: "symbol",
          evidence: e.signature,
        }));
    const start = performance.now();
    if (req.kind === "symbol") {
      const hits = symbolHits();
      if (performance.now() - start > this.budgets.symbolLatencyMs)
        log.warn({}, "symbol locate latency budget exceeded");
      return hits;
    }
    if (!repos.length) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      const hits = await Promise.race([
        generation.vectors.search(req.query, topK, repos, { signal: controller.signal }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            resolve(null);
            controller.abort();
          }, this.budgets.semanticLatencyMs);
        }),
      ]);
      if (hits === null) {
        log.warn({}, "semantic locate latency budget exceeded; symbol fallback");
        return symbolHits();
      }
      return hits.map((h) => ({
        repoId: h.doc.repoId,
        file: h.doc.file,
        line: h.doc.line,
        score: Number(h.score.toFixed(3)),
        hitBy: "semantic",
        evidence: h.doc.text.slice(0, 120),
      }));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async blame(repoId: string, file: string, line: number): Promise<BlameLine> {
    const safeFile = validateRepoRelativePath(file);
    const status = this.options.manager.status(repoId);
    if (status.mode === "local") resolveRepoFile(status.path, safeFile);
    if (status.mode !== "local" && !status.head)
      throw new TypedError("E_NOT_FOUND", "远程仓库没有可读快照");
    const indexed = this.generation.repos.get(repoId);
    const indexedHead = indexed && this.sameSource(indexed) ? indexed.head : status.head;
    return blameLine(
      status.path,
      safeFile,
      line,
      status.mode === "local" ? undefined : indexedHead!,
    );
  }
}

function validSymbol(value: unknown): value is SymbolEntry {
  if (!value || typeof value !== "object") return false;
  const v = value as SymbolEntry;
  if (
    typeof v.repoId !== "string" ||
    typeof v.file !== "string" ||
    !Number.isSafeInteger(v.line) ||
    v.line < 1 ||
    typeof v.symbol !== "string" ||
    typeof v.kind !== "string" ||
    typeof v.signature !== "string"
  )
    return false;
  return validateRepoRelativePath(v.file) === v.file;
}
function validRepo(value: unknown): value is RepoGeneration {
  if (!value || typeof value !== "object") return false;
  const v = value as RepoGeneration;
  if (
    typeof v.repoId !== "string" ||
    typeof v.sourceIdentity !== "string" ||
    !/^[a-f0-9]{64}$/.test(v.sourceIdentity) ||
    typeof v.builtAt !== "string" ||
    !Number.isFinite(Date.parse(v.builtAt)) ||
    (v.head !== null &&
      (typeof v.head !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.head))) ||
    !["local", "cache", "shallow"].includes(v.mode) ||
    typeof v.symbolOnly !== "boolean" ||
    !Array.isArray(v.warnings) ||
    v.warnings.some((w) => typeof w !== "string") ||
    !Array.isArray(v.fingerprints)
  )
    return false;
  if (
    [v.symbols, v.vectors, v.files, v.sourceBytes, v.changedFiles, v.removedFiles].some(
      (n) => !Number.isSafeInteger(n) || n < 0,
    )
  )
    return false;
  const files = new Set<string>();
  for (const f of v.fingerprints) {
    if (
      !f ||
      typeof f.file !== "string" ||
      validateRepoRelativePath(f.file) !== f.file ||
      typeof f.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(f.hash) ||
      files.has(f.file)
    )
      return false;
    files.add(f.file);
  }
  return true;
}

function validClearTombstone(value: unknown): value is IndexClearTombstone {
  if (!value || typeof value !== "object") return false;
  const v = value as IndexClearTombstone;
  if (
    v.schemaVersion !== 1 ||
    typeof v.idempotencyKey !== "string" ||
    v.idempotencyKey.length === 0 ||
    typeof v.repoId !== "string" ||
    typeof v.sourceIdentity !== "string" ||
    !/^[a-f0-9]{64}$/.test(v.sourceIdentity) ||
    typeof v.generationToken !== "string" ||
    !/^[a-f0-9]{64}$/.test(v.generationToken) ||
    !v.result ||
    typeof v.result !== "object" ||
    v.result.repoId !== v.repoId ||
    v.result.cleared !== true
  )
    return false;
  return [v.result.symbols, v.result.vectors, v.result.files, v.result.sourceBytes].every(
    (count) => Number.isSafeInteger(count) && count >= 0,
  );
}
