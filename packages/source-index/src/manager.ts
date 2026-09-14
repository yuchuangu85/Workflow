// RepoManager：本地工作树 + 远程固定 commit 快照。
import { createHash, randomUUID } from "node:crypto";
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";
import { createLogger } from "@jira/shared-telemetry";
import type { RepositoryConfig } from "@jira/core-config";
import { execGit, execGitRaw, execGitSync, validateGitRef } from "./git";
import type { RepoStatus } from "./types";
import { resolveRepoFile, validateRepoRelativePath } from "./path-security";

const log = createLogger("source.repo");
const SNAPSHOT_VERSION = 1;
const OVERSIZED_SOURCE_MESSAGE = "源码文件超过读取预算";
const MAX_METADATA_BYTES = 1024 * 1024;

interface SnapshotMetadata {
  version: typeof SNAPSHOT_VERSION;
  sourceIdentity: string;
  head: string;
  lastSuccessAt: string;
  lag: number;
  staleReason: string | null;
  staleSince: string | null;
}

interface ActiveSync {
  sourceIdentity: string;
  promise: Promise<RepoStatus>;
}

export interface RepoManagerOptions {
  reposRoot: string;
}

export class RepoManager {
  private readonly repos = new Map<string, RepositoryConfig>();
  private readonly activeSyncs = new Map<string, ActiveSync>();

  constructor(private readonly options: RepoManagerOptions) {
    fs.mkdirSync(options.reposRoot, { recursive: true });
  }

  // 配置 diff 生效（新增/更新/删除）。
  sync(configs: RepositoryConfig[]): void {
    const next = new Map<string, RepositoryConfig>();
    for (const repo of configs) {
      if (repo.enabled === false) continue;
      this.safeStorageId(repo.id);
      next.set(repo.id, this.snapshotConfig(repo));
    }
    this.repos.clear();
    for (const [id, cfg] of next) this.repos.set(id, cfg);
  }

  private snapshotConfig(cfg: RepositoryConfig): RepositoryConfig {
    const projects = cfg.projects ? [...cfg.projects] : undefined;
    if (projects) Object.freeze(projects);
    return Object.freeze({ ...cfg, projects }) as RepositoryConfig;
  }

  ids(): string[] {
    return [...this.repos.keys()];
  }

  sourceIdentity(id: string): string {
    return this.sourceIdentityFor(this.cfg(id));
  }

  private cfg(id: string): RepositoryConfig {
    const cfg = this.repos.get(id);
    if (!cfg) throw new TypedError("E_NOT_FOUND", "仓库未配置: " + id);
    return cfg;
  }

