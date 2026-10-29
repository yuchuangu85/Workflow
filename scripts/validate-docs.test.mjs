import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

const validator = fileURLToPath(new URL("./validate-docs.mjs", import.meta.url));

function write(root, relative, text) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "validate-docs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const differences = [
    "\u5e38\u91cf\u4e2d\u672a\u6ce8\u518c handler",
    "\u5df2\u6ce8\u518c\u4f46\u672a\u8fdb\u5165 CHANNELS",
    "TOPICS \u4e2d\u5c1a\u65e0\u751f\u4ea7\u53d1\u9001\u70b9",
    "\u5df2\u6709\u751f\u4ea7\u53d1\u9001\u70b9\u4f46\u672a\u8fdb\u5165 TOPICS",
  ].map((label) => `- ${label}\uff1a\u65e0`);
  const testSummary = ["\u5355\u5143", "\u96c6\u6210", "E2E"].map(
    (label) => `${label}\u7528\u4f8b\uff081 \u6761\uff09`,
  );
  const docs = {
    "docs/guide.md":
      "# Guide\n\n## Details\n\n[Home](../README.md#fixture)\n[Module](../packages/example/README.md#module)\n[Context](../CONTEXT.md#context)\n",
    "docs/contracts/config-schema-spec.md": "# Configuration\n",
    "docs/contracts/ipc-protocol-spec.md": [
      "# IPC",
      "| E_TEST | Test error |",
      ...differences,
      "",
    ].join("\n"),
    "docs/contracts/error-code-spec.md": "# Error Codes\n\n| E_TEST | Test error |\n",
    "docs/contracts/skill-variable-catalog.md":
      "# Variables\n\n## 2. Variables scope=all\n\n| $test.value | string | Test value |\n",
    "docs/quality/test-case-catalog.md": [
      "# Test Cases",
      ...testSummary,
      "| U-UNIT-1 | Unit case |",
      "| I-INTEGRATION-1 | Integration case |",
      "| E2E-1 | End-to-end case |",
      "",
    ].join("\n"),
    "docs/design/task-queue-concurrency.md": "# Task Queue\n\nplanned\n",
    "docs/design/task-scheduler-design.md": "# Task Scheduler\n\nplanned\n",
    "docs/quality/evaluation-benchmark.md": "# Evaluation\n\nplanned\n",
    "docs/governance/case-library-governance.md": "# Case Library\n\nplanned\n",
  };
  const files = {
    ...docs,
    "docs/README.md": [
      "# Documentation",
      ...Object.keys(docs).map((file) => `[Document](${path.posix.relative("docs", file)})`),
      "",
    ].join("\n"),
    "README.md":
      "# Fixture\n\n[Docs](docs/guide.md#details)\n[Context](CONTEXT.md#context)\n[Module](packages/example/README.md#module)\n[Contract](packages/example/CLOUD-CONTRACT.md#contract)\n",
    "AGENTS.md": "# Agents\n\n[Docs](docs/guide.md#details)\n",
    "CONTEXT.md": "# Context\n",
    "DESIGN.md": "# Design\n",
    "NOTES.md": "# Notes\n",
    "packages/example/README.md":
      "# Module\n\n[Docs](../../docs/guide.md#details)\n[Home](../../README.md#fixture)\n",
    "packages/example/CLOUD-CONTRACT.md": "# Contract\n",
    "packages/other/README.md": "# Other Module\n",
    "packages/shared-ipc/src/protocol.ts": 'export type ErrorCode = "E_TEST";\n',
    "packages/shared-ipc/src/channels.ts": [
      'export const CHANNELS = { run: "test.run" };',
      'export const TOPICS = { changed: "test.changed" };',
      "export const CHANNEL_NAME_PATTERN = /./;",
      "",
    ].join("\n"),
    "packages/app-main/src/handlers.ts":
      'ipcMain.handle("test.run", () => {});\nonEvent("test.changed", {});\n',
    "packages/skill-engine/src/catalog.ts": [
      "export const VARIABLE_CATALOG = {",
      '  "test.value": { type: S, scope: "all" },',
      "};",
      "export function isKnownVariable() {}",
      "",
    ].join("\n"),
  };
  for (const [file, text] of Object.entries(files)) write(root, file, text);
  return root;
}

