import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "@mx/core-config";
import { ApplicationSkillActivationService } from "../src/application-skill-activation";
import type { ApplicationSkillActivationError } from "../src/application-skill-activation";

function writeSkill(directory: string): void {
  fs.mkdirSync(path.join(directory, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(directory, "references"), { recursive: true });
  fs.mkdirSync(path.join(directory, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    "---\nname: log-analysis\ndescription: Analyze logs when a task fails.\n---\n\n# Log analysis\n\nRead the runbook first.\n",
  );
  fs.writeFileSync(path.join(directory, "scripts", "analyze.py"), "print('not injected')\n");
  fs.writeFileSync(path.join(directory, "references", "runbook.md"), "# Runbook\n\nKeep the original.\n");
  fs.writeFileSync(path.join(directory, "assets", "example.bin"), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(
    path.join(directory, "skill.json"),
    JSON.stringify({
      schemaVersion: 1,
      tools: [{ name: "analyze-log", description: "Analyze a log.", entry: "scripts/analyze.py", inputSchema: { type: "object" }, outputSchema: { type: "object" } }],
    }),
  );
}

function serviceFixture(options: ConstructorParameters<typeof ApplicationSkillActivationService>[2] = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-activation-"));
  const root = path.join(directory, "root");
  const source = path.join(root, "log-analysis");
  const configFile = path.join(directory, "config.json");
  writeSkill(source);
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      version: 1,
      skills: {
        roots: [
          {
            id: "workspace",
            path: root,
            scope: "workspace",
            enabled: true,
            priority: 10,
            trustLevel: "read-only",
            runtime: { backend: "trusted-local" },
          },
        ],
      },
    }),
  );
  const snapshots = path.join(directory, "task-workspace");
  return {
    directory,
    source,
    snapshots,
    service: new ApplicationSkillActivationService(new SkillRootStore(configFile), snapshots, options),
  };
}

