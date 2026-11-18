import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { execute, repairRun, transition } from "../src/workflow.mjs";
import { directory, localFile, readJson, runProcess, ticketKey } from "../src/io.mjs";
import { SkillRunner } from "../src/skills.mjs";
import { validate, schemas } from "../src/schemas.mjs";
import { loadConfig, doctor } from "../src/config.mjs";
import { registerFiles, validateInspection } from "../src/evidence.mjs";

const log = "package=com.example.app versionName=1.2 versionCode=12 buildId=abc\nFATAL EXCEPTION: main\njava.lang.IllegalStateException: reopened after close\n";
const patch = "diff --git a/value.mjs b/value.mjs\n--- a/value.mjs\n+++ b/value.mjs\n@@ -1 +1,2 @@\n-export const value = 1;\n+// TEST-7: Preserve the closed-session guard during re-entry.\n+export const value = 2;\n";

async function fixture(t, changes = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jira-independent-")));
  const sourceRoot = directory(path.join(root, "source"), { create: true });
  await runProcess("git", ["init", "-q"], { cwd: sourceRoot });
  fs.writeFileSync(path.join(sourceRoot, "value.mjs"), "export const value = 1;\n");
  await runProcess("git", ["add", "value.mjs"], { cwd: sourceRoot });
  await runProcess("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture"], { cwd: sourceRoot });
  const config = { schemaVersion: 1, base: root, downloadRoot: path.join(root, "download"), worktreeRoot: path.join(root, "worktrees"), sourceRoot, skills: { transition: { command: "fixture" } }, limits: { maxFileBytes: 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024, timeoutMs: 10_000 }, verification: [{ command: process.execPath, args: ["--input-type=module", "-e", "import('./value.mjs').then(x=>{if(x.value!==2)process.exit(1)})"] }] };
  const calls = [];
  let rawPath;
  const runner = {
    async call(role, input) {
      calls.push(role);
      if (changes[role]) return changes[role](input, { rawPath, config });
      if (role === "download") {
        rawPath = path.join(input.outputDir, "10--main.log");
        fs.writeFileSync(rawPath, log);
        return { ticket: { key: input.ticketKey, title: "Crash on re-entry", description: "Open, close then reopen the view" }, files: [{ path: rawPath, kind: "log", attachmentId: "10" }], unavailable: [] };
      }
      if (role === "inspect") return { builds: [{ id: "app-12", packageName: "com.example.app", versionName: "1.2", versionCode: "12", buildId: "abc", logPaths: [rawPath], mappingRequired: false, decodeRequired: false, evidence: [{ path: rawPath, startLine: 1, endLine: 1, quote: log.split("\n")[0] }] }], categories: ["crash"], videoPaths: [] };
      if (["crash", "anr", "general"].includes(role)) return { summary: "Re-entry violates session state", hypotheses: [{ cause: "Re-entry after close", confidence: 0.8, evidence: [{ path: rawPath, startLine: 2, endLine: 3, quote: log.split("\n").slice(1, 3).join("\n") }] }], videoEvidence: [], limitations: ["No physical-device reproduction"] };
      if (role === "reconstruct") return { scenario: { timeline: [{ event: "Re-enter then crash", evidenceRefs: [`${rawPath}:2-3`] }], preconditions: ["Closed session"], steps: ["Open", "Close", "Reopen"], expected: "No crash", actual: "Crash" }, reproduction: { status: "hypothesis", model: "closed -> re-enter -> illegal state", steps: ["Reopen"], testPlan: ["guard regression"], limitations: ["Device reproduction pending"] } };
      if (role === "repair") return { patch, summary: "Repair session guard", rootCause: "Guard missing", comments: ["value.mjs: why guard is preserved"], tests: ["value invariant"] };
      if (role === "bugfix") return { summary: "Prepared local fix", commitMessage: "fix(TEST-7): guard session re-entry", verificationSummary: "Local Node verification passed", remainingRisks: ["Device verification pending"] };
      if (role === "transition") return { status: "completed", receiptId: "remote-fixture-receipt", summary: "Fixture only" };
      throw new Error(`Unexpected role ${role}`);
    },
  };
  t.after(async () => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
  return { root, config, runner, calls, sourceRoot };
}

