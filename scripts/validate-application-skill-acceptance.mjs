/* global console */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const TARGET_FILES = [
  ".github/workflows/application-skill-runtime-acceptance.yml",
  "docs/quality/application-skill-runtime-validation.md",
];

function listWorkspacePackageNames(root) {
  const packagesDir = path.join(root, "packages");
  return new Set(
    fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(packagesDir, entry.name, "package.json"))
      .filter((manifest) => fs.existsSync(manifest))
      .map((manifest) => JSON.parse(fs.readFileSync(manifest, "utf8")).name)
      .filter(Boolean),
  );
}

function commandChunks(text) {
  const starts = [...text.matchAll(/\bpnpm\b/g)].map((match) => match.index);
  return starts.map((start, index) => {
    const nextPnpm = starts[index + 1] ?? text.length;
    const remainder = text.slice(start, nextPnpm);
    const boundaries = [remainder.search(/\n\s*\n/), remainder.search(/\n\s*```/)];
    const end = Math.min(...boundaries.filter((boundary) => boundary >= 0), remainder.length);
    return { start, text: remainder.slice(0, end) };
  });
}

export function validateApplicationSkillAcceptance(root) {
  const packageNames = listWorkspacePackageNames(root);
  const failures = [];

  for (const relative of TARGET_FILES) {
    const absolute = path.join(root, relative);
    const text = fs.readFileSync(absolute, "utf8");
    const filteredCommands = commandChunks(text).filter(({ text: command }) =>
      /(?:^|\s)--filter(?:=|\s)/.test(command),
    );

    if (filteredCommands.length === 0) {
      failures.push(`${relative}: no pnpm --filter command found`);
      continue;
    }

    for (const command of filteredCommands) {
      const line = text.slice(0, command.start).split(/\r?\n/).length;
      const selectorMatch = /(?:^|\s)--filter(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s\\]+))/.exec(
        command.text,
      );
      const selector = selectorMatch?.[1] ?? selectorMatch?.[2] ?? selectorMatch?.[3];

      if (!/(?:^|\s)--fail-if-no-match(?:\s|$)/.test(command.text)) {
        failures.push(
          `${relative}:${line} pnpm --filter must include --fail-if-no-match to reject zero matches`,
        );
      }
      if (!selector) {
        failures.push(`${relative}:${line} pnpm --filter is missing a literal selector`);
      } else if (!packageNames.has(selector)) {
        failures.push(
          `${relative}:${line} pnpm --filter references unknown workspace package ${selector}`,
        );
      }
    }
  }

  return failures;
}

function parseRoot(argv) {
  const rootIndex = argv.indexOf("--root");
  if (rootIndex === -1) return process.cwd();
  const root = argv[rootIndex + 1];
  if (!root) throw new Error("--root requires a path");
  return path.resolve(root);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const failures = validateApplicationSkillAcceptance(parseRoot(process.argv.slice(2)));
  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
  } else {
    console.log("Application Skill acceptance pnpm filters verified");
  }
}
