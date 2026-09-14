import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { APPLICATION_SKILL_CHANNELS } from "@jira/shared-ipc";
import {
  createApplicationSkillRuntimeHandlers,
  registerApplicationSkillRuntimeIpcHandlers,
} from "../src/application-skill-runtime-ipc";

function fixture(): { configFile: string; snapshots: string; grants: string; environments: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mx-application-skill-runtime-ipc-"));
  const root = path.join(directory, "root");
  const skill = path.join(root, "log-analysis");
  const python = path.join(directory, "python");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: log-analysis\ndescription: Analyze logs.\n---\n");
  fs.writeFileSync(python, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(python, 0o755);
  const configFile = path.join(directory, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({
    version: 1,
    skills: { roots: [{
      id: "workspace",
      path: root,
      scope: "workspace",
      enabled: true,
      priority: 10,
      trustLevel: "trusted-local",
      runtime: { backend: "trusted-local", python },
    }] },
  }));
  return {
    configFile,
    snapshots: path.join(directory, "workspaces"),
    grants: path.join(directory, "trust-grants.json"),
    environments: path.join(directory, "environments"),
  };
}

describe("Application Skill runtime IPC", () => {
  it("通过类型化 IPC 暴露授权、撤销、Python 检查与环境准备入口", () => {
    const setup = fixture();
    const handlers = createApplicationSkillRuntimeHandlers(
      new SkillRootStore(setup.configFile),
      setup.snapshots,
      setup.grants,
      setup.environments,
    );

    expect(handlers.reviewTrust({ skillId: "workspace/log-analysis", capabilities: ["python"] })).toMatchObject({
      trustStatus: "missing",
      capabilities: ["python"],
    });
    expect(handlers.grantTrust({ skillId: "workspace/log-analysis", capabilities: ["python"] })).toMatchObject({
      trustStatus: "active",
    });
    expect(handlers.revokeTrust({ skillId: "workspace/log-analysis" })).toMatchObject({ trustStatus: "revoked" });
    expect(() => handlers.reviewTrust({ skillId: "workspace/log-analysis" })).toThrow("capabilities");
  });

  it("注册五个 Application Skill Runtime channel", () => {
    const setup = fixture();
    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcMain = {
      handle: vi.fn((channel: string, callback: (event: unknown, payload: unknown) => unknown) => {
        registered.set(channel, callback);
      }),
    };

    registerApplicationSkillRuntimeIpcHandlers(
      ipcMain,
      setup.configFile,
      setup.snapshots,
      setup.grants,
      setup.environments,
    );

    expect([...registered.keys()]).toEqual([
      APPLICATION_SKILL_CHANNELS.reviewTrust,
      APPLICATION_SKILL_CHANNELS.grantTrust,
      APPLICATION_SKILL_CHANNELS.revokeTrust,
      APPLICATION_SKILL_CHANNELS.checkPython,
      APPLICATION_SKILL_CHANNELS.prepareEnvironment,
    ]);
  });
});