  private safeStorageId(id: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id === "." || id === "..") {
      throw new TypedError("E_VALIDATION", "仓库 id 只能包含字母、数字、点、下划线和连字符");
    }
    return id;
  }

  private cacheDir(id: string): string {
    return path.join(this.options.reposRoot, this.safeStorageId(id) + ".cache");
  }

  private workDir(id: string): string {
    return path.join(this.options.reposRoot, this.safeStorageId(id));
  }

  private metadataFile(id: string): string {
    return path.join(this.options.reposRoot, this.safeStorageId(id) + ".snapshot.json");
  }

  private normalizedBranch(cfg: RepositoryConfig): string {
    const configured = cfg.branch ?? "develop";
    const branch = configured.startsWith("refs/heads/") ? configured.slice("refs/heads/".length) : configured;
    try {
      return validateGitRef(branch);
    } catch {
      throw new TypedError("E_VALIDATION", "远程仓库 branch 无效: " + configured);
    }
  }

  private sourceIdentityFor(cfg: RepositoryConfig): string {
    const canonical = JSON.stringify({
      kind: cfg.kind,
      path: cfg.path ?? null,
      url: cfg.url ?? null,
      branch: cfg.branch ?? "develop",
      clone: cfg.clone ?? "none",
    });
    return createHash("sha256").update(canonical).digest("hex");
  }

  private readMetadata(id: string, sourceIdentity: string): SnapshotMetadata | null {
    try {
      const file = this.metadataFile(id);
      const fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!fileStat?.isFile() || fileStat.isSymbolicLink() || fileStat.size > MAX_METADATA_BYTES) {
        return null;
      }
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let text: string;
      try {
        const openedStat = fs.fstatSync(fd);
        if (!openedStat.isFile() || openedStat.size > MAX_METADATA_BYTES) return null;
        text = fs.readFileSync(fd, "utf8");
        if (Buffer.byteLength(text) > MAX_METADATA_BYTES) return null;
      } finally {
        fs.closeSync(fd);
      }
      const parsed = JSON.parse(text) as Partial<SnapshotMetadata>;
      if (
        parsed.version !== SNAPSHOT_VERSION ||
        typeof parsed.sourceIdentity !== "string" ||
        !/^[a-f0-9]{64}$/.test(parsed.sourceIdentity) ||
        parsed.sourceIdentity !== sourceIdentity ||
        typeof parsed.head !== "string" ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parsed.head) ||
        typeof parsed.lastSuccessAt !== "string" ||
        !Number.isFinite(Date.parse(parsed.lastSuccessAt)) ||
        typeof parsed.lag !== "number" ||
        !Number.isSafeInteger(parsed.lag) ||
        parsed.lag < 0 ||
        (parsed.staleReason !== null &&
          (typeof parsed.staleReason !== "string" || parsed.staleReason.length > 1024)) ||
        (parsed.staleSince !== null &&
          (typeof parsed.staleSince !== "string" || !Number.isFinite(Date.parse(parsed.staleSince))))
      ) {
        return null;
      }
      return parsed as SnapshotMetadata;
    } catch {
      return null;
    }
  }

  private writeMetadata(id: string, metadata: SnapshotMetadata): void {
    const file = this.metadataFile(id);
    const temp = file + ".tmp-" + process.pid + "-" + Date.now();
    fs.writeFileSync(temp, JSON.stringify(metadata, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  private isGitRepository(dir: string): boolean {
    try {
      const marker = fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false });
      if (!marker?.isDirectory() || marker.isSymbolicLink()) return false;
      const root = fs.realpathSync(dir);
      const topLevel = fs.realpathSync(execGitSync(dir, ["rev-parse", "--show-toplevel"]));
      return topLevel === root;
    } catch {
      return false;
    }
  }

  private assertEmptyOrMissing(dir: string): void {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.readdirSync(dir).length > 0) {
      throw new TypedError("E_VALIDATION", "仓库缓存目录包含未知内容，拒绝覆盖: " + dir);
    }
  }

  private async cloneShallow(dir: string, url: string, branch: string): Promise<void> {
    this.assertEmptyOrMissing(dir);
    const temp = path.join(this.options.reposRoot, "." + path.basename(dir) + ".clone-" + randomUUID());
    try {
      await execGit(this.options.reposRoot, [
        "clone",
        "--depth",
        "1",
        "--single-branch",
        "--branch",
        branch,
        "--",
        url,
        path.basename(temp),
      ]);
      this.assertEmptyOrMissing(dir);
      if (fs.existsSync(dir)) fs.rmdirSync(dir);
      fs.renameSync(temp, dir);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }

  private async assertCleanShallow(dir: string): Promise<void> {
    if ((await execGit(dir, ["status", "--porcelain", "--untracked-files=normal"])) !== "") {
      throw new TypedError("E_TASK_STATE", "浅克隆工作树存在未提交修改，拒绝重置");
    }
  }

  private assertCurrentSource(id: string, sourceIdentity: string): void {
    try {
      if (this.sourceIdentity(id) === sourceIdentity) return;
    } catch {
      // Removed configurations are also identity changes.
    }
    throw new TypedError("E_TASK_STATE", "仓库配置在同步期间发生变化");
  }

  private sanitizeStaleReason(err: unknown, cfg: RepositoryConfig): string {
    let reason = err instanceof Error ? err.message : String(err);
    if (cfg.url) reason = reason.split(cfg.url).join("[configured remote]");
    reason = reason.replace(
      /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi,
      "$1[credentials]@",
    );
    return (reason.trim() || "远程同步失败").slice(0, 1024);
  }

  private async revParseCommit(dir: string, ref: string): Promise<string | null> {
    try {
      return await execGit(dir, ["rev-parse", "--verify", ref + "^{commit}"]);
    } catch {
      return null;
    }
  }

  private async configureOrigin(dir: string, url: string): Promise<void> {
    try {
      await execGit(dir, ["remote", "get-url", "origin"]);
      await execGit(dir, ["remote", "set-url", "origin", url]);
    } catch {
      await execGit(dir, ["remote", "add", "origin", url]);
    }
  }

  private async fetchRemote(
    id: string,
    cfg: RepositoryConfig,
  ): Promise<{ head: string; lag: number; dir: string }> {
    if (!cfg.url) throw new TypedError("E_VALIDATION", "远程仓库缺少 url: " + id);
    const branch = this.normalizedBranch(cfg);
    const refspec = "+refs/heads/" + branch + ":refs/remotes/origin/" + branch;

    if (cfg.clone === "shallow") {
      const dir = this.workDir(id);
      if (!this.isGitRepository(dir)) {
        await this.cloneShallow(dir, cfg.url, branch);
      } else {
        await this.assertCleanShallow(dir);
        await this.configureOrigin(dir, cfg.url);
        await execGit(dir, ["fetch", "--depth", "1", "origin", refspec]);
        await this.assertCleanShallow(dir);
        await execGit(dir, ["reset", "--hard", "refs/remotes/origin/" + branch]);
      }
      const head = await this.revParseCommit(dir, "HEAD");
      if (!head) throw new TypedError("E_NOT_FOUND", "远程同步后缺少可读 commit");
      return { head, lag: 0, dir };
    }

    const dir = this.cacheDir(id);
    if (!this.isGitRepository(dir)) {
      this.assertEmptyOrMissing(dir);
      fs.mkdirSync(dir, { recursive: true });
      await execGit(dir, ["init"]);
    }
    await this.configureOrigin(dir, cfg.url);
    await execGit(dir, ["fetch", "--depth", "1", "origin", refspec]);
    const head = await this.revParseCommit(dir, "refs/remotes/origin/" + branch);
    if (!head) throw new TypedError("E_NOT_FOUND", "远程同步后缺少可读 commit");
    await execGit(dir, ["update-ref", "refs/mx/last", head]);
    return { head, lag: 0, dir };
  }

  private async snapshotReadable(dir: string, head: string): Promise<boolean> {
    try {
      const resolved = await this.revParseCommit(dir, head);
      if (resolved !== head) return false;
      await execGit(dir, ["fsck", "--full", "--no-dangling", "--no-reflogs", head]);
      await execGitRaw(dir, ["ls-tree", "-rz", "--full-tree", head]);
      return true;
    } catch {
      return false;
    }
  }

  // 同步一次；同一来源 singleflight，不同来源按仓库 id 串行。
  syncOne(id: string): Promise<RepoStatus> {
    const cfg = this.cfg(id);
    if (cfg.kind === "local") return Promise.resolve(this.status(id));
    const sourceIdentity = this.sourceIdentityFor(cfg);
    const active = this.activeSyncs.get(id);
    if (active?.sourceIdentity === sourceIdentity) return active.promise;

    const run = (): Promise<RepoStatus> => this.syncRemoteOne(id, cfg, sourceIdentity);
    const promise = active ? active.promise.then(run, run) : run();
    const entry: ActiveSync = { sourceIdentity, promise };
    this.activeSyncs.set(id, entry);
    void promise.then(
      () => {
        if (this.activeSyncs.get(id) === entry) this.activeSyncs.delete(id);
      },
      () => {
        if (this.activeSyncs.get(id) === entry) this.activeSyncs.delete(id);
      },
    );
    return promise;
  }

  private async syncRemoteOne(
    id: string,
    cfg: RepositoryConfig,
    sourceIdentity: string,
  ): Promise<RepoStatus> {
    try {
      const { head, lag, dir } = await this.fetchRemote(id, cfg);
      if (!(await this.snapshotReadable(dir, head))) {
        throw new TypedError("E_NOT_FOUND", "远程同步结果不是完整可读快照");
      }
      this.assertCurrentSource(id, sourceIdentity);
      const now = new Date().toISOString();
      this.writeMetadata(id, {
        version: SNAPSHOT_VERSION,
        sourceIdentity,
        head,
        lastSuccessAt: now,
        lag,
        staleReason: null,
        staleSince: null,
      });
      return this.status(id);
    } catch (err) {
      this.assertCurrentSource(id, sourceIdentity);
      if (err instanceof TypedError && (err.code === "E_TASK_STATE" || err.code === "E_VALIDATION")) {
        throw err;
      }
      const reason = this.sanitizeStaleReason(err, cfg);
      const metadata = this.readMetadata(id, sourceIdentity);
      const dir = cfg.clone === "shallow" ? this.workDir(id) : this.cacheDir(id);
      if (!metadata || !(await this.snapshotReadable(dir, metadata.head))) throw err;
      const stale: SnapshotMetadata = {
        ...metadata,
        staleReason: reason,
        staleSince: metadata.staleSince ?? new Date().toISOString(),
      };
      this.writeMetadata(id, stale);
      log.warn({ id, reason, head: metadata.head }, "远程同步失败，使用已验证旧快照（stale）");
      return this.status(id);
    }
  }

  status(id: string): RepoStatus {
    const cfg = this.cfg(id);
    const branch = cfg.branch ?? "develop";
    const sourceIdentity = this.sourceIdentity(id);
    if (cfg.kind === "local") {
      let head: string | null = null;
      if (cfg.path) {
        try {
          head = execGitSync(cfg.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
        } catch {
          head = null;
        }
      }
      return {
        id,
        kind: "local",
        mode: "local",
        path: cfg.path ?? "",
        branch,
        head,
        lastFetchAt: null,
        lastSuccessAt: null,
        lastSuccessHead: null,
        stale: false,
        staleReason: null,
        staleSince: null,
        sourceIdentity,
        lag: null,
        enabled: true,
      };
    }

    const mode = cfg.clone === "shallow" ? "shallow" : "cache";
    const dir = mode === "shallow" ? this.workDir(id) : this.cacheDir(id);
    const metadata = this.readMetadata(id, sourceIdentity);
    let head: string | null = null;
    if (metadata) {
      try {
        const resolved = execGitSync(dir, ["rev-parse", "--verify", metadata.head + "^{commit}"]);
        if (resolved === metadata.head) head = resolved;
      } catch {
        head = null;
      }
    }
    return {
      id,
      kind: "remote",
      mode,
      path: dir,
      branch,
      head,
      lastFetchAt: metadata?.lastSuccessAt ?? null,
      lastSuccessAt: metadata?.lastSuccessAt ?? null,
      lastSuccessHead: metadata?.head ?? null,
      stale: metadata?.staleSince !== null && metadata?.staleSince !== undefined,
      staleReason: metadata?.staleReason ?? null,
      staleSince: metadata?.staleSince ?? null,
      sourceIdentity,
      lag: metadata?.lag ?? null,
      enabled: true,
    };
  }

  private validateMaxBytes(maxBytes: number | undefined): number | undefined {
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
      throw new TypedError("E_VALIDATION", "源码读取预算必须是正整数");
    }
    return maxBytes;
  }

  private oversized(): never {
    throw new TypedError("E_VALIDATION", OVERSIZED_SOURCE_MESSAGE);
  }

  // local 默认读取工作树（含 dirty）；远程默认读取 status.head 固定快照。
  async readFile(id: string, file: string, ref?: string, maxBytes?: number): Promise<string> {
    const cfg = this.cfg(id);
    const safeFile = validateRepoRelativePath(file);
    const budget = this.validateMaxBytes(maxBytes);
    if (cfg.kind === "local" && ref === undefined) {
      const full = resolveRepoFile(cfg.path ?? "", safeFile);
      const fd = fs.openSync(full, "r");
      try {
        if (budget === undefined) return fs.readFileSync(fd).toString("utf8");
        if (fs.fstatSync(fd).size > budget) this.oversized();
        const chunks: Buffer[] = [];
        let total = 0;
        while (total <= budget) {
          const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, budget + 1 - total));
          const read = fs.readSync(fd, chunk, 0, chunk.length, null);
          if (read === 0) break;
          total += read;
          if (total > budget) this.oversized();
          chunks.push(chunk.subarray(0, read));
        }
        return Buffer.concat(chunks, total).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    }

    const status = this.status(id);
    const target = ref === undefined ? status.head : this.safeRef(ref);
    if (!target) throw new TypedError("E_NOT_FOUND", "仓库没有可读固定快照: " + id);
    const dir = cfg.kind === "local" ? cfg.path ?? "" : status.path;
    const object = target + ":" + safeFile;
    try {
      if (budget !== undefined) {
        const sizeText = await execGit(dir, ["cat-file", "-s", object]);
        const size = Number(sizeText);
        if (!Number.isSafeInteger(size) || size > budget) this.oversized();
      }
      const content = await execGitRaw(dir, ["cat-file", "blob", object],
        budget === undefined ? undefined : { maxBuffer: budget });
      if (budget !== undefined && Buffer.byteLength(content) > budget) this.oversized();
      return content;
    } catch (err) {
      if (err instanceof TypedError) throw err;
      if (budget !== undefined && err instanceof Error && err.message.includes("maxBuffer")) {
        this.oversized();
      }
      throw new TypedError(
        "E_NOT_FOUND",
        "文件不存在于仓库: " + safeFile,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private safeRef(ref: string): string {
    try {
      return validateGitRef(ref);
    } catch {
      throw new TypedError("E_VALIDATION", "Git ref 无效");
    }
  }

  async listFiles(id: string, ref?: string): Promise<string[]> {
    const cfg = this.cfg(id);
    if (cfg.kind === "local" && ref === undefined) return this.listWorkingTree(cfg.path ?? "");
    const status = this.status(id);
    const target = ref === undefined ? status.head : this.safeRef(ref);
    if (!target) throw new TypedError("E_NOT_FOUND", "仓库没有可读固定快照: " + id);
    const dir = cfg.kind === "local" ? cfg.path ?? "" : status.path;
    const out = await execGitRaw(dir, ["ls-tree", "-rz", "--full-tree", target]);
    const files: string[] = [];
    for (const record of out.split("\0")) {
      if (!record) continue;
      const tab = record.indexOf("\t");
      if (tab < 0) throw new TypedError("E_VALIDATION", "Git tree 输出格式无效");
      const [mode, type] = record.slice(0, tab).split(" ");
      if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
      files.push(validateRepoRelativePath(record.slice(tab + 1)));
    }
    return files.sort();
  }

  private listWorkingTree(root: string): string[] {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      throw new TypedError("E_NOT_FOUND", "源码仓库不存在: " + root);
    }
    const files: string[] = [];
    const visit = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) visit(full);
        else if (entry.isFile()) files.push(validateRepoRelativePath(path.relative(realRoot, full)));
      }
    };
    visit(realRoot);
    return files.sort();
  }

  // G1 批准后按需浅克隆（主设计 §11.1 修复触发）：cache → 工作副本。
  async promoteToShallow(id: string): Promise<RepoStatus> {
    const cfg = this.cfg(id);
    if (cfg.kind !== "remote" || cfg.clone !== "none") {
      throw new TypedError("E_TASK_STATE", "仅 clone=none 的在线仓库可浅克隆");
    }
    const updated = this.snapshotConfig({ ...cfg, clone: "shallow" });
    this.repos.set(id, updated);
    return this.syncOne(id);
  }

  resolveReposForProject(project: string, mapping: Record<string, string[]>): string[] {
    return mapping[project] ?? [];
  }
}
