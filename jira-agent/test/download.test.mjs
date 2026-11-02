import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { Buffer } from "node:buffer";
import { downloadJira } from "../skills/jira-download/download.mjs";

const { Response, ReadableStream, TextEncoder, AbortController } = globalThis;

const roots = [];
const env = { JIRA_BASE_URL: "https://jira.example/team", JIRA_TOKEN: "fixture-only-token" };
const attachment = (id, filename, bytes = 3, content = `https://jira.example/secure/attachment/${id}/${filename}`) => ({ id, filename, size: bytes, content });

function fixture(attachments = [], description = "Evidence fixture") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jira-download-test-")));
  roots.push(root);
  const request = { ticketKey: "TEST-12", outputDir: path.join(root, "TEST-12"), limits: { maxFileBytes: 128, maxTotalBytes: 256 } };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes("/rest/api/2/issue/")) {
      return Response.json({ key: "TEST-12", fields: { summary: "Fixture issue", description, attachment: attachments } });
    }
    return new Response("abc");
  };
  return { root, request, calls, fetchImpl };
}

afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

test("downloads log and video attachments with explicit HTTPS authentication and stable filenames", async () => {
  const f = fixture([attachment("1", "main.log"), attachment("2", "recording.mp4")]);
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.deepEqual(result.ticket, { key: "TEST-12", title: "Fixture issue", description: "Evidence fixture" });
  assert.deepEqual(result.files.map(file => [path.basename(file.path), file.kind, file.attachmentId]), [
    ["1--main.log", "log", "1"], ["2--recording.mp4", "video", "2"],
  ]);
  assert.equal(result.unavailable.length, 0);
  assert.equal(f.calls[0].url, "https://jira.example/team/rest/api/2/issue/TEST-12?fields=summary,description,attachment");
  for (const call of f.calls) {
    assert.equal(call.options.redirect, "error");
    assert.equal(call.options.headers.authorization, "Bearer fixture-only-token");
  }
  for (const file of result.files) assert.equal(fs.readFileSync(file.path, "utf8"), "abc");
});

test("canonical download adapter covers every supported log and video extension", async () => {
  const formats = [
    ...["log", "txt", "gz", "zip", "7z", "tar", "tgz"].map(extension => [extension, "log"]),
    ...["mp4", "mov", "mkv", "webm", "avi", "m4v"].map(extension => [extension, "video"]),
  ];
  const f = fixture(formats.map(([extension], index) => attachment(String(index + 1), `evidence.${extension}`)));
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.deepEqual(result.files.map(file => file.kind), formats.map(([, kind]) => kind));
  assert.equal(result.unavailable.length, 0);
  for (const file of result.files) assert.equal(fs.readFileSync(file.path, "utf8"), "abc");
  assert.equal(fs.readdirSync(f.request.outputDir).length, formats.length);
});

test("uses Basic only with explicit username and does not return credentials", async () => {
  const f = fixture([attachment("1", "main.log")]);
  const result = await downloadJira(f.request, { env: { ...env, JIRA_USERNAME: "fixture@example.test" }, fetchImpl: f.fetchImpl });
  assert.equal(f.calls[0].options.headers.authorization, `Basic ${Buffer.from("fixture@example.test:fixture-only-token").toString("base64")}`);
  assert.doesNotMatch(JSON.stringify(result), /fixture-only-token|Basic|Bearer/);
});

test("refuses non-HTTPS and credential-bearing base URLs before network access", async () => {
  const f = fixture();
  for (const base of ["http://jira.example", "https://secret@jira.example", "https://jira.example?token=x", "https://jira.example/#fragment"]) {
    await assert.rejects(downloadJira(f.request, { env: { ...env, JIRA_BASE_URL: base }, fetchImpl: f.fetchImpl }), /HTTPS URL/);
  }
  assert.equal(f.calls.length, 0);
});

test("requires an explicit token and rejects invalid request paths, limits, or keys", async () => {
  const f = fixture();
  await assert.rejects(downloadJira(f.request, { env: { JIRA_BASE_URL: env.JIRA_BASE_URL }, fetchImpl: f.fetchImpl }), /JIRA_TOKEN/);
  for (const update of [{ ticketKey: "../TEST-12" }, { outputDir: "relative" }, { outputDir: `${f.root}/a/../TEST-12` }, { limits: { maxFileBytes: 0, maxTotalBytes: 100 } }]) {
    await assert.rejects(downloadJira({ ...f.request, ...update }, { env, fetchImpl: f.fetchImpl }));
  }
  assert.equal(f.calls.length, 0);
});