describe("ApplicationSkillActivationService", () => {
  it("用稳定 Bundle Hash 发布不可变 Snapshot，并渐进读取文本和二进制资源", () => {
    const fixture = serviceFixture();
    const candidates = fixture.service.listSkills();
    expect(candidates).toEqual([
      expect.objectContaining({ id: "workspace/log-analysis", name: "log-analysis" }),
    ]);
    expect(JSON.stringify(candidates)).not.toContain("Read the runbook first.");

    const activation = fixture.service.loadSkill({ skillId: candidates[0]!.id, scopeId: "run-1" });

    expect(activation).toMatchObject({
      skillId: "workspace/log-analysis",
      snapshotStatus: "ready",
      attempts: 1,
      tools: [{ name: "analyze-log", entry: "scripts/analyze.py", inputSchema: { type: "object" }, outputSchema: { type: "object" } }],
    });
    expect(activation.bundleHash).toMatch(/^[a-f0-9]{64}$/);
    expect(activation.instructions).toContain("Read the runbook first.");
    expect(activation.instructions).not.toContain("not injected");
    expect(activation.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "references/runbook.md", kind: "text" }),
        expect.objectContaining({ path: "assets/example.bin", kind: "artifact" }),
        expect.objectContaining({ path: "scripts/analyze.py", kind: "text" }),
      ]),
    );
    expect(JSON.stringify(activation)).not.toContain(fixture.source);

    expect(fixture.service.readSkillResource({ activationId: activation.activationId, path: "references/runbook.md" })).toEqual(
      expect.objectContaining({ kind: "text", content: "# Runbook\n\nKeep the original.\n" }),
    );
    expect(fixture.service.readSkillResource({ activationId: activation.activationId, path: "assets/example.bin" })).toEqual(
      expect.objectContaining({ kind: "artifact", handle: expect.stringContaining(activation.activationId) }),
    );
    expect(() =>
      fixture.service.readSkillResource({ activationId: activation.activationId, path: "scripts/analyze.py" }),
    ).toThrow(expect.objectContaining({ code: "E_SKILL_UNSAFE_PATH" } as Partial<ApplicationSkillActivationError>));

    fs.writeFileSync(path.join(fixture.source, "references", "runbook.md"), "# Changed source\n");
    expect(fixture.service.readSkillResource({ activationId: activation.activationId, path: "references/runbook.md" })).toEqual(
      expect.objectContaining({ content: "# Runbook\n\nKeep the original.\n" }),
    );
    const audit = fs.readFileSync(path.join(fixture.snapshots, "activation-audit.jsonl"), "utf8");
    expect(audit).toContain(activation.bundleHash);
    expect(audit).not.toContain(fixture.source);
    expect(audit).not.toContain("Read the runbook first.");
  });

  it("使用与绝对路径、时间戳和目录遍历顺序无关的稳定 Bundle Hash", () => {
    const first = serviceFixture();
    const second = serviceFixture();
    fs.writeFileSync(path.join(first.source, "references", "zeta.md"), "zeta\n");
    fs.writeFileSync(path.join(first.source, "references", "alpha.md"), "alpha\n");
    fs.writeFileSync(path.join(second.source, "references", "alpha.md"), "alpha\n");
    fs.writeFileSync(path.join(second.source, "references", "zeta.md"), "zeta\n");
    fs.utimesSync(path.join(first.source, "references", "alpha.md"), new Date(1), new Date(1));
    fs.utimesSync(path.join(second.source, "references", "zeta.md"), new Date(2_000_000), new Date(2_000_000));

    const activationA = first.service.loadSkill({ skillId: "workspace/log-analysis", scopeId: "hash-a" });
    const activationB = second.service.loadSkill({ skillId: "workspace/log-analysis", scopeId: "hash-b" });

    expect(activationA.bundleHash).toBe(activationB.bundleHash);
  });

  it("源目录在复制期间变化时只重试一次，并且第二次变化返回稳定错误且不发布半成品", () => {
    let fixture = serviceFixture({
      afterCopy: (attempt, source) => {
        fs.writeFileSync(path.join(source, "references", "runbook.md"), `# changed ${attempt}\n`);
      },
    });
    expect(() => fixture.service.loadSkill({ skillId: "workspace/log-analysis", scopeId: "unstable" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_SOURCE_CHANGED" } as Partial<ApplicationSkillActivationError>),
    );
    expect(fs.existsSync(path.join(fixture.snapshots, "unstable", "skills"))).toBe(true);
    expect(fs.readdirSync(path.join(fixture.snapshots, "unstable", "skills")).filter((item) => item !== ".staging")).toEqual([]);

    fixture = serviceFixture({
      afterCopy: (attempt, source) => {
        if (attempt === 1) fs.writeFileSync(path.join(source, "references", "runbook.md"), "# changed once\n");
      },
    });
    expect(fixture.service.loadSkill({ skillId: "workspace/log-analysis", scopeId: "retry-once" })).toMatchObject({
      snapshotStatus: "ready",
      attempts: 2,
    });
  });

  it("拒绝热更新产生的符号链接、超限 Bundle 与未激活/越界资源读取", () => {
    const linked = serviceFixture({
      beforeSnapshot: (source) => {
        const outside = path.join(path.dirname(source), "outside.md");
        fs.writeFileSync(outside, "outside\n");
        fs.symlinkSync(outside, path.join(source, "references", "linked.md"));
      },
    });
    expect(() => linked.service.loadSkill({ skillId: "workspace/log-analysis", scopeId: "linked" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_UNSAFE_PATH" } as Partial<ApplicationSkillActivationError>),
    );

    const limited = serviceFixture({ maxBundleBytes: 16 });
    expect(() => limited.service.loadSkill({ skillId: "workspace/log-analysis", scopeId: "limited" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_LIMIT" } as Partial<ApplicationSkillActivationError>),
    );
    expect(() => limited.service.readSkillResource({ activationId: "missing", path: "../SKILL.md" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_ACTIVATION_NOT_FOUND" } as Partial<ApplicationSkillActivationError>),
    );
  });
});
