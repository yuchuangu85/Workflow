import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { APPLICATION_SKILL_CHANNELS } from "@jira/shared-ipc";
import {
  createApplicationSkillActivationHandlers,
  registerApplicationSkillActivationIpcHandlers,
} from "../src/application-skill-activation-ipc";

function fixture(): { configFile: string; snapshots: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mx-application-skill-activation-ipc-"));
  const root = path.join(directory, "roots");
  const skill = path.join(root, "log-analysis");
  fs.mkdirSync(path.join(skill, "references"), { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: log-analysis\ndescription: Analyze logs.\n---\n\nRead the runbook.\n",
  );
  fs.writeFileSync(path.join(skill, "references", "runbook.md"), "# Runbook\n");
  const configFile = path.join(directory, "config.json");
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      version: 1,
      skills: {
        roots: [{
          id: "workspace",
          path: root,
          scope: "workspace",
          enabled: true,
          priority: 10,
          trustLevel: "read-only",
          runtime: { backend: "trusted-local" },
        }],
      },
    }),
  );
  return { configFile, snapshots: path.join(directory, "workspaces") };
}

describe("Application Skill activation IPC", () => {
  it("以独立 applicationSkill.* channel 提供 metadata、激活与 snapshot-only resource read", () => {
    const { configFile, snapshots } = fixture();
    const handlers = createApplicationSkillActivationHandlers(new SkillRootStore(configFile), snapshots);

    const listed = handlers.list();
    expect(listed).toEqual([expect.objectContaining({ id: "workspace/log-analysis" })]);
    expect(JSON.stringify(listed)).not.toContain("Read the runbook.");

    const activation = handlers.load({ skillId: "workspace/log-analysis", scopeId: "task-7" });
    expect(activation).toMatchObject({ snapshotStatus: "ready", instructions: "Read the runbook." });
    expect(handlers.readResource({ activationId: activation.activationId, path: "references/runbook.md" })).toEqual(
      expect.objectContaining({ kind: "text", content: "# Runbook\n" }),
    );
  });

  it("注册四个 applicationSkill.* channel", () => {
    const { configFile, snapshots } = fixture();
    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcMain = {
      handle: vi.fn((channel: string, callback: (event: unknown, payload: unknown) => unknown) => {
        registered.set(channel, callback);
      }),
    };

    registerApplicationSkillActivationIpcHandlers(ipcMain, configFile, snapshots);

    expect([...registered.keys()]).toEqual([
      APPLICATION_SKILL_CHANNELS.list,
      APPLICATION_SKILL_CHANNELS.load,
      APPLICATION_SKILL_CHANNELS.readResource,
      APPLICATION_SKILL_CHANNELS.testActivate,
    ]);
    expect(registered.get(APPLICATION_SKILL_CHANNELS.testActivate)?.({}, { skillId: "workspace/log-analysis" })).toMatchObject({
      snapshotStatus: "ready",
      bundleHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });
});
