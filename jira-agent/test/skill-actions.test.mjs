import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("isolated Python skill actions preserve comments, records, and release safeguards", t => {
  const candidates = [...new Set([process.env.PYTHON, "python3", "python"].filter(Boolean))];
  const python = candidates.find(command => spawnSync(command, ["-c", "import sys; raise SystemExit(sys.version_info < (3, 9))"], { timeout: 10_000 }).status === 0);
  if (!python) {
    t.skip("Python 3.9+ is required for the imported skill script tests");
    return;
  }
  const suite = fileURLToPath(new URL("skill-actions.test.py", import.meta.url));
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
  delete env.JIRA_RELEASE_TEST_SCRIPT;
  delete env.JIRA_BUGFIX_TEST_SCRIPT;
  delete env.JIRA_RECORD_TEST_SCRIPT;
  const result = spawnSync(python, ["-B", suite], { encoding: "utf8", env, timeout: 30_000, maxBuffer: 1024 * 1024 });
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
});
