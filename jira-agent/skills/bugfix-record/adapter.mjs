import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess, requireValue, directory } from "../../src/io.mjs";

const request = JSON.parse(fs.readFileSync(0, "utf8"));
const input = path.join(request.runDir, `.record-${process.pid}.json`);
fs.writeFileSync(input, JSON.stringify(request), { flag: "wx", mode: 0o600 });
try {
  const script = fileURLToPath(new URL("./scripts/adapter.py", import.meta.url));
  const output = await runProcess(request.pythonCommand || "python", ["-B", script], { cwd: request.source.root, input: JSON.stringify(request), timeoutMs: request.timeoutMs ?? 120000 });
  requireValue(output.stdout.trim(), "record adapter returned empty output");
  process.stdout.write(output.stdout);
} finally { try { fs.unlinkSync(input); } catch { /* best effort */ } }
