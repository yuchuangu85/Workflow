import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { runProcess } from "../src/io.mjs";
import { SkillRunner } from "../src/skills.mjs";

const agentRoot = fileURLToPath(new URL("../", import.meta.url));
const script = path.join(agentRoot, "skills/jira-log-downloader/scripts/jira_log_downloader.py");
const username = "download-entry-fixture-user";
const token = "download-entry-fixture-token";

function fixtureEnv(env = process.env) {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^JIRA_/i.test(key))),
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONIOENCODING: "utf-8",
    JIRA_BASE_URL: "https://jira.example/team",
    JIRA_USERNAME: username,
    JIRA_TOKEN: token,
  };
}

function pythonAvailable(t, command) {
  const result = spawnSync(command, ["-c", "import sys; raise SystemExit(sys.version_info < (3, 9))"], { timeout: 10_000 });
  if (result.status === 0) return true;
  t.skip("Configured Python 3.9+ is required for downloader entry tests");
  return false;
}

test("configured downloader rejects malformed JSON requests without argparse exit=2", async t => {
  const config = loadConfig(path.join(agentRoot, "config.json"));
  if (!pythonAvailable(t, config.skills.download.command)) return;
  assert.equal(config.skills.download.args.length, 2);
  assert.equal(config.skills.download.args[0], "-B");
  assert.equal(path.resolve(config.skills.download.args[1]), script);
  for (const input of ["{", JSON.stringify({ protocol: "jira-agent.skill.v1", role: "download", ticketKey: "../invalid" })]) {
    await t.test(input === "{" ? "invalid JSON" : "invalid ticket request", () => {
      const result = spawnSync(config.skills.download.command, config.skills.download.args, {
        input, encoding: "utf8", env: fixtureEnv(), timeout: 10_000, maxBuffer: 64 * 1024,
      });
      assert.equal(result.status, 1, result.error?.message ?? result.stderr);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /usage:|required: defect_id/i);
      assert.ok(!result.stderr.includes(username) && !result.stderr.includes(token), "errors must not expose credentials");
    });
  }
});

test("configured downloader --help retains the positional CLI", t => {
  const config = loadConfig(path.join(agentRoot, "config.json"));
  if (!pythonAvailable(t, config.skills.download.command)) return;
  const result = spawnSync(config.skills.download.command, [...config.skills.download.args, "--help"], {
    encoding: "utf8", env: fixtureEnv(), timeout: 10_000, maxBuffer: 64 * 1024,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /usage: jira_log_downloader/);
  assert.match(result.stdout, /defect_id/);
  for (const option of ["--out", "--server", "--list-only"]) assert.ok(result.stdout.includes(option));
  assert.ok(!result.stdout.includes(username) && !result.stdout.includes(token));
});

const mockEntry = String.raw`
import importlib.util
import io
import json
import sys

def deny_network(event, args):
    if event in ("socket.connect", "socket.getaddrinfo"):
        raise AssertionError("Network is disabled in downloader entry tests")

sys.addaudithook(deny_network)
spec = importlib.util.spec_from_file_location("download_entry_fixture", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
sys.argv = [sys.argv[1]]
responses = []

class Response:
    status = 200
    headers = {"content-type": "application/json"}

    def __init__(self):
        issue = {"key": "TEST-12", "fields": {
            "summary": "Fixture issue", "description": "Fixture description", "attachment": []}}
        self.body = io.BytesIO(json.dumps(issue).encode("utf-8"))
        self.closed = False

    def read(self, size):
        assert 0 < size <= 4 * 1024 * 1024 + 1
        return self.body.read(size)

    def close(self):
        self.closed = True
        self.body.close()

def fetch(url, headers, timeout):
    assert url == "https://jira.example/team/rest/api/2/issue/TEST-12?fields=summary,description,attachment"
    assert 0 < timeout <= 300
    assert not responses, "Empty attachment inventory requires only the issue request"
    response = Response()
    responses.append(response)
    return response

module._skill_fetch = fetch
code = module.skill_main()
assert code == 0
assert len(responses) == 1 and responses[0].closed
raise SystemExit(code)
`;

test("SkillRunner parses one JSON success from the actual configured downloader with no network", async t => {
  const config = loadConfig(path.join(agentRoot, "config.json"));
  if (!pythonAvailable(t, config.skills.download.command)) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-download-entry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "local.properties"), `remote.sign.username=${username}\nremote.sign.password=${token}\n`);
  config.sourceRoot = root;
  config.commentServer = "https://jira.example/team";
  const input = {
    ticketKey: "TEST-12", outputDir: path.join(root, "raw"),
    limits: { maxFileBytes: 1024, maxTotalBytes: 2048 },
  };
  let calls = 0;
  const runner = new SkillRunner(config, {
    processRunner: async (command, args, options) => {
      calls++;
      assert.equal(command, config.skills.download.command);
      assert.equal(args.length, 2);
      assert.equal(args[0], "-B");
      assert.equal(path.resolve(args[1]), script);
      assert.deepEqual(JSON.parse(options.input), { protocol: "jira-agent.skill.v1", role: "download", ...input });
      assert.equal(options.env.JIRA_USERNAME, username);
      assert.equal(options.env.JIRA_TOKEN, token);
      const result = await runProcess(command, ["-B", "-c", mockEntry, script], {
        ...options, env: fixtureEnv(options.env), timeoutMs: 10_000, maxOutputBytes: 64 * 1024,
      });
      assert.equal(result.stderr, "");
      assert.ok(!result.stdout.includes(username) && !result.stdout.includes(token), "JSON must not expose credentials");
      return result;
    },
  });
  const output = await runner.call("download", input, { runDir: root });
  assert.equal(calls, 1);
  assert.deepEqual(Object.keys(output).sort(), ["files", "ticket", "unavailable"]);
  assert.deepEqual(output.ticket, { key: "TEST-12", title: "Fixture issue", description: "Fixture description" });
  assert.deepEqual(output.files, []);
  assert.equal(output.unavailable.length, 1);
  assert.equal(output.unavailable[0].name, "TEST-12");
  assert.match(output.unavailable[0].reason, /No Jira attachments/);
  const stage = JSON.parse(fs.readFileSync(path.join(root, "stages/001-download.json"), "utf8"));
  assert.deepEqual(stage.output, output);
  assert.equal(stage.role, "download");
});
