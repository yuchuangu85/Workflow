import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateApplicationSkillAcceptance } from "./validate-application-skill-acceptance.mjs";

function fixture({ selector = "@jira/app-main", failIfNoMatch = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-acceptance-"));
  const command = `corepack pnpm --filter ${selector}${
    failIfNoMatch ? " --fail-if-no-match" : ""
  } exec vitest run test/application-skill-runtime-e2e.test.ts`;

  fs.mkdirSync(path.join(root, "packages/app-main"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "packages/app-main/package.json"),
    JSON.stringify({ name: "@jira/app-main" }),
  );
  fs.mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".github/workflows/application-skill-runtime-acceptance.yml"),
    `steps:\n  - run: >-\n      ${command}\n`,
  );
  fs.mkdirSync(path.join(root, "docs/quality"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "docs/quality/application-skill-runtime-validation.md"),
    `# Validation\n\n\`\`\`sh\n${command}\n\`\`\`\n`,
  );

  return root;
}

test("accepts existing fail-closed workspace filters", (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(validateApplicationSkillAcceptance(root), []);
});

test("rejects filters that match no workspace package", (t) => {
  const root = fixture({ selector: "@mx/app-main" });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const failures = validateApplicationSkillAcceptance(root);
  assert.equal(failures.length, 2);
  assert.ok(
    failures.every((failure) => failure.includes("unknown workspace package @mx/app-main")),
  );
});

test("rejects filters without pnpm's zero-match failure flag", (t) => {
  const root = fixture({ failIfNoMatch: false });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const failures = validateApplicationSkillAcceptance(root);
  assert.equal(failures.length, 2);
  assert.ok(failures.every((failure) => failure.includes("must include --fail-if-no-match")));
});
