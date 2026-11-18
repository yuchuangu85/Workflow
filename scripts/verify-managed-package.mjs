// Validate and run the installed artifact, not the original workspace module.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const app = fs.realpathSync(process.argv[2]);
const lookup = createRequire(path.join(app, "package.json"));
const entry = lookup.resolve("@workflow/independent-jira-agent/managed");
const kernel = path.resolve(path.dirname(entry), "..");
const source = new URL("../packages/jira-agent-kernel/dist/", import.meta.url);
const packed = fs.readdirSync(path.join(kernel, "dist"), {recursive:true}).filter(f => fs.lstatSync(path.join(kernel, "dist", f)).isFile()).sort();
// electron-builder strips TS declarations from all dependencies. They are part
// of the CLI npm package, not part of the desktop runtime.
const desktop = process.argv[3] === "--desktop";
const expected = fs.readdirSync(source, {recursive:true}).filter(f =>
  fs.lstatSync(new URL(f,source)).isFile() && !(desktop && f.endsWith(".d.ts"))).sort();
assert.deepEqual(fs.readdirSync(kernel).sort(), ["dist", "package.json"], "unexpected kernel package contents");
assert.deepEqual(packed, expected, "packaged kernel omits/adds files");
for (const f of expected) assert.ok(fs.readFileSync(new URL(f,source)).equals(fs.readFileSync(path.join(kernel,"dist",f))), "packaged kernel mismatch: " + f);
for (const forbidden of ["config.json", "config.example.json", "bin", "src/actions.mjs", "skills", "dist/src/workflow.mjs", "dist/src/config.mjs", "dist/src/io.mjs"]) assert.ok(!fs.existsSync(path.join(kernel, forbidden)), "standalone/private resource included: " + forbidden);
const workRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "managed-package-")));
try {
  const text = "FATAL EXCEPTION: main\njava.lang.IllegalStateException: fixture\n    at com.example.Main.open(Main.java:42)\n";
  const result = await lookup("@workflow/independent-jira-agent/managed").analyzePreparedEvidence({
    ticket:{key:"TEST-1",title:"Fixture",description:""}, workRoot,
    evidence:[{id:"log-1",text,sha256:createHash("sha256").update(text).digest("hex")}],
  });
  assert.match(result.report,/log-1:1-3/);
  console.log("Verified managed Jira analysis closure and local read-only crash recognition.");
} finally { fs.rmSync(workRoot, {recursive:true,force:true}); }
