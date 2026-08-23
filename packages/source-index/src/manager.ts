// RepoManager：本地/在线双端 + 多仓库（主设计 §11.1）。
// local：直读本机目录；remote clone=none：无工作副本缓存按需 fetch（git show 读取）；
// remote clone=shallow：浅克隆工作副本（修复执行地）；离线降级：旧快照 + stale 标记。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type { RepositoryConfig } from "@mx/core-config";
import { execGit } from "./git";
import type { RepoStatus } from "./types";

const log = createLogger("source.repo");

export interface RepoManagerOptions {
  reposRoot: string;
}

export class RepoManager {
  private readonly repos = new Map<string, RepositoryConfig>();

  constructor(private readonly options: RepoManagerOptions) {
    fs.mkdirSync(options.reposRoot, { recursive: true });
  }

  // 配置 diff 生效（新增/更新/删除）。
  sync(configs: RepositoryConfig[]): void {
    const next = new Map(configs.filter((r) => r.enabled !== false).map((r) => [r.id, r]));
    for (const id of [...this.repos.keys()]) {
      if (!next.has(id)) this.repos.delete(id);
    }
    for (const [id, cfg] of next) this.repos.set(id, cfg);
  }

  private cfg(id: string): RepositoryConfig {
    const cfg = this.repos.get(id);
    if (!cfg) throw new TypedError("E_NOT_FOUND", "仓库未配置: " + id);
    return cfg;
  }

  private cacheDir(id: string): string {
    return path.join(this.options.reposRoot, id + ".cache");
  }

  private workDir(id: string): string {
    return path.join(this.options.reposRoot, id);
  }

  private async revParse(dir: string, ref: string): Promise<string | null> {
    try {
      return await execGit(dir, ["rev-parse", ref]);
    } catch {
      return null;
    }
  }

  // 远程按需拉取（cache 或 shallow 工作副本），同步后返回 HEAD 与落后数。
  private async fetchRemote(id: string): Promise<{ head: string; lag: number }> {
    const cfg = this.cfg(id);
    if (!cfg.url) throw new TypedError("E_VALIDATION", "远程仓库缺少 url: " + id);
    const branch = cfg.branch ?? "develop";
    if (cfg.clone === "shallow") {
      const dir = this.workDir(id);
      if (!fs.existsSync(path.join(dir, ".git"))) {
        fs.mkdirSync(dir, { recursive: true });
        await execGit(dir, [
          "clone",
          "--depth",
          "1",
          "--single-branch",
          "--branch",
          branch,
          cfg.url,
          ".",
        ]);
      } else {
        await execGit(dir, ["fetch", "--depth", "1", "origin", branch]);
        await execGit(dir, ["reset", "--hard", "origin/" + branch]);
      }
      const head = await this.revParse(dir, "HEAD");
      return { head: head ?? "", lag: 0 };
    }
    // clone=none：无工作副本缓存。
    const dir = this.cacheDir(id);
    if (!fs.existsSync(path.join(dir, ".git"))) {
      fs.mkdirSync(dir, { recursive: true });
      await execGit(dir, ["init"]);
      await execGit(dir, ["remote", "add", "origin", cfg.url]);
    }
    await execGit(dir, ["fetch", "--depth", "1", "origin", branch]);
    // 固化快照 ref：fetch 失败会清空 FETCH_HEAD，离线降级依赖 refs/mx/last。
    await execGit(dir, ["update-ref", "refs/mx/last", "FETCH_HEAD"]);
    const head = await this.revParse(dir, "refs/mx/last");
    const remoteHead = await this.revParse(dir, "origin/" + branch).catch(() => null);
    const lag = remoteHead && head && remoteHead !== head ? 1 : 0;
    return { head: head ?? "", lag };
  }

  // 同步一次（on-task/manual/schedule 统一入口；调度触发在 S15 定时器接入）。
  async syncOne(id: string): Promise<RepoStatus> {
    const cfg = this.cfg(id);
    if (cfg.kind === "local") return this.status(id);
    try {
      const { head, lag } = await this.fetchRemote(id);
      const status = this.status(id);
      status.head = head;
      status.stale = false;
      status.lag = lag;
      status.lastFetchAt = new Date().toISOString();
      return status;
    } catch (err) {
      // 离线降级：使用最近快照，标记 stale（主设计 §11.1）。
      log.warn({ id, err }, "远程同步失败，使用本地快照（stale）");
      const status = this.status(id);
      status.stale = true;
      return status;
    }
  }

  status(id: string): RepoStatus {
    const cfg = this.cfg(id);
    const branch = cfg.branch ?? "develop";
    if (cfg.kind === "local") {
      return {
        id,
        kind: "local",
        mode: "local",
        path: cfg.path ?? "",
        branch,
        head: cfg.path ? (fs.existsSync(path.join(cfg.path, ".git")) ? "" : null) : null,
        lastFetchAt: null,
        stale: false,
        lag: null,
        enabled: true,
      };
    }
    const dir = cfg.clone === "shallow" ? this.workDir(id) : this.cacheDir(id);
    const headRefs = cfg.clone === "shallow" ? ["HEAD"] : ["origin/" + branch, "refs/mx/last"];
    const head = fs.existsSync(path.join(dir, ".git")) ? this.syncHead(dir, headRefs) : null;
    return {
      id,
      kind: "remote",
      mode: cfg.clone === "shallow" ? "shallow" : "cache",
      path: dir,
      branch,
      head,
      lastFetchAt: null,
      stale: false,
      lag: null,
      enabled: true,
    };
  }

  private syncHead(dir: string, refs: string[]): string | null {
    for (const ref of refs) {
      try {
        return execGitSyncHead(dir, ref);
      } catch {
        // 尝试下一个 ref
      }
    }
    return null;
  }

  // 读取文件内容（定位用）：local 直读；远程经 git show。
  async readFile(id: string, file: string, ref?: string): Promise<string> {
    const cfg = this.cfg(id);
    if (cfg.kind === "local") {
      const full = path.join(cfg.path ?? "", file);
      if (!fs.existsSync(full)) throw new TypedError("E_NOT_FOUND", "文件不存在: " + file);
      return fs.readFileSync(full, "utf8");
    }
    const dir = cfg.clone === "shallow" ? this.workDir(id) : this.cacheDir(id);
    const branch = cfg.branch ?? "develop";
    const refs = ref
      ? [ref]
      : cfg.clone === "shallow"
        ? [branch]
        : ["origin/" + branch, "refs/mx/last", branch];
    let lastErr: Error | null = null;
    for (const target of refs) {
      try {
        return await execGit(dir, ["show", target + ":" + file]);
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw new TypedError("E_NOT_FOUND", "文件不存在于仓库: " + file, lastErr?.message);
  }

  // G1 批准后按需浅克隆（主设计 §11.1 修复触发）：cache → 工作副本。
  async promoteToShallow(id: string): Promise<RepoStatus> {
    const cfg = this.cfg(id);
    if (cfg.kind !== "remote" || cfg.clone !== "none") {
      throw new TypedError("E_TASK_STATE", "仅 clone=none 的在线仓库可浅克隆");
    }
    const updated: RepositoryConfig = { ...cfg, clone: "shallow" };
    this.repos.set(id, updated);
    return this.syncOne(id);
  }

  resolveReposForProject(project: string, mapping: Record<string, string[]>): string[] {
    return mapping[project] ?? [];
  }
}

function execGitSyncHead(dir: string, ref: string): string {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  return execFileSync("git", ["rev-parse", ref], { cwd: dir, encoding: "utf8" }).trim();
}
