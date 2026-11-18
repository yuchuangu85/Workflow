// The standalone directory contains local config, tools with write privileges and a bin.
// Never point a desktop or CLI packager at that directory as a dependency.
import fs from "node:fs";
const output = new URL("../packages/jira-agent-kernel/dist/", import.meta.url);
fs.rmSync(output, {recursive:true, force:true});
for (const file of [
  "src/managed.mjs", "src/analysis.mjs", "src/crash.mjs", "src/evidence.mjs", "src/evidence-io.mjs", "src/schemas.mjs",
  "prompts/inspect.md", "prompts/crash.md", "prompts/general.md", "prompts/reconstruct.md", "skills/jira-crash/SKILL.md",
]) {
  const to = new URL(file, output);
  fs.mkdirSync(new URL(".", to), {recursive:true});
  fs.copyFileSync(new URL("../jira-agent/" + file, import.meta.url), to);
}
fs.copyFileSync(new URL("../packages/jira-agent-kernel/managed.d.ts", import.meta.url), new URL("managed.d.ts", output));
// CJS hosts on Node 22.5 must not use require(esm).
fs.writeFileSync(new URL("managed.cjs", output), 'exports.analyzePreparedEvidence = async options => (await import("./src/managed.mjs")).analyzePreparedEvidence(options);\n');
