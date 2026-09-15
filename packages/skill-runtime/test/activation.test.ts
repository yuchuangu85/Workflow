import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import type { SkillRootView } from "@jira/core-config";
import {
  ApplicationSkillActivationError,
  ApplicationSkillActivationService,
  type ApplicationSkillRootStoreReader,
} from "../src";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-skill-runtime-"));
  temporaryRoots.push(root);
  return root;
}

function createSkill(root: string, name = "demo-skill"): SkillRootView {
  const skill = path.join(root, name);
  fs.mkdirSync(path.join(skill, "references"), { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    `---\nname: ${name}\ndescription: Demo application skill\n---\n\nUse the reference.\n`,
  );
  fs.writeFileSync(path.join(skill, "references", "guide.txt"), "guide");
  return {
    id: "root-a",
    path: root,
    scope: "workspace",
    enabled: true,
    priority: 1,
    trustLevel: "read-only",
    runtime: { backend: "trusted-local" },
    status: "available",
  };
}

function store(root: SkillRootView): ApplicationSkillRootStoreReader {
  return { list: () => [root] };
}

function expectActivationError(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error("Expected ApplicationSkillActivationError");
  } catch (error) {
    expect(error).toBeInstanceOf(ApplicationSkillActivationError);
    expect((error as ApplicationSkillActivationError).code).toBe(code);
  }
}

describe("ApplicationSkillActivationService recovery", () => {
  it("removes abandoned staging snapshots without deleting published snapshots", () => {
    const root = temporaryRoot();
    const snapshots = path.join(root, "snapshots");
    const abandoned = path.join(snapshots, "task-1", "skills", ".staging", "abandoned");
    const published = path.join(snapshots, "task-1", "skills", "published");
    fs.mkdirSync(abandoned, { recursive: true });
    fs.mkdirSync(published, { recursive: true });
    fs.writeFileSync(path.join(abandoned, "partial"), "partial");
    fs.writeFileSync(path.join(published, "complete"), "complete");

    new ApplicationSkillActivationService({ list: () => [] }, snapshots);

    expect(fs.existsSync(path.join(snapshots, "task-1", "skills", ".staging"))).toBe(false);
    expect(fs.readFileSync(path.join(published, "complete"), "utf8")).toBe("complete");
  });

  it("normalizes unexpected activation failures and records one stable failed audit event", () => {
    const root = temporaryRoot();
    const skillRoot = createSkill(path.join(root, "skills"));
    const snapshots = path.join(root, "snapshots");
    const service = new ApplicationSkillActivationService(store(skillRoot), snapshots, {
      beforeSnapshot: () => {
        throw new Error("host path leak");
      },
    });
    const skillId = service.listSkills()[0]!.id;

    expectActivationError(
      () => service.loadSkill({ skillId, scopeId: "task-1" }),
      "E_SKILL_ACTIVATION_FAILED",
    );

    const records = fs
      .readFileSync(path.join(snapshots, "activation-audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      skillId,
      snapshotStatus: "failed",
      attempts: 1,
      errorCode: "E_SKILL_ACTIVATION_FAILED",
    });
    expect(JSON.stringify(records[0])).not.toContain("host path leak");
  });

  it("removes a published snapshot when manifest materialization fails", () => {
    const root = temporaryRoot();
    const skillRoot = createSkill(path.join(root, "skills"));
    const skillFile = path.join(skillRoot.path, "demo-skill", "SKILL.md");
    fs.writeFileSync(skillFile, Buffer.from([0, 1, 2]));
    const snapshots = path.join(root, "snapshots");
    const service = new ApplicationSkillActivationService(store(skillRoot), snapshots);
    const skillId = service.listSkills()[0]!.id;

    expectActivationError(
      () => service.loadSkill({ skillId, scopeId: "task-1" }),
      "E_SKILL_UNSAFE_PATH",
    );

    const skillsRoot = path.join(snapshots, "task-1", "skills");
    expect(
      fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((entry) => entry.name !== ".staging"),
    ).toEqual([]);
  });

  it("does not let an unwritable audit target replace the stable activation failure", () => {
    const root = temporaryRoot();
    const skillRoot = createSkill(path.join(root, "skills"));
    const snapshots = path.join(root, "snapshots-file");
    fs.writeFileSync(snapshots, "not a directory");
    const service = new ApplicationSkillActivationService(store(skillRoot), snapshots);
    const skillId = service.listSkills()[0]!.id;

    expectActivationError(
      () => service.loadSkill({ skillId, scopeId: "task-1" }),
      "E_SKILL_ACTIVATION_FAILED",
    );
  });
});
