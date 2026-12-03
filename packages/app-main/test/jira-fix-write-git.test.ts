import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJiraFixGit, FixGitVerificationError } from "../src/jira-fix-write-git";
const roots: string[] = [];
// /usr/bin/javac on macOS is a dynamic launcher, not a pinned JDK executable.
function findJavac() {
  if (process.platform === "darwin") {
    try {
      const jdk = execFileSync("/usr/libexec/java_home", {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const candidate = path.join(jdk, "bin", "javac");
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* no installed JDK */
    }
    return undefined;
  }
  const candidate = process.env.JAVA_HOME
    ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "javac.exe" : "javac")
    : "/usr/bin/javac";
  return fs.existsSync(candidate) ? candidate : undefined;
}
const javac = findJavac();

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-git-write-")));
  roots.push(root);
  const repository = path.join(root, "source"),
    workRoot = path.join(root, "work");
  fs.mkdirSync(repository);
  fs.mkdirSync(path.join(repository, "src"));
  const file = "src/input.mjs",
    java = "src/Demo.java";
  fs.writeFileSync(path.join(repository, file), "export const value = 1;\n");
  fs.writeFileSync(
    path.join(repository, java),
    "final class Demo { static int value() { return 1; } }\n",
  );
  git(repository, "init", "--quiet", "--template=");
  git(repository, "add", ".");
  git(
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const expectedBase = git(repository, "rev-parse", "HEAD");
  const options = {
    repository,
    workRoot,
    author: { name: "Fixture", email: "fixture@example.invalid" },
    allowedFiles: [file],
    verification: [{ command: process.execPath, args: ["--check", file] }],
  };
  const api = createJiraFixGit(options);
  const proposal = {
    taskId: "fix-fixture",
    ticketKey: "TEST-7",
    rootCause: "Confirmed a stale constant",
    expectedBase,
    replacements: [{ path: file, before: "value = 1", after: "value = 2" }],
  };
  return { root, repository, workRoot, file, java, api, options, proposal };
}
describe("isolated jira-fix Git boundary", () => {
  it("exact read-only review, actual syntax validation, detached commit + positive reconciliation; never executes proposed code/config or pushes", async () => {
    const f = fixture(),
      { api, proposal, repository, file, workRoot } = f;
    const marker = path.join(f.root, "executed"),
      hook = path.join(f.root, "hooks");
    fs.mkdirSync(hook);
    fs.writeFileSync(path.join(hook, "post-checkout"), "#!/bin/sh\ntouch '" + marker + "'\n", {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(hook, "pre-commit"), "#!/bin/sh\ntouch '" + marker + "'\n", {
      mode: 0o755,
    });
    git(repository, "config", "core.hooksPath", hook);
    git(repository, "remote", "add", "origin", "https://never-contact.example.invalid/project");
    fs.writeFileSync(path.join(repository, file), "dirty, user-owned changes\n");
    const dirty = git(repository, "status", "--porcelain=v1");
    const stagedBefore = fs.readFileSync(path.join(repository, ".git", "index"));
    vi.stubEnv("NODE_OPTIONS", "--require=" + path.join(f.root, "forbidden-preload.cjs"));
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.hooksPath");
    vi.stubEnv("GIT_CONFIG_VALUE_0", hook);
    const replacement = {
      ...proposal.replacements[0],
      after: `value = 2; throw new Error("script must not run")`,
    };
    const r = await api.review({ ...proposal, replacements: [replacement] });
    expect(fs.existsSync(workRoot)).toBe(false);
    expect(r.patch).toContain("diff --git a/" + file);
    expect(r.files).toEqual([file]);
    expect(await api.review({ ...proposal, replacements: undefined, patch: r.patch })).toEqual(r);
    const auth = vi.fn(() => undefined);
    await expect(
      api.applyAndVerify({ ...r, rootCause: "different" }, auth, "repair-op"),
    ).rejects.toThrow();
    await expect(
      api.applyAndVerify(
        r,
        () => {
          throw Error("denied");
        },
        "repair-op",
      ),
    ).rejects.toThrow("denied");
    expect(fs.existsSync(workRoot)).toBe(false);
    expect(auth).not.toHaveBeenCalled();
    const v = await api.applyAndVerify(r, auth, "repair-op");
    expect(v.verification).toHaveLength(1);
    expect(v.verification.every((x) => x.passed)).toBe(true);
    expect(JSON.stringify(v)).not.toContain(f.root);
    expect(await api.reconcileRepair(r, "repair-op")).toEqual(v);
    await expect(api.reconcileRepair(r, "other-operation")).rejects.toThrow();
    const rp = path.join(workRoot, v.workspaceId, "repo.git");
    expect(git(rp, "remote")).toBe("");
    expect(await api.reconcileCommit(r, v, "commit-op")).toBeNull();
    const c = await api.commit(r, v, "commit-op", auth);
    expect(c.parent).toBe(proposal.expectedBase);
    expect(git(rp, "rev-parse", "HEAD")).toBe(c.commitSha);
    expect(git(rp, "show", c.commitSha + ":" + file)).toContain("value = 2");
    expect(await api.reconcileCommit(r, v, "commit-op")).toEqual(c);
    await expect(api.reconcileCommit(r, v, "other-op")).rejects.toThrow();
    await expect(api.commit(r, v, "commit-op", auth)).rejects.toThrow();
    expect(auth).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(repository, ".git", "index"))).toEqual(stagedBefore);
    expect(git(repository, "rev-parse", "HEAD")).toBe(proposal.expectedBase);
    expect(git(repository, "status", "--porcelain=v1")).toBe(dirty);
    expect(fs.readFileSync(path.join(repository, file), "utf8")).toBe(
      "dirty, user-owned changes\n",
    );
    expect(fs.existsSync(marker)).toBe(false);
  }, process.platform === "win32" ? 60_000 : 15_000);
  it.each([true, false])(
    "runs every policy validator against isolated base-only dependencies; invalid=%s",
    async (invalid) => {
      const f = fixture(),
        dependency = "deps/check.mjs";
      fs.mkdirSync(path.join(f.repository, "deps"));
      const baseContent = invalid ? "export ??;\n" : "export const helper = true;\n";
      fs.writeFileSync(path.join(f.repository, dependency), baseContent);
      git(f.repository, "add", dependency);
      git(
        f.repository,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "add required dependency",
      );
      const expectedBase = git(f.repository, "rev-parse", "HEAD");
      // Dirty source content intentionally has the opposite validation result; it must never be read.
      const dirty = invalid ? "export const valid = true;\n" : "export ??;\n";
      fs.writeFileSync(path.join(f.repository, dependency), dirty);
      const api = createJiraFixGit({
        ...f.options,
        allowedFiles: [f.file, dependency],
        verification: [
          ...f.options.verification,
          { command: process.execPath, args: ["--check", dependency] },
        ],
      });
      const r = await api.review({ ...f.proposal, expectedBase });
      expect(r.files).toEqual([f.file]);
      if (invalid) {
        await expect(api.applyAndVerify(r, () => {}, "op")).rejects.toBeInstanceOf(
          FixGitVerificationError,
        );
        expect(await api.reconcileRepair(r, "op")).toBeNull();
        const isolated = path.join(f.workRoot, "fix-" + r.binding, "repo.git");
        expect(git(isolated, "rev-parse", "HEAD")).toBe(expectedBase);
      } else {
        const v = await api.applyAndVerify(r, () => {}, "op");
        expect(v.verification.map((x) => x.index)).toEqual([0, 1]);
        const workspace = path.join(f.workRoot, v.workspaceId);
        const stagedDependency = path.join(workspace, "checkout", dependency);
        expect(fs.readFileSync(stagedDependency, "utf8")).toBe(baseContent);
        fs.writeFileSync(stagedDependency, dirty);
        await expect(api.commit(r, v, "commit", () => {})).rejects.toThrow(
          "Verified workspace changed",
        );
        fs.writeFileSync(stagedDependency, baseContent);
        const c = await api.commit(r, v, "commit", () => {});
        expect(
          git(
            path.join(workspace, "repo.git"),
            "diff-tree",
            "--name-only",
            "--no-commit-id",
            "-r",
            c.commitSha,
          ),
        ).toBe(f.file);
      }
      expect(fs.readFileSync(path.join(f.repository, dependency), "utf8")).toBe(dirty);
      expect(git(f.repository, "rev-parse", "HEAD")).toBe(expectedBase);
    },
  );

  it("rejects invalid syntax as a verified failure, leaves partial private workspace and cannot commit/reconcile", async () => {
    const f = fixture(),
      r = await f.api.review({
        ...f.proposal,
        replacements: [{ path: f.file, before: "1", after: ")(" }],
      });
    await expect(f.api.applyAndVerify(r, () => {}, "op")).rejects.toBeInstanceOf(
      FixGitVerificationError,
    );
    expect(await f.api.reconcileRepair(r, "op")).toBeNull();
    expect(git(f.repository, "status", "--porcelain")).toBe("");
  });
  it.each(["content", "extra", "config", "symlink", "index"] as const)(
    "refuses %s changes after verification",
    async (kind) => {
      const f = fixture(),
        r = await f.api.review(f.proposal),
        v = await f.api.applyAndVerify(r, () => {}, "op");
      const scope = path.join(f.workRoot, v.workspaceId),
        ws = path.join(scope, "checkout"),
        rp = path.join(scope, "repo.git");
      if (kind === "content") fs.appendFileSync(path.join(ws, f.file), "// drift\n");
      if (kind === "extra") fs.writeFileSync(path.join(ws, ".ignored"), "unexpected\n");
      if (kind === "config")
        fs.appendFileSync(path.join(rp, "config"), "\n[core]\n hooksPath = /elsewhere\n");
      if (kind === "symlink") {
        fs.unlinkSync(path.join(ws, f.file));
        fs.symlinkSync(path.join(f.repository, f.file), path.join(ws, f.file));
      }
      if (kind === "index") {
        git(rp, "read-tree", v.baseHead);
      }
      const auth = vi.fn(() => undefined);
      await expect(f.api.commit(r, v, "commit-op", auth)).rejects.toThrow();
      expect(auth).not.toHaveBeenCalled();
    },
  );
  it("will not accept an edited local verification marker as evidence for another operation", async () => {
    const f = fixture(),
      r = await f.api.review(f.proposal),
      v = await f.api.applyAndVerify(r, () => {}, "original-repair");
    const file = path.join(f.workRoot, v.workspaceId, "verified.json"),
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.verified.operationId = "other-repair";
    fs.writeFileSync(file, JSON.stringify(data));
    await expect(f.api.reconcileRepair(r, "other-repair")).rejects.toThrow();
  });
  it("rejects path traversal, changed base, arbitrary argv, duplicated ambiguous edits and forged patch metadata", async () => {
    const f = fixture(),
      auth = vi.fn(() => undefined);
    expect(() =>
      createJiraFixGit({
        ...f.options,
        verification: [{ command: process.execPath, args: ["--eval", "globalThis.bad=true"] }],
      }),
    ).toThrow();
    expect(() => createJiraFixGit({ ...f.options, allowedFiles: ["../outside.mjs"] })).toThrow();
    expect(() =>
      createJiraFixGit({ ...f.options, workRoot: path.join(f.repository, "private") }),
    ).toThrow();
    const r = await f.api.review(f.proposal);
    for (const p of [
      r.patch.replace("--- a/src/input.mjs", "--- a/etc/escape.mjs"),
      r.patch.replace("value = 1", "missing"),
      r.patch.replace("@@ -1,1 +1,1 @@", "@@ -79,1 +79,1 @@"),
      r.patch.replace("--- a/src/input.mjs", "new mode 120000\n--- a/src/input.mjs"),
    ]) {
      await expect(
        f.api.review({ ...f.proposal, patch: p, replacements: undefined }),
      ).rejects.toThrow();
    }
    await expect(
      f.api.review({ ...f.proposal, replacements: [{ path: f.file, before: "o", after: "x" }] }),
    ).rejects.toThrow();
    git(
      f.repository,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "moved",
      "--allow-empty",
    );
    await expect(f.api.applyAndVerify(r, auth, "op")).rejects.toThrow();
    expect(auth).not.toHaveBeenCalled();
  });
  it.runIf(!!javac)(
    "validates actual self-contained Java, fails closed on missing Android API (no processors/classpath)",
    async () => {
      const f = fixture(),
        api = createJiraFixGit({
          ...f.options,
          allowedFiles: [f.java],
          verification: [{ command: javac!, args: [f.java] }],
        });
      const r = await api.review({
        ...f.proposal,
        replacements: [{ path: f.java, before: "return 1", after: "return 2" }],
      });
      const v = await api.applyAndVerify(r, () => {}, "java-op");
      expect(v.verification[0].passed).toBe(true);
      expect(fs.readdirSync(path.join(f.workRoot, v.workspaceId, "checkout", "src"))).toEqual([
        "Demo.java",
      ]);
      const missing = await api.review({
        ...f.proposal,
        taskId: "needs-sdk",
        replacements: [
          { path: f.java, before: "return 1", after: "return android.os.Build.VERSION.SDK_INT" },
        ],
      });
      await expect(api.applyAndVerify(missing, () => {}, "sdk-op")).rejects.toBeInstanceOf(
        FixGitVerificationError,
      );
    },
  );
});
