import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { APPLICATION_SKILL_CHANNELS } from "@jira/shared-ipc";
import {
  createApplicationSkillToolHandlers,
  registerApplicationSkillToolIpcHandlers,
  type ApplicationSkillToolRunnerPort,
} from "../src/application-skill-tool-ipc";

function fixture(): { configFile: string; snapshots: string; grants: string; environments: string; artifacts: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mx-application-skill-tool-ipc-"));
  const configFile = path.join(directory, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, skills: { roots: [] } }));
  return {
    configFile,
    snapshots: path.join(directory, "workspaces"),
    grants: path.join(directory, "trust-grants.json"),
    environments: path.join(directory, "environments"),
    artifacts: path.join(directory, "task-artifacts"),
  };
}

describe("Application Skill Tool IPC", () => {
  it("仅接收结构化 JSON 测试调用，并将原始 JSON 输入交给 Tool Runner", async () => {
    const setup = fixture();
    const runner: ApplicationSkillToolRunnerPort = {
      run: vi.fn(async (input) => ({ ok: true, input })),
    };
    const handlers = createApplicationSkillToolHandlers(
      new SkillRootStore(setup.configFile),
      setup.snapshots,
      setup.grants,
      setup.environments,
      setup.artifacts,
      { runner },
    );

    await expect(handlers.testTool({
      taskId: "task-7",
      skillId: "workspace/log-analysis",
      toolName: "analyze-log",
      input: { query: "ANR" },
    })).resolves.toEqual({
      ok: true,
      input: { taskId: "task-7", skillId: "workspace/log-analysis", toolName: "analyze-log", input: { query: "ANR" } },
    });
    expect(runner.run).toHaveBeenCalledWith({
      taskId: "task-7",
      skillId: "workspace/log-analysis",
      toolName: "analyze-log",
      input: { query: "ANR" },
    });
    expect(() => handlers.testTool({ taskId: "task-7", skillId: "skill", toolName: "tool" })).toThrow("input");
    expect(() => handlers.testTool({ taskId: "task-7", skillId: "skill", toolName: "tool", input: BigInt(1) })).toThrow("JSON");
  });

  it("注册唯一的 Tool 测试 IPC channel", () => {
    const setup = fixture();
    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcMain = {
      handle: vi.fn((channel: string, callback: (event: unknown, payload: unknown) => unknown) => {
        registered.set(channel, callback);
      }),
    };

    registerApplicationSkillToolIpcHandlers(
      ipcMain,
      setup.configFile,
      setup.snapshots,
      setup.grants,
      setup.environments,
      setup.artifacts,
    );

    expect([...registered.keys()]).toEqual([APPLICATION_SKILL_CHANNELS.testTool]);
  });
});
