import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "@mx/core-config";
import { ApplicationSkillActivationService } from "../src/application-skill-activation";
import { ApplicationSkillReadOnlyToolExecutor } from "../src/application-skill-tool-loop";

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-tool-loop-"));
  const root = path.join(directory, "root");
  const skill = path.join(root, "log-analysis");
  const configFile = path.join(directory, "config.json");
  fs.mkdirSync(path.join(skill, "references"), { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: log-analysis\ndescription: Analyze logs safely.\n---\n\nRead the runbook.\n",
  );
  fs.writeFileSync(
    path.join(skill, "references", "runbook.md"),
    "# Runbook\n\nKeep the original.\n",
  );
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
  return {
    root,
    activation: new ApplicationSkillActivationService(
      new SkillRootStore(configFile),
      path.join(directory, "snapshots"),
    ),
  };
}

describe("ApplicationSkillReadOnlyToolExecutor", () => {
  it("only exposes catalog/load/resource reads and never returns the local root path", async () => {
    const setup = fixture();
    const executor = new ApplicationSkillReadOnlyToolExecutor(setup.activation);
    const context = { runId: "run-1", taskId: "task-1" };

    const listed = await executor.execute(
      { callId: "list", name: "list_skills", input: {} },
      context,
    );
    expect(listed).toMatchObject({
      kind: "read",
      callId: "list",
      ok: true,
      output: [expect.objectContaining({ id: "workspace/log-analysis", name: "log-analysis" })],
    });
    expect(JSON.stringify(listed)).not.toContain(setup.root);

    const loaded = await executor.execute(
      { callId: "load", name: "load_skill", input: { skillId: "workspace/log-analysis" } },
      context,
    );
    expect(loaded).toMatchObject({
      kind: "read",
      callId: "load",
      ok: true,
      output: expect.objectContaining({
        skillId: "workspace/log-analysis",
        snapshotStatus: "ready",
      }),
    });
    const activationId = (loaded.output as { activationId: string }).activationId;

    const resource = await executor.execute(
      {
        callId: "resource",
        name: "read_skill_resource",
        input: { activationId, path: "references/runbook.md" },
      },
      context,
    );
    expect(resource).toMatchObject({
      kind: "read",
      callId: "resource",
      ok: true,
      output: {
        kind: "text",
        path: "references/runbook.md",
        content: "# Runbook\n\nKeep the original.\n",
      },
    });
    expect(resource.summary).not.toContain("Keep the original.");
  });

  it("returns input and unknown-tool failures as non-retryable results", async () => {
    const setup = fixture();
    const executor = new ApplicationSkillReadOnlyToolExecutor(setup.activation);
    const context = { runId: "run-2", taskId: "task-2" };

    await expect(
      executor.execute({ callId: "bad-input", name: "load_skill", input: {} }, context),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "E_TOOL_INPUT_INVALID",
      retryable: false,
    });
    await expect(
      executor.execute({ callId: "unknown", name: "run_python", input: {} }, context),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "E_UNKNOWN_TOOL",
      retryable: false,
    });
  });
});
