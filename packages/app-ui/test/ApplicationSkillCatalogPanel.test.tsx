import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  ApplicationSkillCatalogEntryDto,
  ApplicationSkillEnvironmentDto,
  ApplicationSkillPythonCheckDto,
  ApplicationSkillTrustGrantDto,
} from "@jira/shared-ipc";
import type { IpcBridge } from "../src/bridge";
import { ApplicationSkillCatalogPanel } from "../src/components/ApplicationSkillCatalogPanel";

const entry: ApplicationSkillCatalogEntryDto = {
  id: "workspace/log-analysis",
  rootId: "workspace",
  rootScope: "workspace",
  rootPriority: 100,
  skillId: "log-analysis",
  relativePath: "log-analysis",
  name: "Log analysis",
  description: "Analyze a staged Android log.",
  compatibility: "standard",
  status: "ready",
  reasons: [],
  resources: {
    files: 4,
    totalBytes: 512,
    skillBytes: 128,
    scripts: 1,
    references: 1,
    assets: 0,
    toolEntrypoints: 1,
  },
  tools: [
    {
      name: "analyze_log",
      entry: "scripts/analyze.py",
      capabilities: ["python"],
      idempotent: true,
    },
  ],
};

const trust: ApplicationSkillTrustGrantDto = {
  skillId: entry.id,
  rootId: entry.rootId,
  trustLevel: "trusted-local",
  trustStatus: "active",
  bundleHash: "a".repeat(64),
  capabilities: ["python"],
  capabilitiesHash: "b".repeat(64),
  runtimeBackend: "trusted-local",
  invalidReasons: [],
};

const python: ApplicationSkillPythonCheckDto = {
  skillId: entry.id,
  configured: true,
  executable: true,
  version: "Python 3.12.4",
  venvSupported: true,
};

const environment: ApplicationSkillEnvironmentDto = {
  skillId: entry.id,
  key: "env-key",
  state: "ready",
  cached: false,
  progress: ["checking_python", "creating_venv", "ready"],
};

function bridgeFixture(): {
  bridge: IpcBridge;
  calls: Array<{ channel: string; payload: unknown }>;
} {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "applicationSkill.list") return { ok: true, data: [entry] };
      if (
        channel === "applicationSkill.reviewTrust" ||
        channel === "applicationSkill.grantTrust" ||
        channel === "applicationSkill.revokeTrust"
      )
        return { ok: true, data: trust };
      if (channel === "applicationSkill.checkPython") return { ok: true, data: python };
      if (channel === "applicationSkill.prepareEnvironment") return { ok: true, data: environment };
      return { ok: true, data: {} };
    },
    on: () => () => undefined,
  };
  return { bridge, calls };
}

describe("ApplicationSkillCatalogPanel", () => {
  it("展示发现元数据且通过受控 IPC 管理 Trust 和环境，不暴露 Root 路径", async () => {
    const { bridge, calls } = bridgeFixture();
    render(<ApplicationSkillCatalogPanel bridge={bridge} />);

    const row = (await screen.findByText("Log analysis")).closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).getByText("workspace/log-analysis")).toBeTruthy();
    expect(within(row!).queryByText("/workspace/skills")).toBeNull();

    fireEvent.click(within(row!).getByRole("button", { name: "检查 Trust / Python" }));
    expect(await within(row!).findByText("active")).toBeTruthy();
    expect(within(row!).getByText("Python 3.12.4")).toBeTruthy();

    fireEvent.click(within(row!).getByRole("button", { name: "授予 Trust" }));
    fireEvent.click(within(row!).getByRole("button", { name: "准备环境" }));
    expect(await within(row!).findByText("env: ready")).toBeTruthy();

    await vi.waitFor(() => {
      expect(calls).toEqual(
        expect.arrayContaining([
          {
            channel: "applicationSkill.reviewTrust",
            payload: { skillId: entry.id, capabilities: ["python"] },
          },
          { channel: "applicationSkill.checkPython", payload: { skillId: entry.id } },
          {
            channel: "applicationSkill.grantTrust",
            payload: { skillId: entry.id, capabilities: ["python"] },
          },
          { channel: "applicationSkill.prepareEnvironment", payload: { skillId: entry.id } },
        ]),
      );
    });
  });
});