test("refuses symlink output directories and symlink ancestors without network", async () => {
  const f = fixture();
  const outside = path.join(f.root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, f.request.outputDir, "dir");
  await assert.rejects(downloadJira(f.request, { env, fetchImpl: f.fetchImpl }), /symlinks/);
  await assert.rejects(downloadJira({ ...f.request, outputDir: path.join(f.request.outputDir, "nested") }, { env, fetchImpl: f.fetchImpl }), /symlinks/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("never sends credentials to foreign-origin attachment URLs", async () => {
  const f = fixture([attachment("1", "main.log", 3, "https://evil.example/file.log"), attachment("2", "second.log", 3, "http://jira.example/file.log")]);
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.equal(f.calls.length, 1);
  assert.equal(result.files.length, 0);
  assert.equal(result.unavailable.length, 2);
  assert.match(result.unavailable[0].reason, /configured Jira origin/);
});

test("keeps description links and unsupported formats unavailable rather than downloading them", async () => {
  const f = fixture([attachment("1", "image.png")], "Logs at https://external.example/file.zip?token=secret");
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.equal(f.calls.length, 1);
  assert.equal(result.unavailable.length, 2);
  assert.equal(result.files.length, 0);
  assert.doesNotMatch(JSON.stringify(result.unavailable), /token=secret/);
});

test("returns raw archives as log evidence without extraction", async () => {
  const f = fixture([attachment("1", "logs.zip"), attachment("2", "logs.tar.gz"), attachment("3", "logs.7z")]);
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.equal(result.files.length, 3);
  assert.ok(result.files.every(file => file.kind === "log"));
  assert.equal(fs.readdirSync(f.request.outputDir).length, 3);
});

test("sanitizes attachment names and never lets Jira names escape the configured directory", async () => {
  const f = fixture([attachment("1", "../../main.log"), attachment("2", "..\\..\\recording.mp4")]);
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.deepEqual(result.files.map(file => path.basename(file.path)), ["1--main.log", "2--recording.mp4"]);
  assert.ok(result.files.every(file => path.dirname(file.path) === f.request.outputDir));
});

test("does not overwrite previously downloaded evidence or follow a destination symlink", async () => {
  const f = fixture([attachment("1", "main.log"), attachment("2", "second.log")]);
  fs.mkdirSync(f.request.outputDir);
  fs.writeFileSync(path.join(f.request.outputDir, "1--main.log"), "original");
  const outside = path.join(f.root, "outside.txt");
  fs.writeFileSync(outside, "outside");
  fs.symlinkSync(outside, path.join(f.request.outputDir, "2--second.log"));
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.equal(result.files.length, 0);
  assert.equal(result.unavailable.length, 2);
  assert.equal(f.calls.length, 1);
  assert.equal(fs.readFileSync(path.join(f.request.outputDir, "1--main.log"), "utf8"), "original");
  assert.equal(fs.readFileSync(outside, "utf8"), "outside");
});

test("enforces declared single-file and aggregate budgets", async () => {
  const f = fixture([attachment("1", "first.log", 129), attachment("2", "second.log"), attachment("3", "third.log")]);
  f.request.limits.maxTotalBytes = 5;
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].attachmentId, "2");
  assert.equal(result.unavailable.length, 2);
  assert.equal(f.calls.length, 2);
});

test("checks streamed bytes rather than trusting declared metadata and retains bounded partial evidence", async () => {
  const f = fixture([attachment("1", "main.log", 3)]);
  f.request.limits.maxFileBytes = 4;
  const fetchImpl = async (url, options) => {
    if (String(url).includes("/rest/api/2/issue/")) return f.fetchImpl(url, options);
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("abc")); controller.enqueue(new TextEncoder().encode("def")); controller.close(); } }));
  };
  const result = await downloadJira(f.request, { env, fetchImpl });
  assert.equal(result.files.length, 0);
  assert.match(result.unavailable[0].reason, /stream exceeds/);
  const names = fs.readdirSync(f.request.outputDir);
  assert.equal(names.length, 1);
  assert.match(names[0], /^\.partial-1-/);
  assert.equal(fs.readFileSync(path.join(f.request.outputDir, names[0]), "utf8"), "abc");
});

test("rejects content length or actual length inconsistent with configured limits and metadata", async () => {
  for (const response of [new Response("abcdef", { headers: { "content-length": "999" } }), new Response("ab")]) {
    const f = fixture([attachment("1", "main.log")]);
    const fetchImpl = async (url, options) => String(url).includes("/rest/api/2/issue/") ? f.fetchImpl(url, options) : response;
    const result = await downloadJira(f.request, { env, fetchImpl });
    assert.equal(result.files.length, 0);
    assert.equal(result.unavailable.length, 1);
  }
});

test("preserves successful earlier attachments when later downloads fail and redacts network exceptions", async () => {
  const f = fixture([attachment("1", "main.log"), attachment("2", "second.log")]);
  const fetchImpl = async (url, options) => {
    if (String(url).includes("/attachment/2/")) throw new Error("https://secret:fixture-only-token@jira.example failed");
    return f.fetchImpl(url, options);
  };
  const result = await downloadJira(f.request, { env, fetchImpl });
  assert.equal(result.files.length, 1);
  assert.equal(fs.readFileSync(result.files[0].path, "utf8"), "abc");
  assert.equal(result.unavailable.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /fixture-only-token|secret:/);
});

test("fails closed for mismatched issue identity, malformed metadata, and pre-aborted requests", async () => {
  const f = fixture();
  for (const value of [{ key: "OTHER-1", fields: { summary: "wrong" } }, { key: "TEST-12", fields: { summary: "title", attachment: {} } }]) {
    await assert.rejects(downloadJira(f.request, { env, fetchImpl: async () => Response.json(value) }));
  }
  const controller = new AbortController(); controller.abort();
  await assert.rejects(downloadJira(f.request, { env, fetchImpl: f.fetchImpl, signal: controller.signal }));
  assert.equal(f.calls.length, 0);
});

test("converts Jira ADF description into readable text and reports an empty inventory", async () => {
  const f = fixture([], { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Problem" }, { type: "hardBreak" }, { type: "text", text: "details" }] }] });
  const result = await downloadJira(f.request, { env, fetchImpl: f.fetchImpl });
  assert.equal(result.ticket.description, "Problem\ndetails\n");
  assert.equal(result.unavailable.length, 1);
  assert.match(result.unavailable[0].reason, /No Jira attachments/);
});
