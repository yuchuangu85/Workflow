import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execGit } from "../src/git";
import { RepoManager } from "../src/manager";
import { SourceIndexService } from "../src/service";
import { SymbolIndex } from "../src/symbols";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mx-idx-"));
const localDir = path.join(tmp, "local");
const indexRoot = path.join(tmp, "index");
const reposRoot = path.join(tmp, "repos");

beforeAll(async () => {
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(
    path.join(localDir, "LaunchTask.kt"),
    'class LaunchTask {\n  fun run() { println("hi") }\n}\n',
  );
  fs.writeFileSync(
    path.join(localDir, "NetClient.java"),
    "public class NetClient { public void send() {} }\n",
  );
  await execGit(localDir, ["init"]);
  await execGit(localDir, ["config", "user.email", "t@t"]);
  await execGit(localDir, ["config", "user.name", "t"]);
  await execGit(localDir, ["add", "."]);
  await execGit(localDir, ["commit", "-m", "fix(MX-1234): init"]);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("源码索引（S8）", () => {
  it("符号精确命中：类与方法", () => {
    const idx = new SymbolIndex();
    idx.build("main", localDir, "head-1");
    const cls = idx.find({ symbol: "LaunchTask" });
    expect(cls.length).toBe(1);
    expect(cls[0].file).toBe("LaunchTask.kt");
    expect(cls[0].line).toBe(1);
    const method = idx.find({ symbol: "run" });
    expect(method.some((m) => m.file.endsWith("LaunchTask.kt") && m.line === 2)).toBe(true);
  });

  it("语义检索 Top-K（fake embedding 流程验证）", async () => {
    const manager = new RepoManager({ reposRoot });
    manager.sync([{ id: "main", kind: "local", path: localDir }]);
    const svc = new SourceIndexService({ manager, indexRoot });
    await svc.build("main");
    const hits = await svc.locate({ query: "启动任务运行", kind: "semantic", topK: 2 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].hitBy).toBe("semantic");
    expect(hits[0].repoId).toBe("main");
  });

  it("跨仓库联合：符号命中限定 repos", () => {
    const idx = new SymbolIndex();
    idx.build("a", localDir, "h");
    idx.build("b", localDir, "h");
    const all = idx.find({ symbol: "NetClient" });
    expect(all.length).toBe(2);
    const onlyB = idx.find({ symbol: "NetClient" }, ["b"]);
    expect(onlyB.length).toBe(1);
    expect(onlyB[0].repoId).toBe("b");
  });

  it("blame 回归关联：ticketRefs 提取", async () => {
    const manager = new RepoManager({ reposRoot });
    manager.sync([{ id: "main", kind: "local", path: localDir }]);
    const svc = new SourceIndexService({ manager, indexRoot });
    const blame = await svc.blame("main", "LaunchTask.kt", 1);
    expect(blame.hash).toBeTruthy();
    expect(blame.ticketRefs).toContain("MX-1234");
  });
});

it("本地源码读取拒绝绝对路径、父级路径和越界符号链接", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mx-idx-out-"));
  fs.writeFileSync(path.join(outside, "secret.kt"), "class Secret {}\n");
  const link = path.join(localDir, "outside-link.kt");
  fs.symlinkSync(path.join(outside, "secret.kt"), link);
  const manager = new RepoManager({ reposRoot });
  manager.sync([{ id: "main", kind: "local", path: localDir }]);
  await expect(manager.readFile("main", "../secret.kt")).rejects.toThrow();
  await expect(manager.readFile("main", path.join(outside, "secret.kt"))).rejects.toThrow();
  await expect(manager.readFile("main", "outside-link.kt")).rejects.toThrow();
});
