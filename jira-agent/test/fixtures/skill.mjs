// Explicit local fixture, never contacts Jira, model accounts, mapping servers or devices.
import fs from "node:fs";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const log = "package=com.fixture.app versionName=2.3 versionCode=23 buildId=fixture23\nFATAL EXCEPTION: main\n";
const raw = input.artifacts?.find(file => file.kind === "log")?.path;
const citation = { path: raw, startLine: 1, endLine: 1, quote: log.split("\n")[0] };
let result;
switch (input.role) {
  case "download": {
    const file = input.outputDir + "/fixture.log";
    fs.writeFileSync(file, log);
    result = { ticket: { key: input.ticketKey, title: "Fixture crash", description: "Fixture only" }, files: [{ path: file, kind: "log", attachmentId: "fixture" }], unavailable: [] };
    break;
  }
  case "inspect":
    result = { builds: [{ id: "fixture23", packageName: "com.fixture.app", versionName: "2.3", versionCode: "23", buildId: "fixture23", logPaths: [raw], mappingRequired: false, decodeRequired: false, evidence: [citation] }], categories: ["crash"], videoPaths: [] };
    break;
  case "crash":
    result = { summary: "Fixture crash", hypotheses: [{ cause: "Fixture state", confidence: 0.5, evidence: [{ path: raw, startLine: 2, endLine: 2, quote: "FATAL EXCEPTION: main" }] }], videoEvidence: [], limitations: ["Not real Jira evidence"] };
    break;
  case "reconstruct":
    result = { scenario: { timeline: [{ event: "Fixture crash", evidenceRefs: [`${raw}:2-2`] }], preconditions: [], steps: ["Fixture"], expected: "No crash", actual: "Crash" }, reproduction: { status: "hypothesis", model: "Fixture state model", steps: ["Fixture"], testPlan: ["Node assertion"], limitations: ["No device"] } };
    break;
  case "repair":
    result = { patch: "diff --git a/value.mjs b/value.mjs\n--- a/value.mjs\n+++ b/value.mjs\n@@ -1 +1,2 @@\n-export const value = 1;\n+// Fixture: guard the closed state.\n+export const value = 2;\n", summary: "Fixture guard", rootCause: "Fixture only", comments: ["Guard state"], tests: ["Node value assertion"] };
    break;
  case "bugfix":
    result = { summary: "Fixture only", commitMessage: "fix: fixture guard", verificationSummary: "Parent ran Node", remainingRisks: ["No device"] };
    break;
  default: throw new Error("Fixture does not implement " + input.role);
}
console.log(JSON.stringify(result));
