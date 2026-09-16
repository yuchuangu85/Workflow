import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

export interface GitFixtureOptions {
  initialFiles?: Record<string, string>;
  branch?: string;
  withRemote?: boolean;
}

export interface GitFixture {
  readonly root: string;
  readonly repositoryPath: string;
  readonly remotePath?: string;
  run(args: string[], cwd?: string): string;
  write(relativePath: string, contents: string): string;
  commit(message: string): string;
  installHook(name: string, script: string, target?: "repository" | "remote"): string;
  clone(name?: string): string;
  cleanup(): void;
}

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function createGitFixture(options: GitFixtureOptions = {}): GitFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-git-fixture-"));
  const repositoryPath = path.join(root, "repository");
  const remotePath = options.withRemote === false ? undefined : path.join(root, "remote.git");
  const branch = options.branch ?? "main";
  fs.mkdirSync(repositoryPath);
  git(["init", "--initial-branch", branch], repositoryPath);
  git(["config", "user.name", "Workflow Fixture"], repositoryPath);
  git(["config", "user.email", "workflow-fixture@example.invalid"], repositoryPath);

  const fixture: GitFixture = {
    root,
    repositoryPath,
    remotePath,
    run(args, cwd = repositoryPath) {
      return git(args, cwd);
    },
    write(relativePath, contents) {
      const destination = path.join(repositoryPath, relativePath);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, contents, "utf8");
      return destination;
    },
    commit(message) {
      git(["add", "--all"], repositoryPath);
      git(["commit", "-m", message], repositoryPath);
      return git(["rev-parse", "HEAD"], repositoryPath);
    },
    installHook(name, script, target = "repository") {
      if (target === "remote" && !remotePath) throw new Error("Git fixture has no remote");
      const gitDir = target === "remote" ? remotePath as string : git(["rev-parse", "--git-dir"], repositoryPath);
      const absoluteGitDir = path.isAbsolute(gitDir) ? gitDir : path.join(repositoryPath, gitDir);
      const hookPath = path.join(absoluteGitDir, "hooks", name);
      fs.writeFileSync(hookPath, script.startsWith("#!") ? script : `#!/bin/sh\n${script}`, { mode: 0o755 });
      return hookPath;
    },
    clone(name = "clone") {
      if (!remotePath) throw new Error("Git fixture has no remote");
      const destination = path.join(root, name);
      git(["clone", remotePath, destination], root);
      git(["config", "user.name", "Workflow Fixture"], destination);
      git(["config", "user.email", "workflow-fixture@example.invalid"], destination);
      return destination;
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };

  for (const [relativePath, contents] of Object.entries(options.initialFiles ?? { "README.md": "fixture\n" })) {
    fixture.write(relativePath, contents);
  }
  fixture.commit("fixture: initial commit");

  if (remotePath) {
    git(["init", "--bare", "--initial-branch", branch, remotePath], root);
    git(["remote", "add", "origin", remotePath], repositoryPath);
    git(["push", "-u", "origin", branch], repositoryPath);
  }

  return fixture;
}
