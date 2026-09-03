import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "@mx/core-config";
import { ApplicationSkillCatalog } from "../src/application-skill-catalog";

function writeSkill(
  directory: string,
  name: string,
  description = "Diagnose logs when a task fails.",
): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nUse this skill.\n`,
  );
}

function writeConfig(configFile: string, roots: unknown[]): SkillRootStore {
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, skills: { roots } }));
  return new SkillRootStore(configFile);
}

function root(id: string, source: string, scope: "user" | "workspace", priority: number) {
  return {
    id,
    path: source,
    scope,
    enabled: true,
    priority,
    trustLevel: "read-only",
    runtime: { backend: "trusted-local" },
  };
}

describe("ApplicationSkillCatalog", () => {
  it("从显式 Root 扫描并解释 Standard、Legacy、Invalid、资源与安全隔离", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-catalog-"));
    const rootDirectory = path.join(directory, "skills");
    const standard = path.join(rootDirectory, "log-analysis");
    writeSkill(standard, "log-analysis");
    fs.mkdirSync(path.join(standard, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(standard, "references"), { recursive: true });
    fs.mkdirSync(path.join(standard, "assets"), { recursive: true });
    fs.writeFileSync(path.join(standard, "scripts", "analyze.py"), "print('ok')\n");
    fs.writeFileSync(path.join(standard, "references", "runbook.md"), "# Runbook\n");
    fs.writeFileSync(path.join(standard, "assets", "schema.json"), "{}\n");
    fs.writeFileSync(
      path.join(standard, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        runtime: { kind: "python" },
        tools: [
          {
            name: "analyze-log",
            description: "Analyze a log.",
            entry: "scripts/analyze.py",
            inputSchema: { type: "object" },
            outputSchema: { type: "object" },
            idempotent: true,
          },
        ],
      }),
    );

    const legacy = path.join(rootDirectory, "legacy-folder");
    writeSkill(legacy, "Legacy_Name");
    fs.writeFileSync(
      path.join(legacy, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        tools: [
          { name: "legacy-tool", description: "Must not be runnable.", entry: "scripts/noop.py" },
        ],
      }),
    );
    fs.mkdirSync(path.join(legacy, "scripts"));
    fs.writeFileSync(path.join(legacy, "scripts", "noop.py"), "print('noop')\n");

    const escaped = path.join(rootDirectory, "escaped-tool");
    writeSkill(escaped, "escaped-tool");
    fs.writeFileSync(
      path.join(escaped, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        tools: [{ name: "escape", description: "Invalid tool.", entry: "../outside.py" }],
      }),
    );

    const caseMismatch = path.join(rootDirectory, "case-mismatch");
    writeSkill(caseMismatch, "case-mismatch");
    fs.mkdirSync(path.join(caseMismatch, "scripts"));
    fs.writeFileSync(path.join(caseMismatch, "scripts", "analyze.py"), "print('case')\n");
    fs.writeFileSync(
      path.join(caseMismatch, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        tools: [
          { name: "case-test", description: "Reject case escape.", entry: "scripts/ANALYZE.py" },
        ],
      }),
    );

    const linkedResource = path.join(rootDirectory, "linked-resource");
    writeSkill(linkedResource, "linked-resource");
    fs.mkdirSync(path.join(linkedResource, "scripts"));
    const outside = path.join(directory, "outside.py");
    fs.writeFileSync(outside, "print('outside')\n");
    fs.symlinkSync(outside, path.join(linkedResource, "scripts", "outside.py"));

    writeSkill(path.join(rootDirectory, ".hidden", "ignored"), "ignored");
    writeSkill(path.join(rootDirectory, "node_modules", "ignored"), "ignored-node");
    fs.symlinkSync(standard, path.join(rootDirectory, "linked-directory"));

    const store = writeConfig(path.join(directory, "config.json"), [
      root("workspace", rootDirectory, "workspace", 10),
      root("unavailable", path.join(directory, "missing"), "user", 99),
    ]);
    const catalog = new ApplicationSkillCatalog(store).scan();

    expect(catalog.roots).toEqual([
      expect.objectContaining({ rootId: "workspace", status: "available" }),
      expect.objectContaining({
        rootId: "unavailable",
        status: "unavailable",
        reason: expect.any(String),
      }),
    ]);
    expect(catalog.entries.map((entry) => entry.skillId)).toEqual([
      "case-mismatch",
      "escaped-tool",
      "Legacy_Name",
      "linked-resource",
      "log-analysis",
    ]);

    expect(catalog.entries.find((entry) => entry.skillId === "log-analysis")).toMatchObject({
      compatibility: "standard",
      status: "ready",
      tools: [
        {
          name: "analyze-log",
          entry: "scripts/analyze.py",
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
          idempotent: true,
        },
      ],
      resources: { files: 5, scripts: 1, references: 1, assets: 1, toolEntrypoints: 1 },
    });
    expect(catalog.entries.find((entry) => entry.skillId === "Legacy_Name")).toMatchObject({
      compatibility: "legacy",
      status: "ready",
      tools: [],
      reasons: expect.arrayContaining([expect.stringMatching(/Legacy.*Tool/i)]),
    });
    expect(catalog.entries.find((entry) => entry.skillId === "case-mismatch")).toMatchObject({
      compatibility: "invalid",
      status: "invalid",
      reasons: [expect.stringMatching(/大小写/i)],
    });

    expect(catalog.entries.find((entry) => entry.skillId === "escaped-tool")).toMatchObject({
      compatibility: "invalid",
      status: "invalid",
      reasons: [expect.stringMatching(/entry|路径|scripts/i)],
    });
    expect(catalog.entries.find((entry) => entry.skillId === "linked-resource")).toMatchObject({
      compatibility: "invalid",
      status: "invalid",
      reasons: [expect.stringMatching(/符号链接/i)],
    });
  });

  it("仅要求 Standard Tool 声明输入和输出 Schema，Legacy 声明始终只读", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-schema-"));
    const rootDirectory = path.join(directory, "skills");
    const missingSchema = path.join(rootDirectory, "missing-schema");
    writeSkill(missingSchema, "missing-schema");
    fs.mkdirSync(path.join(missingSchema, "scripts"));
    fs.writeFileSync(path.join(missingSchema, "scripts", "run.py"), "print('ok')\n");
    fs.writeFileSync(
      path.join(missingSchema, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        tools: [{ name: "run", description: "Missing schemas.", entry: "scripts/run.py" }],
      }),
    );

    const legacy = path.join(rootDirectory, "legacy");
    writeSkill(legacy, "Legacy_Name");
    fs.writeFileSync(
      path.join(legacy, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        tools: [
          { name: "ignored", description: "Ignored without schemas.", entry: "../unsafe.py" },
        ],
      }),
    );

    const store = writeConfig(path.join(directory, "config.json"), [
      root("workspace", rootDirectory, "workspace", 10),
    ]);
    const entries = new ApplicationSkillCatalog(store).scan().entries;

    expect(entries.find((entry) => entry.skillId === "missing-schema")).toMatchObject({
      compatibility: "invalid",
      status: "invalid",
      reasons: [expect.stringMatching(/inputSchema/i)],
    });
    expect(entries.find((entry) => entry.skillId === "Legacy_Name")).toMatchObject({
      compatibility: "legacy",
      status: "ready",
      tools: [],
      reasons: expect.arrayContaining([expect.stringMatching(/Legacy.*Tool/i)]),
    });
  });

  it("隔离超过资源上限的 Package，而不扫描或选择它", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-limits-"));
    const rootDirectory = path.join(directory, "skills");
    const oversized = path.join(rootDirectory, "oversized");
    writeSkill(oversized, "oversized");
    fs.mkdirSync(path.join(oversized, "references"));
    fs.writeFileSync(
      path.join(oversized, "references", "runbook.md"),
      "# large enough for the file-count limit\n",
    );
    const store = writeConfig(path.join(directory, "config.json"), [
      root("workspace", rootDirectory, "workspace", 1),
    ]);

    const entry = new ApplicationSkillCatalog(store, { maxFiles: 1 }).scan().entries[0];

    expect(entry).toMatchObject({
      skillId: "oversized",
      compatibility: "invalid",
      status: "invalid",
      reasons: [expect.stringMatching(/文件数量.*上限/)],
    });
  });

  it("稳定排序并将同 scope、priority 的重复 Standard identity 标记为冲突", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-conflict-"));
    const workspaceRoot = path.join(directory, "workspace");
    const userRoot = path.join(directory, "user");
    writeSkill(path.join(workspaceRoot, "zeta"), "zeta");
    writeSkill(path.join(workspaceRoot, "alpha"), "alpha");
    writeSkill(path.join(workspaceRoot, "duplicate"), "duplicate");
    writeSkill(path.join(userRoot, "duplicate"), "duplicate");
    const sameRankRoot = path.join(directory, "same-rank");
    writeSkill(path.join(sameRankRoot, "duplicate"), "duplicate");

    const store = writeConfig(path.join(directory, "config.json"), [
      root("user", userRoot, "user", 100),
      root("beta", sameRankRoot, "workspace", 10),
      root("alpha", workspaceRoot, "workspace", 10),
    ]);
    const entries = new ApplicationSkillCatalog(store).scan().entries;

    expect(entries.map((entry) => `${entry.rootId}/${entry.skillId}`)).toEqual([
      "alpha/alpha",
      "alpha/duplicate",
      "alpha/zeta",
      "beta/duplicate",
      "user/duplicate",
    ]);
    expect(entries.filter((entry) => entry.skillId === "duplicate")).toEqual([
      expect.objectContaining({ rootId: "alpha", status: "conflict", compatibility: "standard" }),
      expect.objectContaining({ rootId: "beta", status: "conflict", compatibility: "standard" }),
      expect.objectContaining({ rootId: "user", status: "ready", compatibility: "standard" }),
    ]);
  });

  it("defaults executable Tools to Python-only and rejects undeclared capabilities", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-capabilities-"));
    const rootDirectory = path.join(directory, "skills");
    const valid = path.join(rootDirectory, "valid");
    writeSkill(valid, "valid");
    fs.mkdirSync(path.join(valid, "scripts"));
    fs.writeFileSync(path.join(valid, "scripts", "run.py"), "print('ok')\n");
    fs.writeFileSync(
      path.join(valid, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        tools: [{ name: "run", description: "Run", entry: "scripts/run.py", inputSchema: {}, outputSchema: {} }],
      }),
    );
    const invalid = path.join(rootDirectory, "invalid");
    writeSkill(invalid, "invalid");
    fs.mkdirSync(path.join(invalid, "scripts"));
    fs.writeFileSync(path.join(invalid, "scripts", "run.py"), "print('ok')\n");
    fs.writeFileSync(
      path.join(invalid, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        tools: [{ name: "run", description: "Run", entry: "scripts/run.py", inputSchema: {}, outputSchema: {}, capabilities: ["python", "root"] }],
      }),
    );
    const entries = new ApplicationSkillCatalog(
      writeConfig(path.join(directory, "config.json"), [root("workspace", rootDirectory, "workspace", 1)]),
    ).scan().entries;
    expect(entries.find((entry) => entry.skillId === "valid")?.tools).toEqual([
      expect.objectContaining({ capabilities: ["python"] }),
    ]);
    expect(entries.find((entry) => entry.skillId === "invalid")).toMatchObject({
      status: "invalid",
      reasons: [expect.stringContaining("capabilities")],
    });
  });

  it("accepts only an explicit boolean idempotent declaration and otherwise fails closed", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-idempotent-"));
    const rootDirectory = path.join(directory, "skills");
    const skill = path.join(rootDirectory, "recovery-tool");
    writeSkill(skill, "recovery-tool");
    fs.mkdirSync(path.join(skill, "scripts"));
    fs.writeFileSync(path.join(skill, "scripts", "run.py"), "print('ok')\n");
    fs.writeFileSync(
      path.join(skill, "skill.json"),
      JSON.stringify({
        schemaVersion: 1,
        tools: [
          {
            name: "run",
            description: "Run",
            entry: "scripts/run.py",
            inputSchema: { type: "object" },
            outputSchema: { type: "object" },
            idempotent: "yes",
          },
        ],
      }),
    );
    const catalog = new ApplicationSkillCatalog(
      writeConfig(path.join(directory, "config.json"), [
        root("workspace", rootDirectory, "workspace", 1),
      ]),
    ).scan();
    expect(catalog.entries.find((entry) => entry.skillId === "recovery-tool")).toMatchObject({
      status: "invalid",
      reasons: [expect.stringContaining("idempotent")],
    });
  });
});