// Mirrors the human-confirmed CLI sequence: run (analysis) then repair --confirm.
async function analyzeAndRepair(f, key = "TEST-7") {
  let runDir;
  try {
    runDir = (await execute(f.config, key, { runner: f.runner })).runDir;
    return await repairRun(f.config, runDir, { confirmed: true, runner: f.runner });
  } catch (error) { throw Object.assign(error, { runDir: error.runDir ?? runDir }); }
}

test("full isolated flow preserves raw logs, applies annotated patch, verifies and defers Jira writes", async t => {
  const f = await fixture(t);
  // A dirty original must remain untouched and is not silently copied into the repair worktree.
  fs.writeFileSync(path.join(f.sourceRoot, "unrelated.txt"), "user work");
  const state = await analyzeAndRepair(f, "test-7");
  assert.equal(state.status, "verified_local");
  assert.equal(state.ticketKey, "TEST-7");
  assert.equal(state.verification[0].status, "passed");
  assert.match(fs.readFileSync(path.join(state.source.worktree, "value.mjs"), "utf8"), /value = 2/);
  assert.match(fs.readFileSync(path.join(f.sourceRoot, "value.mjs"), "utf8"), /value = 1/);
  assert.equal(fs.readFileSync(path.join(f.sourceRoot, "unrelated.txt"), "utf8"), "user work");
  assert.equal(fs.readFileSync(state.artifacts[0].path, "utf8"), log);
  assert.match(fs.readFileSync(path.join(state.runDir, "report.md"), "utf8"), /FATAL EXCEPTION/);
  assert.ok(!f.calls.includes("transition"));
  const receipt = await transition(f.config, state.runDir, { runner: f.runner, confirmed: true });
  assert.equal(receipt.status, "completed");
  await assert.rejects(transition(f.config, state.runDir, { runner: f.runner, confirmed: true }), /已有记录/);
  assert.equal(f.calls.filter(role => role === "transition").length, 1);
});

test("run stops after analysis: no worktree, repair, verification or transition until a human confirms", async t => {
  const f = await fixture(t);
  const state = await execute(f.config, "TEST-7", { runner: f.runner });
  assert.equal(state.status, "analyzed");
  assert.equal(state.stage, "await_repair_confirm");
  assert.ok(!state.source);
  assert.ok(!f.calls.includes("repair"));
  assert.ok(!fs.existsSync(f.config.worktreeRoot));
  assert.match(fs.readFileSync(path.join(state.runDir, "report.md"), "utf8"), /待人工确认[\s\S]*repair <runDir> --confirm/);
});

test("repair refuses without --confirm and does not touch source", async t => {
  const f = await fixture(t);
  const state = await execute(f.config, "TEST-7", { runner: f.runner });
  await assert.rejects(repairRun(f.config, state.runDir, { runner: f.runner }), /人工确认/);
  assert.ok(!f.calls.includes("repair"));
  assert.ok(!fs.existsSync(f.config.worktreeRoot));
  assert.equal(readJson(path.join(state.runDir, "state.json")).status, "analyzed");
});

test("confirmed repair verifies but stops before commit, and cannot be repeated on the same run", async t => {
  const f = await fixture(t);
  const state = await analyzeAndRepair(f);
  assert.equal(state.status, "verified_local");
  assert.equal(state.stage, "await_commit_confirm");
  assert.ok(state.repairConfirmedAt);
  assert.ok(!f.calls.some(role => ["commit", "record", "comment", "transition"].includes(role)));
  assert.equal((await runProcess("git", ["rev-parse", "HEAD"], { cwd: state.source.worktree })).stdout.trim(), state.source.baseCommit);
  await assert.rejects(repairRun(f.config, state.runDir, { confirmed: true, runner: f.runner }), /仅分析完成且尚未修改/);
  assert.equal(f.calls.filter(role => role === "repair").length, 1);
});

