import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { ApplicationSkillActivationService } from "../src/application-skill-activation";
import {
  ApplicationSkillReadOnlyToolExecutor,
  ApplicationSkillScopedToolExecutor,
} from "../src/application-skill-tool-loop";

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

    const scriptSource = await executor.execute(
      {
        callId: "script-source",
        name: "read_skill_resource",
        input: { activationId, path: "scripts/analyze.py" },
      },
      context,
    );
    expect(scriptSource).toMatchObject({
      kind: "read",
      ok: false,
      errorCode: "E_SKILL_UNSAFE_PATH",
    });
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


describe("ApplicationSkillScopedToolExecutor", () => {
  it("requires an advertised loaded activation before returning a Script Tool result and artifacts", async () => {
    const setup = fixture();
    const runner = {
      run: async () => ({
        runId: "run-script-1",
        skillId: "workspace/log-analysis",
        toolName: "analyze-log",
        ok: true as const,
        result: { summary: "parsed" },
        artifacts: [{ handle: "application-skill-artifact://run-script-1/report.json", path: "report.json", bytes: 12 }],
        stderr: "",
        stderrTruncated: false,
        durationMs: 3,
        backend: "trusted-local" as const,
      }),
    };
    const executor = new ApplicationSkillScopedToolExecutor(
      setup.activation,
      runner as never,
      {
        allowedSkillIds: ["workspace/log-analysis"],
        advertisedSkills: [{ id: "workspace/log-analysis", name: "log-analysis", description: "Analyze logs safely.", score: 42 }],
      },
    );
    const context = { runId: "run-3", taskId: "task-3" };

    await expect(executor.execute({
      callId: "before-load",
      name: "run_skill_script",
      input: { activationId: "forged", toolName: "analyze-log", input: { query: "x" } },
    }, context)).resolves.toMatchObject({
      ok: false,
      errorCode: "E_SKILL_ACTIVATION_REQUIRED",
      output: { fallback: "read_only_or_no_skill" },
    });

    await expect(executor.execute({
      callId: "unadvertised",
      name: "load_skill",
      input: { skillId: "workspace/other" },
    }, context)).resolves.toMatchObject({ ok: false, errorCode: "E_SKILL_NOT_ADVERTISED" });

    const loaded = await executor.execute({
      callId: "load",
      name: "load_skill",
      input: { skillId: "workspace/log-analysis" },
    }, context);
    const activationId = (loaded.output as { activationId: string }).activationId;
    const result = await executor.execute({
      callId: "script",
      name: "run_skill_script",
      input: { activationId, toolName: "analyze-log", input: { query: "checkout" } },
    }, context);

    expect(result).toMatchObject({
      kind: "script",
      ok: true,
      output: {
        runId: "run-script-1",
        result: { summary: "parsed" },
        artifacts: [{ path: "report.json", bytes: 12 }],
      },
    });
    expect(JSON.stringify(result)).not.toContain(setup.root);
    expect(JSON.stringify(result)).not.toContain("stderr");
  });


it("binds jira-log-downloader to the fixed host-native interface only after activation", async () => {
  const setup = fixture();
  const skill = path.join(setup.root, "jira-log-downloader");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: jira-log-downloader\ndescription: Download Jira logs.\n---\n\nRun the bundled Python script.\n",
  );
  const calls: unknown[] = [];
  let incomplete = false;
  const executor = new ApplicationSkillScopedToolExecutor(
    setup.activation,
    { run: async () => { throw new Error("Python runner must not be called"); } } as never,
    {
      allowedSkillIds: ["workspace/jira-log-downloader", "workspace/log-analysis"],
      jiraLogDownloader: {
        run: async (input) => {
          calls.push(input);
          return { defectId: input.defectId.toUpperCase(), directory: "/downloads/0910_MX-9", ...(incomplete ? { status: "incomplete" } : {}) };
        },
      },
    },
  );
  const context = { runId: "run-native", taskId: "task-native" };

  await expect(executor.execute({
    callId: "forged",
    name: "download_jira_logs",
    input: { activationId: "forged", defectId: "MX-9" },
  }, context)).resolves.toMatchObject({ ok: false, errorCode: "E_SKILL_ACTIVATION_REQUIRED" });

  const wrong = await executor.execute({
    callId: "load-wrong",
    name: "load_skill",
    input: { skillId: "workspace/log-analysis" },
  }, context);
  await expect(executor.execute({
    callId: "wrong-skill",
    name: "download_jira_logs",
    input: { activationId: (wrong.output as { activationId: string }).activationId, defectId: "MX-9" },
  }, context)).resolves.toMatchObject({ ok: false, errorCode: "E_SKILL_NATIVE_TOOL_DENIED" });

  const loaded = await executor.execute({
    callId: "load-native",
    name: "load_skill",
    input: { skillId: "workspace/jira-log-downloader" },
  }, context);
  expect(loaded).toMatchObject({
    ok: true,
    output: expect.objectContaining({
      hostTools: ["download_jira_logs"],
      instructions: expect.stringContaining("do not execute bundled Python"),
    }),
  });
  const activationId = (loaded.output as { activationId: string }).activationId;
  await expect(executor.execute({
    callId: "native",
    name: "download_jira_logs",
    input: { activationId, defectId: "mx-9", listOnly: true, extractArchives: false },
  }, context)).resolves.toMatchObject({
    kind: "script",
    ok: true,
    output: { defectId: "MX-9", directory: "/downloads/0910_MX-9" },
  });
  expect(calls).toEqual([{ defectId: "mx-9", listOnly: true, extractArchives: false }]);
  incomplete = true;
  await expect(executor.execute({
    callId: "incomplete-native",
    name: "download_jira_logs",
    input: { activationId, defectId: "MX-9" },
  }, context)).resolves.toMatchObject({ ok: false, errorCode: "E_DOWNLOAD_INCOMPLETE", retryable: false });
  expect(calls).toHaveLength(2);

});
});
