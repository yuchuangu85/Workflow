import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const binding = path.join(root, "jira-agent/skills/workflow-llm-anr");
const upstream = path.join(root, "jira-agent/skills/llm-anr");
const destination = path.join(root, "packages/app-main/resources/jira-agent-skills/workflow-llm-anr");
const lock = JSON.parse(fs.readFileSync(path.join(binding, "upstream.json"), "utf8"));
const sha = buffer => createHash("sha256").update(buffer).digest("hex");
if (!/^[a-f0-9]{40}$/.test(lock.revision) || !Object.keys(lock.files).length) throw new Error("Invalid llm-anr source lock");
const files = new Map();
for (const [name, expected] of Object.entries(lock.files)) {
  if (!(name === "docs/event-log-tags-reference.md" || /^anr_evidence\/(?:[a-z_]+\/)*[a-z_]+\.py$/.test(name)) || !/^[a-f0-9]{64}$/.test(expected)) throw new Error("Invalid llm-anr module lock");
  const source = path.join(upstream, name);
  if (!fs.existsSync(source)) throw new Error(`Missing pinned llm-anr ${lock.revision}; initialize jira-agent/skills/llm-anr before building`);
  const diskBytes = fs.readFileSync(source);
  const raw = diskBytes.subarray(0, 14).toString("ascii").startsWith("%TSD-Header")
    ? execFileSync("git", ["-C", upstream, "show", `${lock.revision}:${name}`], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
    : diskBytes;
  const plaintext = Buffer.from(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw).replace(/\r\n/g, "\n"));
  if (sha(plaintext) !== expected) throw new Error(`llm-anr source changed: ${name} (expected ${lock.revision})`);
  files.set(name, plaintext);
}
const adapter = path.join(binding, "scripts/anr_adapter.py");
const adapterBytes = fs.readFileSync(adapter);
const adapterPlaintext = adapterBytes.subarray(0, 14).toString("ascii").startsWith("%TSD-Header")
  ? execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-B", "-c",
    "from pathlib import Path; import sys; sys.stdout.buffer.write(Path(sys.argv[1]).read_bytes())", adapter], { windowsHide: true })
  : adapterBytes;
new TextDecoder("utf-8", { fatal: true }).decode(adapterPlaintext);
files.set("anr_adapter.py", adapterPlaintext);
for (const [name, data] of files) {
  const target = path.join(destination, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
}
fs.writeFileSync(path.join(destination, "manifest.json"), JSON.stringify({ revision: lock.revision,
  files: Object.fromEntries([...files].map(([name, data]) => [name, sha(data)])) }, null, 2) + "\n");