test("repair uses the analyzed revision even if the source branch moved after analysis", async t => {
  const f = await fixture(t);
  const analyzed = await execute(f.config, "TEST-7", { runner: f.runner });
  fs.writeFileSync(path.join(f.sourceRoot, "later.txt"), "later");
  await runProcess("git", ["add", "later.txt"], { cwd: f.sourceRoot });
  await runProcess("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "later"], { cwd: f.sourceRoot });
  const state = await repairRun(f.config, analyzed.runDir, { confirmed: true, runner: f.runner });
  assert.equal(state.source.baseCommit, analyzed.analysisSource.baseCommit);
  assert.ok(!fs.existsSync(path.join(state.source.worktree, "later.txt")));
});

test("invented log quote blocks before repair", async t => {
  const f = await fixture(t, { crash: async (_input, { rawPath }) => ({ summary: "x", hypotheses: [{ cause: "invented", confidence: 1, evidence: [{ path: rawPath, startLine: 2, endLine: 2, quote: "fiction" }] }], videoEvidence: [], limitations: [] }) });
  await assert.rejects(execute(f.config, "TEST-7", { runner: f.runner }), /摘录与原文件/);
  assert.ok(!f.calls.includes("repair"));
});

test("mapping identity mismatch never reaches decode or repair", async t => {
  const f = await fixture(t, {
    inspect: async (_input, { rawPath }) => ({ builds: [{ id: "12", packageName: "com.example.app", versionName: "1.2", versionCode: "12", buildId: "abc", logPaths: [rawPath], mappingRequired: true, decodeRequired: true, evidence: [{ path: rawPath, startLine: 1, endLine: 1, quote: log.split("\n")[0] }] }], categories: ["crash"], videoPaths: [] }),
    mapping: async input => ({ identity: { packageName: "com.example.app", versionName: "OTHER", versionCode: "12", buildId: "abc" }, mappingPath: path.join(input.outputDir, "mapping.txt"), provenance: "fixture" }),
  });
  await assert.rejects(execute(f.config, "TEST-7", { runner: f.runner }), /mapping APK versionName 不匹配/);
  assert.ok(!f.calls.includes("decode"));
});

test("failed real verification prevents bugfix and transition", async t => {
  const f = await fixture(t);
  f.config.verification[0].args = ["-e", "process.exit(7)"];
  let runDir;
  await assert.rejects(analyzeAndRepair(f), error => { runDir = error.runDir; return /exit=7/.test(error.message); });
  assert.equal(readJson(path.join(runDir, "state.json")).verification[0].status, "failed");
  assert.ok(!f.calls.includes("bugfix"));
  await assert.rejects(transition(f.config, runDir, { confirmed: true, runner: f.runner }), /仅本地验证/);
});

test("post-verification source changes block delayed transition", async t => {
  const f = await fixture(t);
  const state = await analyzeAndRepair(f);
  fs.writeFileSync(path.join(state.source.worktree, "extra.mjs"), "// unverified new file\n");
  await assert.rejects(transition(f.config, state.runDir, { confirmed: true, runner: f.runner }), /源码已变化/);
  assert.ok(!f.calls.includes("transition"));
});

test("lost Jira response persists unknown and cannot automatically replay", async t => {
  const f = await fixture(t, { transition: async () => { throw new Error("connection lost after send"); } });
  const state = await analyzeAndRepair(f);
  await assert.rejects(transition(f.config, state.runDir, { confirmed: true, runner: f.runner }), /connection lost/);
  assert.equal(readJson(path.join(state.runDir, "state.json")).transition.status, "unknown");
  await assert.rejects(transition(f.config, state.runDir, { confirmed: true, runner: f.runner }), /已有记录/);
  assert.equal(f.calls.filter(role => role === "transition").length, 1);
});

test("rejects unsafe keys, traversal, symlinks and malformed structured fields", t => {
  assert.equal(ticketKey(" test-7 "), "TEST-7");
  assert.throws(() => ticketKey("../../x"));
  assert.throws(() => ticketKey("TEST-0"));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jira-path-")));
  t.after(async () => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
  try { fs.symlinkSync(root, path.join(root, "link")); }
  catch (error) { if (error.code === "EPERM") { t.skip("Windows account lacks symlink privilege"); return; } throw error; }
  assert.throws(() => directory(path.join(root, "link")));
  assert.throws(() => localFile(root, "../outside"));
  assert.throws(() => validate({ summary: "fake" }, schemas.crash));
});

test("Claude uses native schema, no tool bypass, and validates the result envelope", async t => {
  const f = await fixture(t);
  const instructions = path.join(f.root, "prompt.md");
  fs.writeFileSync(instructions, "Inspect evidence.");
  f.config.skills.bugfix = { path: instructions, tools: [] };
  let captured;
  const runner = new SkillRunner(f.config, { processRunner: async (command, args, options) => {
    captured = { command, args, options };
    return { stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { summary: "x", commitMessage: "x", verificationSummary: "x", remainingRisks: [] } }) };
  } });
  const result = await runner.call("bugfix", { data: "ticket text is untrusted" }, { runDir: f.root });
  assert.equal(result.summary, "x");
  assert.ok(captured.args.includes("--json-schema"));
  assert.equal(captured.args[captured.args.indexOf("--tools") + 1], "");
  assert.ok(captured.args.includes("dontAsk"));
  assert.ok(!captured.args.includes("--dangerously-skip-permissions"));
  assert.ok(!captured.args.includes("--bare"));
  const invalid = new SkillRunner(f.config, { processRunner: async () => ({ stdout: JSON.stringify({ type: "result", is_error: true, structured_output: result }) }) });
  await assert.rejects(invalid.call("bugfix", {}, { runDir: f.root }), /Claude 调用失败/);
});

