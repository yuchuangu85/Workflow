import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execGit } from "../src/git";
import { GitService } from "../src/git-service";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mx-gs-"));
const remoteDir = path.join(tmp, "remote.git");
const workDir = path.join(tmp, "work");

beforeAll(async () => {
  fs.mkdirSync(remoteDir);
  await execGit(remoteDir, ["init", "--bare", "--initial-branch=develop"]);
  fs.mkdirSync(workDir);
  await execGit(workDir, ["init", "--initial-branch=develop"]);
  await execGit(workDir, ["config", "user.email", "t@t"]);
  await execGit(workDir, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(workDir, "a.kt"), "old\n");
  await execGit(workDir, ["add", "."]);
  await execGit(workDir, ["commit", "-m", "init"]);
  await execGit(workDir, ["remote", "add", "origin", remoteDir]);
  await execGit(workDir, ["push", "-u", "origin", "develop"]);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("GitService（S13）", () => {
  it("fix 分支 + apply patch + commit + push 全链路", async () => {
    const git = new GitService(workDir);
    await git.createFixBranch("fix/MX-1");
    expect(await git.currentBranch()).toBe("fix/MX-1");
    await git.applyPatch(
      "diff --git a/a.kt b/a.kt\nindex 0..1 100644\n--- a/a.kt\n+++ b/a.kt\n@@ -1 +1 @@\n-old\n+new\n",
    );
    const hash = await git.commit("fix(MX-1): x");
    expect(hash).toBeTruthy();
    await git.push("origin", "fix/MX-1");
    const remoteBranches = await execGit(remoteDir, ["branch"]);
    expect(remoteBranches).toContain("fix/MX-1");
  });
});
