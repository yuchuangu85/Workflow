import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AutomaticTaskExecution } from "@jira/shared-ipc";
import { afterEach, describe, expect, it } from "vitest";
import type { ValidationCommand } from "../src/repair-runtime";
import {
  automationFilesAllowed,
  automationRepositoryCurrent,
  captureTaskAutomation,
  parseTaskExecution,
} from "../src/task-automation";

function automatic(overrides: Partial<AutomaticTaskExecution> = {}): AutomaticTaskExecution {
  return {
    mode: "automatic",
    repositoryId: "source-repository",
    branch: "fix/task-automation",
    allowedPaths: ["src/", "README.md"],
    logMode: "skip",
    minConfidence: 0.8,
    maxDurationMinutes: 30,
    allowCommit: false,
    allowPush: false,
    ...overrides,
  };
}

const unsafePaths = [
  "../outside.ts",
  "src/../outside.ts",
  "./src/file.ts",
  "src/./file.ts",
  "/src/file.ts",
  "src//file.ts",
  "C:/src/file.ts",
  "C:\\src\\file.ts",
  "\\\\server\\src\\file.ts",
  "src\\file.ts",
  "src/*.ts",
  "src/file?.ts",
  "src/[ab].ts",
  "src/{a,b}.ts",
  ".git/config",
  "src/.git/config",
  "src/.GIT/config",
  "src/file.ts\0",
  "src/file.ts\n",
];

const roots: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5_000 }).trim();
}

function repositoryFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-automation-"));
  roots.push(root);
  const repo = path.join(root, "repository");
  fs.mkdirSync(repo);
  git(repo, ["init", "--initial-branch=main", "--template="]);
  git(repo, [
    "-c", "user.name=Automation Test",
    "-c", "user.email=automation@example.com",
    "-c", "commit.gpgsign=false",
    "-c", `core.hooksPath=${path.join(root, "disabled-hooks")}`,
    "commit", "--allow-empty", "-m", "initial",
  ]);
  const remote = path.join(root, "origin.git");
  git(repo, ["remote", "add", "origin", remote]);
  const repositories = [{ id: "source-repository", path: repo }];
  const commands: ValidationCommand[] = [
    { command: "pnpm", args: ["test", "--run"], label: "Focused tests", timeoutMs: 5_000 },
  ];
  return { root, repo, remote, repositories, commands };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("parseTaskExecution", () => {
  it.each([
    "https://token@example.com/repo.git",
    "https://user:secret@example.com/repo.git",
    "https://example.com/repo.git?token=secret",
    "https://example.com/repo.git#secret",
    "ssh://git:secret@example.com/repo.git",
    "ext::sh -c unexpected",
    "--repo=/tmp/unapproved.git",
    "custom-helper://unapproved/repo.git",
  ])("rejects credential-bearing remote URLs before persisting policy: %s", (remoteUrl) => {
    expect(() => parseTaskExecution(automatic({ allowCommit: true, allowPush: true, remoteUrl }))).toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });
  it.each([undefined, { mode: "manual" }])("defaults to manual without delegated authority: %j", (value) => {
    expect(parseTaskExecution(value)).toEqual({ mode: "manual" });
  });

  it.each([
    null, false, "automatic", [], {},
    { mode: "auto" }, { mode: "AUTOMATIC" }, { mode: null },
    { mode: "manual", allowPush: false },
  ])("rejects malformed input, invalid modes, and authority on manual mode: %j", (value) => {
    expect(() => parseTaskExecution(value)).toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it("preserves explicit policy and normalizes and deduplicates file scopes", () => {
    const input = automatic({ allowedPaths: [" src/ ", "README.md", "src/"] });
    expect(parseTaskExecution(input)).toEqual({ ...input, allowedPaths: ["src/", "README.md"] });
    expect(input.allowedPaths).toEqual([" src/ ", "README.md", "src/"]);
  });

  it.each([
    { minConfidence: 0, maxDurationMinutes: 1, logMode: "download" as const },
    { minConfidence: 1, maxDurationMinutes: 240, logMode: "skip" as const },
  ])("accepts confidence and expiry boundaries: %j", (overrides) => {
    const policy = automatic(overrides);
    expect(parseTaskExecution(policy)).toEqual(policy);
  });

  describe.each(["allowCommit", "allowPush"] as const)("%s authorization", (field) => {
    it.each([undefined, null, 0, 1, "true", "false", [], {}])("requires a boolean, not %j", (value) => {
      expect(() => parseTaskExecution({ ...automatic(), [field]: value }))
        .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
    });
  });

  it.each([undefined, null, "0.8", NaN, Infinity, -Infinity, -0.01, 1.01])("rejects invalid confidence: %j", (minConfidence) => {
    expect(() => parseTaskExecution({ ...automatic(), minConfidence }))
      .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it.each([undefined, null, "30", NaN, Infinity, -Infinity, -1, 0, 1.5, 241])("rejects invalid expiry duration: %j", (maxDurationMinutes) => {
    expect(() => parseTaskExecution({ ...automatic(), maxDurationMinutes }))
      .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it.each([undefined, null, "", "prompt"])("rejects invalid log modes: %j", (logMode) => {
    expect(() => parseTaskExecution({ ...automatic(), logMode }))
      .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it.each([undefined, null, [], "src/", [""], [null], Array.from({ length: 101 }, () => "src/")])(
    "requires one to one hundred valid file scopes: %j", (allowedPaths) => {
      expect(() => parseTaskExecution({ ...automatic(), allowedPaths }))
        .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
    },
  );

  it.each(unsafePaths)("rejects unsafe file scope %j", (scope) => {
    expect(() => parseTaskExecution(automatic({ allowedPaths: [scope] })))
      .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it("refuses push without commit authority", () => {
    expect(() => parseTaskExecution(automatic({ allowPush: true, remoteUrl: "/local/origin.git" })))
      .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it.each([undefined, null, "", "   "])("requires an exact remote URL for push: %j", (remoteUrl) => {
    expect(() => parseTaskExecution({ ...automatic({ allowCommit: true, allowPush: true }), remoteUrl }))
      .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it("refuses Jira delegation without push authority", () => {
    expect(() => parseTaskExecution(automatic({ allowCommit: true, jira: { transitionId: "31" } })))
      .toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it("preserves Jira delegation only with explicit commit, push, and remote authority", () => {
    const policy = automatic({
      allowCommit: true,
      allowPush: true,
      remoteUrl: "/local/origin.git",
      jira: { transitionId: "31", resolution: "1", comment: "Validated fix", fixVersions: ["10001"] },
    });
    expect(parseTaskExecution(policy)).toEqual(policy);
  });
});

describe("automationFilesAllowed", () => {
  it("matches files exactly and directories only across the trailing-slash boundary", () => {
    const policy = automatic({ allowedPaths: ["src/file.ts", "tests/"] });
    expect(automationFilesAllowed(policy, ["src/file.ts", "tests/file.test.ts", "tests/nested/file.test.ts"])).toBe(true);
    for (const file of ["src/other.ts", "src/file.ts.bak", "src/file.ts/child", "tests", "tests-old/file.ts", "testsmith/file.ts"]) {
      expect(automationFilesAllowed(policy, [file]), file).toBe(false);
    }
  });

  it("does not treat an exact scope as a directory", () => {
    const policy = automatic({ allowedPaths: ["src"] });
    expect(automationFilesAllowed(policy, ["src"])).toBe(true);
    expect(automationFilesAllowed(policy, ["src/file.ts"])).toBe(false);
  });

  it.each(unsafePaths)("rejects unsafe candidate file %j", (file) => {
    expect(automationFilesAllowed(automatic(), [file])).toBe(false);
  });

  it.each([undefined, null, {}, "src/file.ts", [], [null], [1], [""], ["src/"], [" src/file.ts "], ["src/file.ts", "outside.ts"]])(
    "fails closed for malformed, empty, directory, or partially unauthorized file lists: %j", (files) => {
      expect(automationFilesAllowed(automatic(), files)).toBe(false);
    },
  );

  it("limits a file batch to one hundred files", () => {
    const files = Array.from({ length: 100 }, (_, index) => `src/file-${index}.ts`);
    expect(automationFilesAllowed(automatic(), files)).toBe(true);
    expect(automationFilesAllowed(automatic(), [...files, "src/extra.ts"])).toBe(false);
  });
});

describe("captureTaskAutomation", () => {
  it.each([undefined, { mode: "manual" }])("needs no repository or commands in manual mode: %j", async (value) => {
    await expect(captureTaskAutomation("task-manual", value, [], [])).resolves.toBeUndefined();
  });

  it("captures canonical repository identity, fixed expiry, and independent command and policy snapshots", async () => {
    const f = repositoryFixture();
    const alias = path.join(f.root, "repository-alias");
    fs.symlinkSync(f.repo, alias, "dir");
    const policy = automatic();
    const now = Date.UTC(2026, 9, 27, 12);
    const head = git(f.repo, ["rev-parse", "HEAD"]);
    const branches = git(f.repo, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
    const commands = structuredClone(f.commands);
    const authorization = await captureTaskAutomation("task-1", policy, [{ ...f.repositories[0], path: alias }], f.commands, now);
    expect(authorization).toBeDefined();
    if (!authorization) throw new Error("Expected automatic authorization");
    const sourcePath = fs.realpathSync(f.repo);
    const stat = fs.statSync(sourcePath);
    expect(authorization).toMatchObject({
      id: expect.stringMatching(/^automation_[0-9a-f-]{36}$/),
      taskId: "task-1",
      policy,
      sourcePath,
      sourceDevice: stat.dev,
      sourceInode: stat.ino,
      expiresAt: now + 30 * 60_000,
      validationCommands: commands,
    });
    expect(authorization.validationCommands).not.toBe(f.commands);
    expect(authorization.validationCommands[0]).not.toBe(f.commands[0]);
    expect(authorization.validationCommands[0].args).not.toBe(f.commands[0].args);
    f.commands[0].command = "changed-command";
    f.commands[0].args?.push("--changed");
    f.commands.push({ command: "extra-command" });
    policy.allowedPaths.push("outside/");
    expect(authorization.validationCommands).toEqual(commands);
    expect(authorization.policy.allowedPaths).toEqual(["src/", "README.md"]);
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(f.repo, ["for-each-ref", "--format=%(refname)", "refs/heads"])).toBe(branches);
    expect(git(f.repo, ["status", "--porcelain"])).toBe("");
  });

  it("refuses unavailable repository IDs and missing validation commands", async () => {
    const f = repositoryFixture();
    await expect(captureTaskAutomation("task-1", automatic({ repositoryId: "missing" }), f.repositories, f.commands))
      .rejects.toThrow("自动执行授权的源码仓库不可用");
    await expect(captureTaskAutomation("task-1", automatic(), f.repositories, []))
      .rejects.toThrow("请先配置验证命令，再创建自动执行任务");
  });

  it.each(["main", "fix/", "fix/invalid..branch", "fix/invalid branch"])("refuses invalid repair branch %j", async (branch) => {
    const f = repositoryFixture();
    await expect(captureTaskAutomation("task-1", automatic({ branch }), f.repositories, f.commands))
      .rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("refuses an already existing repair branch", async () => {
    const f = repositoryFixture();
    const policy = automatic();
    git(f.repo, ["branch", policy.branch]);
    await expect(captureTaskAutomation("task-1", policy, f.repositories, f.commands))
      .rejects.toThrow("自动修复分支已存在，请选择新分支");
    expect(git(f.repo, ["branch", "--show-current"])).toBe("main");
  });

  it("accepts an exact local origin URL without contacting or writing to the remote", async () => {
    const f = repositoryFixture();
    const policy = automatic({ allowCommit: true, allowPush: true, remoteUrl: f.remote });
    await expect(captureTaskAutomation("task-1", policy, f.repositories, f.commands))
      .resolves.toMatchObject({ policy });
    expect(fs.existsSync(f.remote)).toBe(false);
    expect(git(f.repo, ["for-each-ref", "--format=%(refname)", "refs/remotes"])).toBe("");
  });

  it("refuses a remote URL mismatch and a missing origin", async () => {
    const f = repositoryFixture();
    const policy = automatic({ allowCommit: true, allowPush: true, remoteUrl: `${f.remote}-different` });
    await expect(captureTaskAutomation("task-1", policy, f.repositories, f.commands))
      .rejects.toThrow("自动推送授权地址与源码仓库 origin 不一致");
    git(f.repo, ["remote", "remove", "origin"]);
    await expect(captureTaskAutomation("task-1", { ...policy, remoteUrl: f.remote }, f.repositories, f.commands))
      .rejects.toThrow("自动推送需要可用的 origin 地址");
    expect(fs.existsSync(f.remote)).toBe(false);
  });
});

describe("automationRepositoryCurrent", () => {
  it("accepts canonical aliases but refuses repository ID and configured path drift", async () => {
    const f = repositoryFixture();
    const authorization = await captureTaskAutomation("task-1", automatic(), f.repositories, f.commands);
    if (!authorization) throw new Error("Expected automatic authorization");
    const alias = path.join(f.root, "alias");
    fs.symlinkSync(f.repo, alias, "dir");
    const other = path.join(f.root, "other-repository");
    fs.mkdirSync(other);
    git(other, ["init", "--initial-branch=main", "--template="]);
    expect(automationRepositoryCurrent(authorization, f.repositories)).toBe(true);
    expect(automationRepositoryCurrent(authorization, [{ id: "source-repository", path: alias }])).toBe(true);
    expect(automationRepositoryCurrent(authorization, [])).toBe(false);
    expect(automationRepositoryCurrent(authorization, [{ id: "different-id", path: f.repo }])).toBe(false);
    expect(automationRepositoryCurrent(authorization, [{ id: "source-repository", path: other }])).toBe(false);
    expect(automationRepositoryCurrent(authorization, [{ id: "source-repository", path: path.join(f.root, "missing") }])).toBe(false);
  });

  it("refuses a replaced source directory even when the configured path is unchanged", async () => {
    const f = repositoryFixture();
    const authorization = await captureTaskAutomation("task-1", automatic(), f.repositories, f.commands);
    if (!authorization) throw new Error("Expected automatic authorization");
    expect(automationRepositoryCurrent({ ...authorization, sourceDevice: authorization.sourceDevice + 1 }, f.repositories)).toBe(false);
    fs.renameSync(f.repo, path.join(f.root, "original-repository"));
    expect(automationRepositoryCurrent(authorization, f.repositories)).toBe(false);
    fs.mkdirSync(f.repo);
    git(f.repo, ["init", "--initial-branch=main", "--template="]);
    expect(fs.statSync(f.repo).ino).not.toBe(authorization.sourceInode);
    expect(automationRepositoryCurrent(authorization, f.repositories)).toBe(false);
    fs.rmSync(f.repo, { recursive: true });
    fs.writeFileSync(f.repo, "not a directory\n");
    expect(automationRepositoryCurrent(authorization, f.repositories)).toBe(false);
  });
});