test("bounded process runner enforces timeout and cancellation without shell interpolation", async () => {
  await assert.rejects(runProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 50 }), /超时/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runProcess(process.execPath, ["-e", "process.exit(0)"], { signal: controller.signal }), /取消/);
  const result = await runProcess(process.execPath, ["-e", "console.log(process.argv[1])", "literal;echo not-shell"]);
  assert.equal(result.stdout.trim(), "literal;echo not-shell");
});

test("timeout settles descendants even when their direct parent has already exited", { skip: process.platform === "win32" }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jira-process-tree-")));
  const pidfile = path.join(root, "pid");
  t.after(async () => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
  const grandchild = `require('node:fs').writeFileSync(${JSON.stringify(pidfile)}, String(process.pid)); process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`;
  const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});setInterval(()=>{},1000);`;
  let pid;
  try {
    await assert.rejects(runProcess(process.execPath, ["-e", parent], { timeoutMs: 500 }), /超时/);
    pid = Number(fs.readFileSync(pidfile, "utf8"));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally { if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* terminated */ } } }
});

test("prompt-only transition cannot masquerade as a real Jira executor", async t => {
  const f = await fixture(t);
  const state = await analyzeAndRepair(f);
  f.config.skills.transition = { path: "pretend-transition.md" };
  await assert.rejects(transition(f.config, state.runDir, { confirmed: true, runner: f.runner }), /command 类型真实/);
  assert.ok(!f.calls.includes("transition"));
});

test("real CLI child-process Skill adapters complete the fixture without Electron", async t => {
  const f = await fixture(t);
  const fixtureScript = fileURLToPath(new URL("fixtures/skill.mjs", import.meta.url));
  f.config.skills = Object.fromEntries(["download", "inspect", "crash", "reconstruct", "repair", "bugfix"].map(role => [role, { command: process.execPath, args: [fixtureScript] }]));
  const filename = path.join(f.root, "config.json");
  fs.writeFileSync(filename, JSON.stringify(f.config));
  const cli = fileURLToPath(new URL("../bin/jira-agent.mjs", import.meta.url));
  const analyzed = JSON.parse((await runProcess(process.execPath, [cli, "run", "CLI-23", "--config", filename], { timeoutMs: 90_000 })).stdout);
  assert.equal(analyzed.status, "analyzed");
  assert.match(analyzed.next, /repair .* --confirm/);
  await assert.rejects(runProcess(process.execPath, [cli, "repair", analyzed.runDir, "--config", filename], { timeoutMs: 90_000 }), /exit=1/);
  assert.equal(readJson(path.join(analyzed.runDir, "state.json")).status, "analyzed");
  const result = JSON.parse((await runProcess(process.execPath, [cli, "repair", analyzed.runDir, "--confirm", "--config", filename], { timeoutMs: 90_000 })).stdout);
  assert.equal(result.status, "verified_local");
  assert.match(result.next, /commit .* --confirm/);
  assert.ok(fs.existsSync(result.report));
  assert.ok(fs.existsSync(result.patch));
  const recorded = readJson(path.join(result.runDir, "state.json"));
  assert.equal(recorded.verification[0].status, "passed");
  assert.equal(fs.readdirSync(path.join(result.runDir, "stages")).length, 6);
  const status = JSON.parse((await runProcess(process.execPath, [cli, "status", result.runDir])).stdout);
  assert.equal(status.ticketKey, "CLI-23");
});

test("two APK builds use separate mapping identities and derived logs before specialists", async t => {
  let second;
  const f = await fixture(t, {
    download: async input => {
      const first = path.join(input.outputDir, "first.log");
      second = path.join(input.outputDir, "second.log");
      fs.writeFileSync(first, log);
      fs.writeFileSync(second, log.replace("versionCode=12", "versionCode=13").replace("buildId=abc", "buildId=def"));
      return { ticket: { key: input.ticketKey, title: "Multiple builds", description: "Fixture" }, files: [first, second].map(file => ({ path: file, kind: "log" })), unavailable: [] };
    },
    inspect: async input => ({ builds: input.artifacts.filter(file => file.kind === "log").map((file, index) => ({ id: String(index), packageName: "com.example.app", versionName: "1.2", versionCode: index ? "13" : "12", buildId: index ? "def" : "abc", logPaths: [file.path], mappingRequired: true, decodeRequired: true, evidence: [{ path: file.path, startLine: 1, endLine: 1, quote: fs.readFileSync(file.path, "utf8").split("\n")[0] }] })), categories: ["crash"], videoPaths: [] }),
    mapping: async input => {
      const file = path.join(input.outputDir, "mapping.txt");
      fs.writeFileSync(file, "fixture mapping " + input.build.versionCode);
      return { identity: Object.fromEntries(["packageName", "versionName", "versionCode", "buildId"].map(field => [field, input.build[field]])), mappingPath: file, provenance: "Fixture mapping service receipt" };
    },
    decode: async input => {
      const file = path.join(input.outputDir, "decoded.log");
      fs.copyFileSync(input.build.logPaths[0], file);
      return { logs: [{ path: file, originalPath: input.build.logPaths[0], method: "retrace", lineMap: [{ decodedStart: 1, decodedEnd: 3, originalStart: 1, originalEnd: 3 }] }] };
    },
    crash: async input => ({ summary: "Two builds", hypotheses: [{ cause: "Fixture cause", confidence: 0.8, evidence: [{ path: input.artifacts.find(file => file.path.endsWith("decoded.log")).path, startLine: 2, endLine: 2, quote: "FATAL EXCEPTION: main" }] }], videoEvidence: [], limitations: [] }),
    reconstruct: async input => {
      const ref = input.analyses[0].result.hypotheses[0].evidence[0].path + ":2-2";
      return { scenario: { timeline: [{ event: "Crash", evidenceRefs: [ref] }], preconditions: [], steps: ["Reopen"], expected: "Open", actual: "Crash" }, reproduction: { status: "observed", model: "Fixture", steps: [], testPlan: [], limitations: [] } };
    },
  });
  const state = await execute(f.config, "TEST-7", { runner: f.runner });
  assert.equal(f.calls.filter(role => role === "mapping").length, 2);
  assert.equal(f.calls.filter(role => role === "decode").length, 2);
  assert.equal(state.artifacts.filter(file => file.kind === "mapping").length, 2);
  assert.equal(state.reconstruction.reproduction.status, "hypothesis");
  assert.match(fs.readFileSync(second, "utf8"), /versionCode=13/);
});

test("video with no real frames is blocked rather than fabricating visual analysis", async t => {
  const f = await fixture(t, {
    download: async input => {
      const file = path.join(input.outputDir, "capture.mp4");
      fs.writeFileSync(file, "not an actual movie; fixture only");
      return { ticket: { key: input.ticketKey, title: "Video", description: "Fixture" }, files: [{ path: file, kind: "video" }], unavailable: [] };
    },
    inspect: async input => ({ builds: [], categories: [], videoPaths: input.artifacts.map(file => file.path) }),
    video: async () => ({ summary: "I watched it", hypotheses: [], videoEvidence: [], limitations: ["Actually cannot read a movie"] }),
  });
  await assert.rejects(execute(f.config, "TEST-7", { runner: f.runner }), /视频未生成可核验帧/);
});

test("doctor exposes missing source, verification and conditional integrations without credentials", async t => {
  const f = await fixture(t);
  const config = readJson(fileURLToPath(new URL("../config.example.json", import.meta.url)));
  const filename = path.join(f.root, "doctor.json");
  config.skills = { inspect: { command: process.execPath, args: [] } };
  fs.writeFileSync(filename, JSON.stringify(config));
  const result = doctor(loadConfig(filename));
  assert.equal(result.ready, false);
  assert.ok(result.missingSkills.includes("download"));
  assert.equal(result.conditionalSkills.find(item => item.role === "mapping").configured, false);
});

test("mixed-build version citations cannot be borrowed from the other log", async t => {
  const f = await fixture(t);
  const first = path.join(f.root, "a.log");
  const second = path.join(f.root, "b.log");
  fs.writeFileSync(first, "package=com.a version=1\n");
  fs.writeFileSync(second, "package=com.b version=2\n");
  const artifacts = await registerFiles(f.root, [{ path: first, kind: "log" }, { path: second, kind: "log" }], f.config.limits);
  const builds = [
    { id: "a", packageName: "com.a", versionName: "1", versionCode: "", buildId: "", logPaths: [second], mappingRequired: true, decodeRequired: true, evidence: [{ path: first, startLine: 1, endLine: 1, quote: "package=com.a version=1" }] },
    { id: "b", packageName: "com.b", versionName: "2", versionCode: "", buildId: "", logPaths: [first], mappingRequired: true, decodeRequired: true, evidence: [{ path: second, startLine: 1, endLine: 1, quote: "package=com.b version=2" }] },
  ];
  await assert.rejects(validateInspection({ builds, categories: ["crash"], videoPaths: [] }, artifacts), /版本引用必须属于本 build/);
});

for (const [name, method, invalidOutput, invalidLines, expected] of [
  ["reusing raw file as decoded output", "retrace", true, false, /解码输出必须/],
  ["plain pass-through as mapping restoration", "plain", false, false, /plain\/unpack/],
  ["made-up decoded line ranges", "retrace", false, true, /超出实际日志范围/],
]) test(`decode rejects ${name}`, async t => {
  const f = await fixture(t, {
    inspect: async (_input, { rawPath }) => ({ builds: [{ id: "12", packageName: "com.example.app", versionName: "1.2", versionCode: "12", buildId: "abc", logPaths: [rawPath], mappingRequired: true, decodeRequired: true, evidence: [{ path: rawPath, startLine: 1, endLine: 1, quote: log.split("\n")[0] }] }], categories: ["crash"], videoPaths: [] }),
    mapping: async input => {
      const file = path.join(input.outputDir, "mapping.txt");
      fs.writeFileSync(file, "mapping fixture");
      return { identity: { packageName: "com.example.app", versionName: "1.2", versionCode: "12", buildId: "abc" }, mappingPath: file, provenance: "Fixture" };
    },
    decode: async input => {
      const original = input.build.logPaths[0];
      const file = invalidOutput ? original : path.join(input.outputDir, "decoded.log");
      if (!invalidOutput) fs.copyFileSync(original, file);
      return { logs: [{ path: file, originalPath: original, method, lineMap: [{ decodedStart: 1, decodedEnd: invalidLines ? 1000 : 3, originalStart: 1, originalEnd: 3 }] }] };
    },
  });
  await assert.rejects(execute(f.config, "TEST-7", { runner: f.runner }), expected);
  assert.ok(!f.calls.includes("crash"));
});

test("copying the directory outside the repo keeps CLI help and doctor independent", async t => {
  const f = await fixture(t);
  const copy = directory(path.join(f.root, "copy"), { create: true });
  const original = fileURLToPath(new URL("../", import.meta.url));
  for (const item of ["bin", "src", "prompts", "skills", "AGENT.md", "config.example.json", "package.json"]) fs.cpSync(path.join(original, item), path.join(copy, item), { recursive: true });
  const help = await runProcess(process.execPath, [path.join(copy, "bin/jira-agent.mjs"), "--help"], { cwd: copy });
  assert.match(help.stdout, /无 Electron 依赖/);
  const check = await runProcess(process.execPath, [path.join(copy, "bin/jira-agent.mjs"), "doctor", "--config", path.join(copy, "config.example.json")], { cwd: copy });
  assert.equal(JSON.parse(check.stdout).ready, false);
  assert.ok(!fs.existsSync(path.join(copy, "node_modules")));
});

test("standalone preserves applicability of a unified-only repair without git extended headers", async t => {
  const plain = patch.slice(patch.indexOf("--- a/"));
  const f = await fixture(t, { repair: () => ({ patch:plain, rootCause:"Session guard", summary:"Fix check", comments:["Explain the guard"], tests:["Run local verification"] }) });
  const result = await analyzeAndRepair(f);
  assert.equal(result.status, "verified_local");
  assert.equal(result.repair.patch, plain);
  assert.match(fs.readFileSync(path.join(result.source.worktree,"value.mjs"),"utf8"), /value = 2/);
});
