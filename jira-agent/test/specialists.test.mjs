import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { crashContext } from "../src/crash.mjs";
import { registerFiles, validateInspection, excerpt } from "../src/evidence.mjs";
import { loadConfig, readSigningCredentials, systemDownloadRoot } from "../src/config.mjs";
import { SkillRunner } from "../src/skills.mjs";

const limits = { maxFileBytes: 1048576, maxTotalBytes: 4194304 };
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jira-specialists-")));
  t.after(async () => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

test("Crash context finds Java/native events with exact line citations and reports truncation", async t => {
  const root = fixture(t);
  const file = path.join(root, "main.log");
  fs.writeFileSync(file, "startup\nFATAL EXCEPTION: main\njava.lang.IllegalStateException: closed\n    at app.State.open(State.java:12)\ncleanup\nFatal signal 11 (SIGSEGV)\nAbort message: failed\n");
  const artifacts = await registerFiles(root, [{ path: file, kind: "log" }], limits);
  const context = await crashContext(artifacts, { radius: 2 });
  assert.equal(context.events.length, 3);
  for (const event of context.events) await excerpt(event, artifacts);
  const truncated = await crashContext(artifacts, { radius: 1, maxEvents: 1 });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.events.length, 1);
  await excerpt(truncated.events[0], artifacts);
});

test("unknown build fields allow plain analysis but cannot authorize ProGuard", async t => {
  const root = fixture(t);
  const file = path.join(root, "plain.log");
  fs.writeFileSync(file, "FATAL EXCEPTION: main\n");
  const artifacts = await registerFiles(root, [{ path: file, kind: "log" }], limits);
  const build = { id: "unknown", packageName: "", versionName: "", versionCode: "", buildId: "", logPaths: [file], evidence: [], mappingRequired: false, decodeRequired: false };
  const result = { builds: [build], categories: ["crash"], videoPaths: [] };
  await validateInspection(result, artifacts);
  build.mappingRequired = true;
  await assert.rejects(validateInspection(result, artifacts), /版本依据|精确身份/);
});

test("default Downloads is absolute and explicit configuration wins", t => {
  const root = fixture(t);
  assert.ok(path.isAbsolute(systemDownloadRoot()));
  const configFile = path.join(root, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ schemaVersion: 1, downloadRoot: "custom", skills: {}, verification: [] }));
  assert.equal(loadConfig(configFile).downloadRoot, path.join(root, "custom"));
});

test("write roles reject instruction-only executors", t => {
  const root = fixture(t);
  const file = path.join(root, "prompt.md");
  fs.writeFileSync(file, "pretend to write");
  for (const role of ["commit", "record", "comment", "transition", "mapping", "decode"]) {
    const configFile = path.join(root, "config.json");
    fs.writeFileSync(configFile, JSON.stringify({ schemaVersion: 1, skills: { [role]: { path: file } } }));
    assert.throws(() => loadConfig(configFile), /真实 command/);
  }
});

test("Jira credentials are read from project local.properties and only reach Jira adapters", async t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "local.properties"), "sdk.dir=C\:\\Android\r\nremote.sign.username=fixture.user\r\nremote.sign.password=pa\#ss\:word=1\r\n");
  assert.deepEqual(readSigningCredentials(root), { username: "fixture.user", password: "pa#ss:word=1" });
  assert.deepEqual(readSigningCredentials(path.join(root, "missing")), {});
  const seen = {};
  const config = { sourceRoot: root, commentServer: "https://jira.example", limits: { timeoutMs: 1000 }, skills: { download: { command: "fixture" }, inspect: { command: "fixture" } } };
  const runner = new SkillRunner(config);
  runner.processRunner = async (_command, _args, options) => { seen.env = options.env; return { stdout: JSON.stringify({ ticket: { key: "A-1", title: "", description: "" }, files: [], unavailable: [] }) }; };
  await runner.call("download", {});
  assert.equal(seen.env.JIRA_USERNAME, "fixture.user");
  assert.equal(seen.env.JIRA_TOKEN, "pa#ss:word=1");
  assert.equal(seen.env.JIRA_BASE_URL, process.env.JIRA_BASE_URL || "https://jira.example");
  runner.processRunner = async (_command, _args, options) => { seen.env = options.env; return { stdout: JSON.stringify({ builds: [], categories: [], videoPaths: [] }) }; };
  await runner.call("inspect", {});
  assert.equal(seen.env, undefined, "non-Jira roles must not receive the account");
});
