import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { GitRepairWorkspace, ExecValidationRunner } from "../src/repair-runtime";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function repoFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-git-runtime-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "Main.kt"), "old()\n");
  git(repo, ["init"]); git(repo, ["config", "user.email", "test@example.com"]); git(repo, ["config", "user.name", "Test"]);
  git(repo, ["add", "--", "src/Main.kt"]); git(repo, ["commit", "-m", "base"]);
  const remote = path.join(root, "remote.git");
  git(root, ["init", "--bare", remote]);
  git(repo, ["remote", "add", "origin", remote]);
  return { root, repo, remote };
}

describe("隔离修复工作区", () => {
  it("rejects a different pushurl before contacting either remote", async () => {
    const { root, repo, remote } = repoFixture();
    const other = path.join(root, "other.git");
    git(root, ["init", "--bare", other]);
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const workspace = await runtime.prepare({ taskId: "pushurl", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    git(repo, ["remote", "set-url", "--push", "origin", other]);
    await expect(runtime.push({ workspace, remote: "origin", branch: workspace.branch, commitHash: workspace.baseHead })).rejects.toThrow("pushurl");
    expect(git(remote, ["for-each-ref", "--format=%(refname)"])).toBe("");
    expect(git(other, ["for-each-ref", "--format=%(refname)"])).toBe("");
  });

  it("checks patch paths before touching an unauthorized working-tree file", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const workspace = await runtime.prepare({ taskId: "unauthorized-patch", repository: { id: "repo", path: repo }, allowedFiles: ["src/other.kt"] });
    const patch = "diff --git a/src/Main.kt b/src/Main.kt\n--- a/src/Main.kt\n+++ b/src/Main.kt\n@@ -1 +1 @@\n-old()\n+new()\n";
    await expect(runtime.applyPatch({ workspace, patch, allowedFiles: ["src/other.kt"] })).rejects.toThrow("未批准文件");
    expect(fs.readFileSync(path.join(workspace.workspace, "src/Main.kt"), "utf8")).toBe("old()\n");
    expect(git(workspace.workspace, ["status", "--porcelain"])).toBe("");
  });
  it("只应用批准文件并生成真实 diff/stat/commit", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-1", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    const patch = "diff --git a/src/Main.kt b/src/Main.kt\nindex 3e8b2..8b6b5 100644\n--- a/src/Main.kt\n+++ b/src/Main.kt\n@@ -1 +1 @@\n-old()\n+new()\n";
    const applied = await runtime.applyPatch({ workspace: prepared, patch, allowedFiles: ["src/Main.kt"] });
    expect(applied.files).toEqual(["src/Main.kt"]);
    expect(applied.stat).toContain("Main.kt");
    expect(applied.sha256).toMatch(/^[a-f0-9]{64}$/);
    const commit = await runtime.commit({ workspace: prepared, message: "fix: real patch", allowedFiles: ["src/Main.kt"], operationKey: "task-1:commit" });
    expect(commit.hash).toMatch(/^[a-f0-9]{40}$/);
    expect(commit.hash).not.toMatch(/^dev-/);
    expect(git(prepared.workspace, ["show", "-s", "--format=%s", "HEAD"])).toBe("fix: real patch");
    expect(git(prepared.workspace, ["show", "-s", "--format=%B", "HEAD"])).toBe("fix: real patch\n\nWorkflow-Operation-Key: task-1:commit");
  });

  it("校验可恢复工作区的路径、仓库、分支、基线、diff 与 commit 身份", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-valid-recovery", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });

    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "recoverable()\n");
    const diff = await runtime.diff({ workspace: prepared });
    await expect(runtime.validateRecovery({ workspace: prepared, expectedPatchSha256: diff.sha256 })).resolves.toBeUndefined();

    const commit = await runtime.commit({ workspace: prepared, message: "fix: recoverable", allowedFiles: ["src/Main.kt"] });
    await expect(runtime.validateRecovery({ workspace: prepared, expectedCommitHash: commit.hash })).resolves.toBeUndefined();
  });

  it("拒绝被替换的源码目录或修复工作区路径", async () => {
    const sourceFixture = repoFixture();
    const sourceRuntime = new GitRepairWorkspace(path.join(sourceFixture.root, "workspaces"));
    const sourcePrepared = await sourceRuntime.prepare({ taskId: "task-source-replaced", repository: { id: "repo", path: sourceFixture.repo }, allowedFiles: ["src/Main.kt"] });
    const movedSource = `${sourcePrepared.sourcePath}-moved`;
    fs.renameSync(sourcePrepared.sourcePath, movedSource);
    fs.symlinkSync(movedSource, sourcePrepared.sourcePath, "dir");
    await expect(sourceRuntime.validateRecovery({ workspace: sourcePrepared })).rejects.toThrow("源码目录路径不存在或身份已变化");

    const workspaceFixture = repoFixture();
    const workspaceRuntime = new GitRepairWorkspace(path.join(workspaceFixture.root, "workspaces"));
    const workspacePrepared = await workspaceRuntime.prepare({ taskId: "task-workspace-replaced", repository: { id: "repo", path: workspaceFixture.repo }, allowedFiles: ["src/Main.kt"] });
    git(workspacePrepared.sourcePath, ["worktree", "remove", "--force", workspacePrepared.workspace]);
    fs.mkdirSync(workspacePrepared.workspace, { recursive: true });
    git(workspacePrepared.workspace, ["init"]);
    git(workspacePrepared.workspace, ["config", "user.email", "test@example.com"]);
    git(workspacePrepared.workspace, ["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(workspacePrepared.workspace, "replacement.txt"), "replacement\n");
    git(workspacePrepared.workspace, ["add", "--", "replacement.txt"]);
    git(workspacePrepared.workspace, ["commit", "-m", "replacement workspace"]);
    await expect(workspaceRuntime.validateRecovery({ workspace: workspacePrepared })).rejects.toThrow("不属于同一 Git 仓库");
  });

  it("拒绝修复工作区分支漂移和基线漂移", async () => {
    const branchFixture = repoFixture();
    const branchRuntime = new GitRepairWorkspace(path.join(branchFixture.root, "workspaces"));
    const branchPrepared = await branchRuntime.prepare({ taskId: "task-branch-drift", repository: { id: "repo", path: branchFixture.repo }, allowedFiles: ["src/Main.kt"] });
    git(branchPrepared.workspace, ["checkout", "-b", "unexpected-branch"]);
    await expect(branchRuntime.validateRecovery({ workspace: branchPrepared })).rejects.toThrow("持久化分支不一致");

    const baseFixture = repoFixture();
    const baseRuntime = new GitRepairWorkspace(path.join(baseFixture.root, "workspaces"));
    const basePrepared = await baseRuntime.prepare({ taskId: "task-base-drift", repository: { id: "repo", path: baseFixture.repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(basePrepared.sourcePath, "src", "Main.kt"), "source-advanced()\n");
    git(basePrepared.sourcePath, ["add", "--", "src/Main.kt"]);
    git(basePrepared.sourcePath, ["commit", "-m", "source advanced"]);
    const driftedBase = { ...basePrepared, baseHead: git(basePrepared.sourcePath, ["rev-parse", "HEAD"]) };
    await expect(baseRuntime.validateRecovery({ workspace: driftedBase })).rejects.toThrow("恢复校验失败");
  });

  it("存在相同 working diff 但 HEAD 多出 commit 时拒绝恢复 patch", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-extra-commit", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "recoverable()\n");
    const expected = await runtime.diff({ workspace: prepared });

    git(prepared.workspace, ["commit", "--allow-empty", "-m", "unexpected extra commit"]);
    const unchangedDiff = await runtime.diff({ workspace: prepared });
    expect(unchangedDiff.sha256).toBe(expected.sha256);

    await expect(runtime.validateRecovery({ workspace: prepared, expectedPatchSha256: expected.sha256 })).rejects.toThrow("HEAD 必须与持久化基线一致");
  });

  it("拒绝恢复时的 diff hash 不匹配", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-diff-drift", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "first-diff()\n");
    const expected = await runtime.diff({ workspace: prepared });
    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "second-diff()\n");

    await expect(runtime.validateRecovery({ workspace: prepared, expectedPatchSha256: expected.sha256 })).rejects.toThrow("持久化 SHA-256 不一致");
  });

  it("origin 改成另一个裸远端时拒绝恢复", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-remote-drift", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    const otherRemote = path.join(root, "other-remote.git");
    git(root, ["init", "--bare", otherRemote]);
    git(prepared.workspace, ["remote", "set-url", prepared.remote, otherRemote]);

    await expect(runtime.validateRecovery({ workspace: prepared, expectedRemoteUrl: prepared.remoteUrl })).rejects.toThrow("remote URL 与持久化身份不一致");
  });

  it("拒绝恢复时的 commit hash 不匹配", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-commit-drift", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "committed()\n");
    await runtime.commit({ workspace: prepared, message: "fix: changed head", allowedFiles: ["src/Main.kt"] });

    await expect(runtime.validateRecovery({ workspace: prepared, expectedCommitHash: prepared.baseHead })).rejects.toThrow("持久化 commit 不一致");
  });

  it("rejects a manual G2-approved diff that changed before commit without staging or committing it", async () => {
    const { root, repo } = repoFixture();
    try {
      const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
      const workspace = await runtime.prepare({ taskId: "a06-manual-g2", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
      const file = path.join(workspace.workspace, "src", "Main.kt");
      fs.writeFileSync(file, "approved()\n");
      const approved = await runtime.diff({ workspace });
      const head = git(workspace.workspace, ["rev-parse", "HEAD"]);
      fs.writeFileSync(file, "unapproved-change()\n");
      await expect(runtime.commit({ workspace, message: "fix: manual approval", allowedFiles: ["src/Main.kt"],
        expectedPatchSha256: approved.sha256 })).rejects.toThrow("持久化 SHA-256 不一致");
      expect(git(workspace.workspace, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(workspace.workspace, ["diff", "--cached", "--name-only"])).toBe("");
      expect(fs.readFileSync(file, "utf8")).toBe("unapproved-change()\n");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("从唯一 operation trailer 恢复已提交但响应丢失的 commit", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-reconcile-commit", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "recovered()\n");
    const committed = await runtime.commit({
      workspace: prepared,
      message: "fix: response was lost",
      allowedFiles: ["src/Main.kt"],
      operationKey: "operation-commit-1",
    });

    await expect(runtime.reconcileCommit({ workspace: prepared, operationKey: "operation-commit-1" })).resolves.toEqual(committed);
    await expect(runtime.reconcileCommit({ workspace: prepared, operationKey: "operation-commit-wrong" })).resolves.toBeNull();
  });

  it("operation trailer 不唯一时拒绝推断 commit", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-duplicate-marker", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "first()\n");
    await runtime.commit({ workspace: prepared, message: "fix: first", allowedFiles: ["src/Main.kt"], operationKey: "duplicate-operation" });
    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "second()\n");
    await runtime.commit({ workspace: prepared, message: "fix: second", allowedFiles: ["src/Main.kt"], operationKey: "duplicate-operation" });

    await expect(runtime.reconcileCommit({ workspace: prepared, operationKey: "duplicate-operation" })).resolves.toBeNull();
  });

  it("通过裸远端精确回读恢复已推送但响应丢失的 push", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-reconcile-push", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(prepared.workspace, "src", "Main.kt"), "pushed()\n");
    const commit = await runtime.commit({ workspace: prepared, message: "fix: pushed", allowedFiles: ["src/Main.kt"], operationKey: "operation-push-1" });
    git(prepared.workspace, ["push", "origin", `HEAD:refs/heads/${prepared.branch}`]);

    const recovered = await runtime.reconcilePush({ workspace: prepared, remote: "origin", branch: prepared.branch, commitHash: commit.hash });
    expect(recovered).toMatchObject({ remote: "origin", branch: prepared.branch, commitHash: commit.hash });
    expect(recovered?.pushedAt).toEqual(expect.any(String));
    await expect(runtime.push({ workspace: prepared, remote: "origin", branch: prepared.branch, commitHash: commit.hash })).resolves.toMatchObject({
      remote: "origin",
      branch: prepared.branch,
      commitHash: commit.hash,
    });
    await expect(runtime.reconcilePush({ workspace: prepared, remote: "origin", branch: prepared.branch, commitHash: prepared.baseHead })).resolves.toBeNull();
  });

  it("push 前 remote URL 漂移或持久化 URL 缺失时拒绝写入", async () => {
    const driftFixture = repoFixture();
    const driftRuntime = new GitRepairWorkspace(path.join(driftFixture.root, "workspaces"));
    const driftPrepared = await driftRuntime.prepare({ taskId: "task-push-remote-drift", repository: { id: "repo", path: driftFixture.repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(driftPrepared.workspace, "src", "Main.kt"), "drifted-push()\n");
    const driftCommit = await driftRuntime.commit({ workspace: driftPrepared, message: "fix: remote drift", allowedFiles: ["src/Main.kt"] });
    const otherRemote = path.join(driftFixture.root, "push-other.git");
    git(driftFixture.root, ["init", "--bare", otherRemote]);
    git(driftPrepared.workspace, ["remote", "set-url", driftPrepared.remote, otherRemote]);

    await expect(driftRuntime.push({ workspace: driftPrepared, remote: driftPrepared.remote, branch: driftPrepared.branch, commitHash: driftCommit.hash })).rejects.toThrow("remote URL 与持久化身份不一致");
    await expect(driftRuntime.reconcilePush({ workspace: driftPrepared, remote: driftPrepared.remote, branch: driftPrepared.branch, commitHash: driftCommit.hash })).rejects.toThrow("remote URL 与持久化身份不一致");
    expect(git(driftFixture.root, ["--git-dir", otherRemote, "for-each-ref", "--format=%(refname)", "refs/heads"])).toBe("");

    const missingFixture = repoFixture();
    const missingRuntime = new GitRepairWorkspace(path.join(missingFixture.root, "workspaces"));
    const missingPrepared = await missingRuntime.prepare({ taskId: "task-push-missing-url", repository: { id: "repo", path: missingFixture.repo }, allowedFiles: ["src/Main.kt"] });
    fs.writeFileSync(path.join(missingPrepared.workspace, "src", "Main.kt"), "missing-url()\n");
    const missingCommit = await missingRuntime.commit({ workspace: missingPrepared, message: "fix: missing url", allowedFiles: ["src/Main.kt"] });
    const withoutRemoteUrl = { ...missingPrepared };
    delete withoutRemoteUrl.remoteUrl;

    await expect(missingRuntime.push({ workspace: withoutRemoteUrl, remote: withoutRemoteUrl.remote, branch: withoutRemoteUrl.branch, commitHash: missingCommit.hash })).rejects.toThrow("缺少持久化 remote URL");
    expect(git(missingFixture.root, ["--git-dir", missingFixture.remote, "for-each-ref", "--format=%(refname)", "refs/heads"])).toBe("");
  });

  it("拒绝 patch 越界或修改未批准文件", async () => {
    const { root, repo } = repoFixture();
    const runtime = new GitRepairWorkspace(path.join(root, "workspaces"));
    const prepared = await runtime.prepare({ taskId: "task-2", repository: { id: "repo", path: repo }, allowedFiles: ["src/Main.kt"] });
    const patch = "diff --git a/README.md b/README.md\nnew file mode 100644\n--- /dev/null\n+++ b/README.md\n@@ -0,0 +1 @@\n+bad\n";
    await expect(runtime.applyPatch({ workspace: prepared, patch, allowedFiles: ["src/Main.kt"] })).rejects.toThrow("未批准文件");
  });
});

describe("配置化验证命令", () => {
  it("使用 argv、保存完整日志引用并阻断失败命令", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-validation-"));
    const runner = new ExecValidationRunner();
    const passed = await runner.run({ taskId: "task-ok", cwd: root, commands: [{ command: process.execPath, args: ["-e", "process.stdout.write('ok')"] }], logRoot: root });
    expect(passed.passed).toBe(true);
    expect(fs.readFileSync(passed.commands[0]!.logFile, "utf8")).toContain("ok");
    const failed = await runner.run({ taskId: "task-failed", cwd: root, commands: [{ command: process.execPath, args: ["-e", "process.exit(3)"] }], logRoot: root });
    expect(failed.passed).toBe(false);
    expect(failed.commands[0]!.exitCode).toBe(3);
  });
});
