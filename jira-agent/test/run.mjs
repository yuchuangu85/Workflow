import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = fs.readdirSync(path.join(root, "test")).filter(name => name.endsWith(".test.mjs")).map(name => path.join(root, "test", name));
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], { stdio: "inherit", cwd: root });
process.exitCode = result.status ?? 1;
