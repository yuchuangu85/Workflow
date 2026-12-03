import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = path.join(root, "jira-agent/skills/jira-log-downloader");
const destination = path.join(root, "packages/app-main/resources/jira-agent-skills/jira-log-downloader");
const manifest = {};
for (const relative of ["SKILL.md", "scripts/jira_log_downloader.py"]) {
  const original = path.join(source, relative);
  let data = fs.readFileSync(original);
  // Corporate transparent encryption is process-specific. Package verified plaintext,
  // never a ciphertext blob that happens to have a self-consistent SHA-256 manifest.
  if (data.subarray(0, 14).toString("ascii").startsWith("%TSD-Header")) {
    const recovered = spawnSync(process.platform === "win32" ? "python" : "python3", [
      "-I", "-B", "-c", "from pathlib import Path; import sys; sys.stdout.buffer.write(Path(sys.argv[1]).read_bytes())", original,
    ], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    if (recovered.status !== 0 || !recovered.stdout?.length || recovered.stdout.subarray(0, 14).toString("ascii").startsWith("%TSD-Header")) {
      throw new Error("Cannot package jira-log-downloader: plaintext resource unavailable");
    }
    data = recovered.stdout;
  }
  const output = path.join(destination, relative);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, data);
  manifest[relative] = createHash("sha256").update(data).digest("hex");
}
fs.writeFileSync(path.join(destination, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
