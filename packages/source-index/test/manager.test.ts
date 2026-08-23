import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execGit } from "../src/git";
import { RepoManager } from "../src/manager";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mx-repo-"));
const remoteDir = path.join(tmp, "remote.git");
const seedDir = path.join(tmp, "seed");
const reposRoot = path.join(tmp, "repos");
const localDir = path.join(tmp, "local");

beforeAll(async () => {
  // 构造远端 bare 仓：seed 提交 1 个文件。
  fs.mkdirSync(remoteDir);
  await execGit(remoteDir, ["init", "--bare", "--initial-branch=develop"]);
  fs.mkdirSync(seedDir);
  await execGit(seedDir, ["init", "--initial-branch=develop"]);
  await execGit(seedDir, ["config", "user.email", "t@t"]);
  await execGit(seedDir, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(seedDir, "LaunchTask.kt"), 'fun run() = println("hi")\n');
  await execGit(seedDir, ["add", "."]);
  await execGit(seedDir, ["commit", "-m", "init"]);
  await execGit(seedDir, ["remote", "add", "origin", remoteDir]);
  await execGit(seedDir, ["push", "-u", "origin", "develop"]);
  // 本地仓库。
  fs.mkdirSync(localDir);
  fs.writeFileSync(path.join(localDir, "Local.kt"), "local file\n");
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("RepoManager（S7）", () => {
  it("local 直读", async () => {
    const m = new RepoManager({ reposRoot });
    m.sync([{ id: "local-repo", kind: "local", path: localDir }]);
    expect(await m.readFile("local-repo", "Local.kt")).toContain("local file");
    expect(m.status("local-repo").mode).toBe("local");
  });

  it("remote clone=none 缓存按需拉取（无工作副本）", async () => {
    const m = new RepoManager({ reposRoot });
    m.sync([{ id: "net", kind: "remote", url: remoteDir, branch: "develop", clone: "none" }]);
    const status = await m.syncOne("net");
    expect(status.head).toBeTruthy();
    expect(status.stale).toBe(false);
    const content = await m.readFile("net", "LaunchTask.kt");
    expect(content).toContain("fun run()");
    // 无工作副本：缓存目录没有检出文件。
    expect(fs.existsSync(path.join(m.status("net").path, "LaunchTask.kt"))).toBe(false);
  });

  it("remote shallow 克隆到工作副本并可读", async () => {
    const m = new RepoManager({ reposRoot });
    m.sync([
      { id: "shallow-repo", kind: "remote", url: remoteDir, branch: "develop", clone: "shallow" },
    ]);
    const status = await m.syncOne("shallow-repo");
    expect(status.mode).toBe("shallow");
    expect(fs.existsSync(path.join(m.status("shallow-repo").path, "LaunchTask.kt"))).toBe(true);
  });

  it("离线降级：远端不可达时旧快照 + stale 标记", async () => {
    const m = new RepoManager({ reposRoot });
    m.sync([{ id: "offline", kind: "remote", url: remoteDir, branch: "develop", clone: "none" }]);
    await m.syncOne("offline");
    fs.rmSync(remoteDir, { recursive: true, force: true });
    const status = await m.syncOne("offline");
    expect(status.stale).toBe(true);
    expect(status.head).toBeTruthy();
    expect(await m.readFile("offline", "LaunchTask.kt")).toContain("fun run()");
  });

  it("promoteToShallow：cache 升级为工作副本", async () => {
    // 重新构造远端。
    fs.mkdirSync(remoteDir);
    await execGit(remoteDir, ["init", "--bare", "--initial-branch=develop"]);
    await execGit(seedDir, ["push", "origin", "develop"]);
    const m = new RepoManager({ reposRoot });
    m.sync([{ id: "promote", kind: "remote", url: remoteDir, branch: "develop", clone: "none" }]);
    await m.syncOne("promote");
    const status = await m.promoteToShallow("promote");
    expect(status.mode).toBe("shallow");
    expect(fs.existsSync(path.join(m.status("promote").path, "LaunchTask.kt"))).toBe(true);
  });

  it("项目 → 仓库多对多解析", () => {
    const m = new RepoManager({ reposRoot });
    const mapping = { MX: ["main", "sdk"], NET: ["sdk"] };
    expect(m.resolveReposForProject("MX", mapping)).toEqual(["main", "sdk"]);
    expect(m.resolveReposForProject("NET", mapping)).toEqual(["sdk"]);
    expect(m.resolveReposForProject("X", mapping)).toEqual([]);
  });
});
