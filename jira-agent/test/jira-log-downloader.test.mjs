import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("Jira log downloader resolves Pan shares safely and completely", t => {
  const candidates = [...new Set([process.env.PYTHON, "python3", "python"].filter(Boolean))];
  const python = candidates.find(command => spawnSync(command, ["-c", "import sys; raise SystemExit(sys.version_info < (3, 9))"], { timeout: 10_000 }).status === 0);
  if (!python) {
    t.skip("Python 3.9+ is required for the Jira log downloader tests");
    return;
  }
  const target = fileURLToPath(new URL("jira-log-downloader.test.py", import.meta.url));
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };
  const result = spawnSync(python, ["-B", target], { encoding: "utf8", env, timeout: 120_000, maxBuffer: 1024 * 1024 });
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
});