function validate(root) {
  const result = spawnSync(process.execPath, [validator], { cwd: root, encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

function assertFailure(root, expected) {
  const result = validate(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes(expected), result.stderr);
  return result;
}

test("accepts valid cross-scope links without indexing root or package Markdown", (t) => {
  const result = validate(fixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Markdown/);
});

for (const relative of [
  "docs/guide.md",
  "README.md",
  "AGENTS.md",
  "CONTEXT.md",
  "DESIGN.md",
  "NOTES.md",
  "packages/example/README.md",
  "packages/example/CLOUD-CONTRACT.md",
  "packages/other/README.md",
]) {
  test(`rejects missing relative files in ${relative}`, (t) => {
    const root = fixture(t);
    const file = path.join(root, relative);
    const line = fs.readFileSync(file, "utf8").split(/\r?\n/).length + 1;
    fs.appendFileSync(file, "\n[Missing](missing-target.md)\n");
    assertFailure(
      root,
      `${relative}:${line} \u76f8\u5bf9\u94fe\u63a5\u4e0d\u5b58\u5728\uff1amissing-target.md`,
    );
  });

  test(`rejects missing heading anchors in ${relative}`, (t) => {
    const root = fixture(t);
    fs.appendFileSync(path.join(root, relative), "\n[Missing](#missing-anchor)\n");
    const result = assertFailure(
      root,
      "\u76f8\u5bf9\u951a\u70b9\u4e0d\u5b58\u5728\uff1a#missing-anchor",
    );
    assert.ok(result.stderr.includes(`${relative}:`), result.stderr);
  });
}

test("still requires every nested docs document in docs/README.md", (t) => {
  const root = fixture(t);
  write(root, "docs/new/nested/guide.md", "# New Guide\n");
  assertFailure(root, "docs/README.md \u672a\u7d22\u5f15 docs/new/nested/guide.md");
});

test("does not descend into runtime, dependency, or other out-of-scope directories", (t) => {
  const root = fixture(t);
  for (const directory of ["node_modules", "dist", "release", "resources"]) {
    for (const base of [directory, `packages/${directory}`, `packages/example/${directory}`]) {
      write(root, `${base}/SKILL.md`, "# Skill\n\n[Missing](missing.md)\n```\n");
      write(root, `${base}/nested/README.md`, "# Nested\n\n[Missing](missing.md)\n");
    }
  }
  write(root, "packages/example/src/README.md", "# Source\n\n[Missing](missing.md)\n");
  write(root, "other/README.md", "# Other\n\n[Missing](missing.md)\n");
  const result = validate(root);
  assert.equal(result.status, 0, result.stderr);
});

for (const relative of ["DESIGN.md", "packages/example/CLOUD-CONTRACT.md"]) {
  test(`checks code fences in ${relative}`, (t) => {
    const root = fixture(t);
    fs.appendFileSync(path.join(root, relative), "\n```\n");
    assertFailure(root, `${relative} \u4ee3\u7801\u56f4\u680f\u6570\u91cf\u4e0d\u662f\u5076\u6570`);
  });
}

for (const [name, file, text, expected] of [
  ["error-code tables", "docs/contracts/error-code-spec.md", "# Error Codes\n", "E_TEST"],
  [
    "IPC handler coverage differences",
    "packages/app-main/src/handlers.ts",
    'ipcMain.handle("test.undeclared", () => {});\nonEvent("test.changed", {});\n',
    "test.undeclared",
  ],
  [
    "IPC topic coverage differences",
    "packages/app-main/src/handlers.ts",
    'ipcMain.handle("test.run", () => {});\nonEvent("test.undeclared", {});\n',
    "test.undeclared",
  ],
  [
    "variable types and scopes",
    "docs/contracts/skill-variable-catalog.md",
    "# Variables\n\n## 2. Variables scope=commit\n\n| $test.value | number | Value |\n",
    "test.value",
  ],
  [
    "test-case counts",
    "docs/quality/test-case-catalog.md",
    "# Test Cases\n\n| U-UNIT-1 | Unit case |\n",
    "docs/quality/test-case-catalog.md",
  ],
  [
    "planned status declarations",
    "docs/design/task-queue-concurrency.md",
    "# Task Queue\n",
    "planned/",
  ],
  [
    "invalid schema self-references",
    "docs/contracts/config-schema-spec.md",
    '# Configuration\n\n"$defs": { "$ref": "#/$defs" }\n',
    "$defs",
  ],
]) {
  test(`preserves contract checks for ${name}`, (t) => {
    const root = fixture(t);
    write(root, file, text);
    assertFailure(root, expected);
  });
}
