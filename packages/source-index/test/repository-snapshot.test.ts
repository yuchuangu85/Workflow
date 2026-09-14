import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { blameLine } from "../src/blame";
import { execGit } from "../src/git";
import { RepoManager } from "../src/manager";

const roots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-repository-snapshot-"));
  roots.push(root);
  return root;
}

async function initRepo(dir: string, branch = "develop"): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  await execGit(dir, ["init", "--initial-branch=" + branch]);
  await execGit(dir, ["config", "user.email", "snapshot@test.invalid"]);
  await execGit(dir, ["config", "user.name", "Snapshot Test"]);
}

async function commitAll(dir: string, message: string): Promise<string> {
  await execGit(dir, ["add", "-A"]);
  await execGit(dir, ["commit", "-m", message]);
  return execGit(dir, ["rev-parse", "HEAD"]);
}

async function createRemote(root: string, content = "  first line  \nsecond line\n\n") {
  const seed = path.join(root, "seed");
  const remote = path.join(root, "remote.git");
  await initRepo(seed);
  fs.mkdirSync(path.join(seed, "src"), { recursive: true });
  fs.writeFileSync(path.join(seed, "src", "source.txt"), content);
  fs.writeFileSync(path.join(seed, "src", "executable.sh"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
  fs.symlinkSync("source.txt", path.join(seed, "src", "source-link.txt"));
  const head = await commitAll(seed, "fix(MX-314): snapshot");
  fs.mkdirSync(remote);
  await execGit(remote, ["init", "--bare", "--initial-branch=develop"]);
  await execGit(seed, ["remote", "add", "origin", remote]);
  await execGit(seed, ["push", "-u", "origin", "develop"]);
  return { seed, remote, head, content };
}

function remoteConfig(id: string, url: string, branch = "develop") {
  return { id, kind: "remote" as const, url, branch, clone: "none" as const };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("bounded repository snapshot lane", () => {
  it("returns only enabled configured repository ids in configuration order", () => {
    const root = tempRoot();
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    const firstConfig = { id: "first", kind: "local" as const, path: path.join(root, "first") };
    manager.sync([
      firstConfig,
      { id: "disabled", kind: "local", path: path.join(root, "disabled"), enabled: false },
      { id: "second", kind: "remote", url: path.join(root, "second.git") },
    ]);
    expect(manager.ids()).toEqual(["first", "second"]);
    const identity = manager.sourceIdentity("first");
    firstConfig.path = path.join(root, "mutated-after-sync");
    expect(manager.sourceIdentity("first")).toBe(identity);
    expect(identity).toMatch(/^[a-f0-9]{64}$/);
    expect(identity).toBe(manager.status("first").sourceIdentity);
    manager.sync([{ id: "first", kind: "local", path: path.join(root, "repointed") }]);
    expect(manager.sourceIdentity("first")).not.toBe(identity);
  });

  it("sanitizes configured remotes and URL credentials and caps stale diagnostics", () => {
    const root = tempRoot();
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    const sanitize = (
      manager as unknown as {
        sanitizeStaleReason: (err: unknown, cfg: { url?: string }) => string;
      }
    ).sanitizeStaleReason.bind(manager);
    const configured = path.join(root, "private-token-remote.git");
    const reason = sanitize(
      new Error(
        `fetch ${configured} redirected to https://user:secret@example.invalid/repo.git ${"x".repeat(2000)}`,
      ),
      { url: configured },
    );

    expect(reason).toContain("[configured remote]");
    expect(reason).toContain("https://[credentials]@example.invalid/repo.git");
    expect(reason).not.toContain(configured);
    expect(reason).not.toContain("user:secret");
    expect(reason).toHaveLength(1024);
  });

  it("rejects malformed or oversized persisted snapshot metadata before Git use", async () => {
    const root = tempRoot();
    const { remote } = await createRemote(root);
    const reposRoot = path.join(root, "repos");
    const config = remoteConfig("remote", remote);
    const manager = new RepoManager({ reposRoot });
    manager.sync([config]);
    await manager.syncOne("remote");
    const metadataFile = path.join(reposRoot, "remote.snapshot.json");
    const valid = JSON.parse(fs.readFileSync(metadataFile, "utf8")) as Record<string, unknown>;

    fs.writeFileSync(metadataFile, JSON.stringify({ ...valid, head: "--upload-pack=evil" }));
    const malformedHead = new RepoManager({ reposRoot });
    malformedHead.sync([config]);
    expect(malformedHead.status("remote")).toMatchObject({ head: null, lastSuccessAt: null });

    fs.writeFileSync(metadataFile, JSON.stringify({ ...valid, lastSuccessAt: "not-a-date" }));
    const malformedDate = new RepoManager({ reposRoot });
    malformedDate.sync([config]);
    expect(malformedDate.status("remote")).toMatchObject({ head: null, lastSuccessAt: null });

    fs.writeFileSync(metadataFile, "x".repeat(1024 * 1024 + 1));
    const oversized = new RepoManager({ reposRoot });
    oversized.sync([config]);
    expect(oversized.status("remote")).toMatchObject({ head: null, lastSuccessAt: null });
  });

  it("reports the exact local HEAD for normal repositories and linked worktrees", async () => {
    const root = tempRoot();
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    await initRepo(repo);
    fs.writeFileSync(path.join(repo, "tracked.txt"), "committed\n");
    const head = await commitAll(repo, "initial");
    await execGit(repo, ["worktree", "add", "--detach", worktree, head]);
    fs.writeFileSync(path.join(worktree, "tracked.txt"), "dirty working tree\n");

    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([{ id: "local", kind: "local", path: worktree }]);

    expect(manager.status("local").head).toBe(head);
    expect(await manager.readFile("local", "tracked.txt")).toBe("dirty working tree\n");
  });

  it("lists the local working tree including untracked regular files but not symlinks", async () => {
    const root = tempRoot();
    const repo = path.join(root, "repo");
    await initRepo(repo);
    fs.writeFileSync(path.join(repo, "tracked.txt"), "tracked\n");
    await commitAll(repo, "initial");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "untracked\n");
    fs.symlinkSync("tracked.txt", path.join(repo, "link.txt"));

    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([{ id: "local", kind: "local", path: repo }]);

    expect(await manager.listFiles("local")).toEqual(["tracked.txt", "untracked.txt"]);
    expect(await manager.listFiles("local", "HEAD")).toEqual(["tracked.txt"]);
  });

  it("throws on an offline first sync instead of manufacturing a stale snapshot", async () => {
    const root = tempRoot();
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([remoteConfig("missing", path.join(root, "does-not-exist.git"))]);

    await expect(manager.syncOne("missing")).rejects.toThrow();
    const status = manager.status("missing");
    expect(status.head).toBeNull();
    expect(status.stale).toBe(false);
    expect(status.staleReason).toBeNull();
    expect(status.staleSince).toBeNull();
  });

  it("falls back only to a complete readable pinned snapshot and persists stale metadata", async () => {
    const root = tempRoot();
    const { remote, head } = await createRemote(root);
    const reposRoot = path.join(root, "repos");
    const config = remoteConfig("remote", remote);
    const first = new RepoManager({ reposRoot });
    first.sync([config]);
    const success = await first.syncOne("remote");
    expect(success.head).toBe(head);
    expect(success.lastSuccessHead).toBe(head);
    expect(success.lastSuccessAt).not.toBeNull();

    fs.rmSync(remote, { recursive: true, force: true });
    const stale = await first.syncOne("remote");
    expect(stale.head).toBe(head);
    expect(stale.stale).toBe(true);
    expect(stale.staleReason).toContain("[configured remote]");
    expect(stale.staleReason).not.toContain(remote);
    expect(stale.staleReason!.length).toBeLessThanOrEqual(1024);
    expect(stale.staleSince).toBeTruthy();
    expect(stale.lastSuccessAt).toBe(success.lastSuccessAt);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const staleAgain = await first.syncOne("remote");
    expect(staleAgain.staleSince).toBe(stale.staleSince);

    const restarted = new RepoManager({ reposRoot });
    restarted.sync([config]);
    expect(restarted.status("remote")).toMatchObject({
      head,
      lastSuccessAt: success.lastSuccessAt,
      lastSuccessHead: head,
      stale: true,
      staleReason: stale.staleReason,
      staleSince: stale.staleSince,
      sourceIdentity: success.sourceIdentity,
    });
  });

  it("preserves unknown nonempty managed directories and ignores ancestor Git repositories", async () => {
    const root = tempRoot();
    const parentRepo = path.join(root, "parent");
    await initRepo(parentRepo);
    fs.writeFileSync(path.join(parentRepo, "parent.txt"), "parent repository\n");
    await commitAll(parentRepo, "parent");
    const reposRoot = path.join(parentRepo, "managed");
    const cache = path.join(reposRoot, "remote.cache");
    fs.mkdirSync(cache, { recursive: true });
    const sentinel = path.join(cache, "keep.txt");
    fs.writeFileSync(sentinel, "must survive\n");
    const manager = new RepoManager({ reposRoot });
    manager.sync([remoteConfig("remote", path.join(root, "missing.git"))]);

    await expect(manager.syncOne("remote")).rejects.toMatchObject({
      code: "E_VALIDATION",
      message: expect.stringContaining("拒绝覆盖"),
    });
    expect(fs.readFileSync(sentinel, "utf8")).toBe("must survive\n");
  });

  it("rejects an in-flight sync when the repository config is repointed", async () => {
    const root = tempRoot();
    const { remote } = await createRemote(root);
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([remoteConfig("remote", remote)]);

    const pending = manager.syncOne("remote");
    manager.sync([remoteConfig("remote", path.join(root, "replacement.git"), "replacement")]);
    await expect(pending).rejects.toMatchObject({
      code: "E_TASK_STATE",
      message: "仓库配置在同步期间发生变化",
    });
    expect(manager.status("remote").head).toBeNull();
  });

  it("refuses to reset a dirty shallow worktree and preserves local repairs", async () => {
    const root = tempRoot();
    const { remote, seed } = await createRemote(root);
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([{ ...remoteConfig("remote", remote), clone: "shallow" }]);
    const initial = await manager.syncOne("remote");
    const repaired = "local repair must survive\n";
    fs.writeFileSync(path.join(initial.path, "src", "source.txt"), repaired);
    fs.writeFileSync(path.join(seed, "src", "source.txt"), "upstream update\n");
    await commitAll(seed, "upstream update");
    await execGit(seed, ["push", "origin", "develop"]);

    await expect(manager.syncOne("remote")).rejects.toMatchObject({
      code: "E_TASK_STATE",
      message: "浅克隆工作树存在未提交修改，拒绝重置",
    });
    expect(fs.readFileSync(path.join(initial.path, "src", "source.txt"), "utf8")).toBe(repaired);
    expect(manager.status("remote").stale).toBe(false);
  });

  it("rejects fallback when pinned objects are gone and isolates metadata after config repoint", async () => {
    const root = tempRoot();
    const { remote } = await createRemote(root);
    const reposRoot = path.join(root, "repos");
    const manager = new RepoManager({ reposRoot });
    manager.sync([remoteConfig("remote", remote)]);
    const success = await manager.syncOne("remote");

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(success.path, { recursive: true, force: true });
    await expect(manager.syncOne("remote")).rejects.toThrow();

    const oldIdentity = success.sourceIdentity;
    manager.sync([remoteConfig("remote", path.join(root, "new-missing.git"), "other")]);
    const repointed = manager.status("remote");
    expect(repointed.sourceIdentity).not.toBe(oldIdentity);
    expect(repointed.head).toBeNull();
    expect(repointed.lastSuccessAt).toBeNull();
    expect(repointed.stale).toBe(false);
    await expect(manager.syncOne("remote")).rejects.toThrow();
  });

  it("pins remote reads/listing to status.head, preserves whitespace, and excludes symlinks", async () => {
    const root = tempRoot();
    const { remote, seed, head, content } = await createRemote(root);
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([remoteConfig("remote", remote)]);
    const status = await manager.syncOne("remote");

    expect(await manager.readFile("remote", "src/source.txt")).toBe(content);
    expect(await manager.listFiles("remote")).toEqual(["src/executable.sh", "src/source.txt"]);

    fs.writeFileSync(path.join(seed, "src", "source.txt"), "new remote content\n");
    const nextHead = await commitAll(seed, "next");
    await execGit(seed, ["push", "origin", "develop"]);
    expect(nextHead).not.toBe(head);
    expect(status.head).toBe(head);
    expect(await manager.readFile("remote", "src/source.txt")).toBe(content);
    await expect(manager.readFile("remote", "src/source.txt", nextHead)).rejects.toThrow();
  });

  it("enforces maxBytes with a stable typed validation failure for local and remote reads", async () => {
    const root = tempRoot();
    const { remote, content } = await createRemote(root);
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([remoteConfig("remote", remote)]);
    await manager.syncOne("remote");

    await expect(
      manager.readFile("remote", "src/source.txt", undefined, Buffer.byteLength(content)),
    ).resolves.toBe(content);
    await expect(
      manager.readFile("remote", "src/source.txt", undefined, Buffer.byteLength(content) - 1),
    ).rejects.toMatchObject({
      name: "TypedError",
      code: "E_VALIDATION",
      message: "源码文件超过读取预算",
    });

    const local = path.join(root, "local");
    fs.mkdirSync(local);
    fs.writeFileSync(path.join(local, "source.txt"), content);
    manager.sync([{ id: "local", kind: "local", path: local }]);
    await expect(manager.readFile("local", "source.txt", undefined, 1)).rejects.toMatchObject({
      code: "E_VALIDATION",
      message: "源码文件超过读取预算",
    });
  });

  it("singleflights concurrent remote syncs and supports blame from a cache snapshot", async () => {
    const root = tempRoot();
    const { remote, head } = await createRemote(root);
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([remoteConfig("remote", remote)]);

    const first = manager.syncOne("remote");
    const second = manager.syncOne("remote");
    expect(second).toBe(first);
    const [a, b] = await Promise.all([first, second]);
    expect(a.head).toBe(head);
    expect(b.head).toBe(head);

    const blame = await blameLine(a.path, "src/source.txt", 1, a.head ?? undefined);
    expect(blame.hash).toBe(head);
    expect(blame.ticketRefs).toContain("MX-314");
    await expect(blameLine(a.path, "src/source.txt", 0, head)).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    await expect(blameLine(a.path, "../source.txt", 1, head)).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    await expect(blameLine(a.path, "src/source.txt", 1, "--bad")).rejects.toThrow();
  });
});
