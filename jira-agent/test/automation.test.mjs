import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { execute, repairRun } from "../src/workflow.mjs";
import { commitRun } from "../src/actions.mjs";
import { SkillRunner } from "../src/skills.mjs";
import { runProcess, readJson } from "../src/io.mjs";

const agent = fileURLToPath(new URL("../", import.meta.url));
async function fixture(t, commentFailure = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jira-auto-")));
  const source = path.join(root, "source");
  fs.mkdirSync(source);
  const git = args => runProcess("git", args, { cwd: source });
  await git(["init", "-q"]);
  await git(["config", "user.name", "Fixture"]);
  await git(["config", "user.email", "fixture@example.invalid"]);
  fs.writeFileSync(path.join(source, "value.mjs"), "export const value = 1;\n");
  await git(["add", "value.mjs"]);
  await git(["-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture"]);
  const config = { base: agent, sourceRoot: source, downloadRoot: path.join(root, "download"), worktreeRoot: path.join(root, "worktrees"), pythonCommand: "python", limits: { maxFileBytes: 1048576, maxTotalBytes: 4194304, timeoutMs: 30000 }, verification: [{ command: process.execPath, args: ["--input-type=module", "-e", "import('./value.mjs').then(x=>{if(x.value!==2)process.exit(1)})"] }], skills: {} };
  for (const role of ["download", "inspect", "crash", "reconstruct", "repair", "bugfix"]) config.skills[role] = { command: process.execPath, args: [path.join(agent, "test/fixtures/skill.mjs")] };
  config.skills.commit = { command: "python", args: ["-B", path.join(agent, "skills/git-commit/scripts/commit.py")] };
  config.skills.record = { command: "python", args: ["-B", path.join(agent, "skills/bugfix-record/scripts/adapter.py")] };
  config.skills.comment = { command: "fixture" };
  const actual = new SkillRunner(config);
  const calls = [];
  const runner = { async call(role, input, options) {
    calls.push(role);
    if (role === "comment") {
      if (commentFailure) throw new Error("lost comment response");
      return { status: "completed", commentId: "123", summary: "Mock Jira comment only" };
    }
    return actual.call(role, input, options);
  } };
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  return { root, config, runner, calls, source, git };
}

async function verifiedRun(f) {
  const analyzed = await execute(f.config, "CLI-23", { runner: f.runner });
  return (await repairRun(f.config, analyzed.runDir, { confirmed: true, runner: f.runner })).runDir;
}

test("confirmed commit step commits real isolated code, records it and comments without release", async t => {
  const f = await fixture(t);
  const before = (await f.git(["rev-parse", "HEAD"])).stdout.trim();
  fs.writeFileSync(path.join(f.source, "user.txt"), "untouched");
  const run = await verifiedRun(f);
  assert.ok(!f.calls.some(role => ["commit", "record", "comment"].includes(role)), "repair must stop before commit");
  await assert.rejects(commitRun(f.config, run, { runner: f.runner }), /人工确认/);
  assert.ok(!f.calls.includes("commit"));
  const state = await commitRun(f.config, run, { confirmed: true, runner: f.runner });
  assert.equal(state.status, "completed_local");
  assert.equal(state.stage, "await_transition");
  assert.match(state.commitSha, /^[0-9a-f]{40}$/);
  assert.deepEqual(f.calls.slice(-3), ["commit", "record", "comment"]);
  assert.equal((await f.git(["rev-parse", "HEAD"])).stdout.trim(), before);
  assert.match(fs.readFileSync(path.join(f.source, "value.mjs"), "utf8"), /value = 1/);
  assert.equal(fs.readFileSync(path.join(f.source, "user.txt"), "utf8"), "untouched");
  assert.ok(fs.readFileSync(state.actions.record.bugfixFile, "utf8").includes(state.commitSha));
  assert.equal(state.actions.comment.commentId, "123");
  assert.ok(!f.calls.includes("transition"));
  await assert.rejects(commitRun(f.config, run, { confirmed: true, runner: f.runner }), /仅修改并验证通过/);
  assert.equal(f.calls.filter(role => role === "commit").length, 1);
  assert.equal(f.calls.filter(role => role === "comment").length, 1);
});

test("lost comment response persists unknown and re-running commit does not replay any action", async t => {
  const f = await fixture(t, true);
  const run = await verifiedRun(f);
  await assert.rejects(commitRun(f.config, run, { confirmed: true, runner: f.runner }), /lost comment/);
  const state = readJson(path.join(run, "state.json"));
  assert.equal(state.status, "blocked");
  assert.equal(state.actions.commit.status, "completed");
  assert.equal(state.actions.record.status, "completed");
  assert.equal(state.actions.comment.status, "unknown");
  await assert.rejects(commitRun(f.config, run, { confirmed: true, runner: f.runner }), /禁止自动重发/);
  assert.equal(f.calls.filter(role => role === "commit").length, 1);
  assert.equal(f.calls.filter(role => role === "comment").length, 1);
});
