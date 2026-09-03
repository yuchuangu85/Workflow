import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApplicationSkillCatalogEntryDto, ApplicationSkillRootViewDto } from "@mx/shared-ipc";
import type { IpcBridge } from "../src/bridge";
import { ApplicationSkillRoots } from "../src/components/ApplicationSkillRoots";

const configuredRoot: ApplicationSkillRootViewDto = {
  id: "workspace-skills",
  path: "/workspace/skills",
  scope: "workspace",
  enabled: true,
  priority: 100,
  trustLevel: "read-only",
  runtime: { backend: "trusted-local", python: "/usr/bin/python3" },
  status: "unavailable",
};

function makeBridge(
  initial: ApplicationSkillRootViewDto[] = [configuredRoot],
  entries: ApplicationSkillCatalogEntryDto[] = [],
): {
  bridge: IpcBridge;
  calls: Array<{ channel: string; payload: unknown }>;
} {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  let roots = initial;
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "skillRoot.list" || channel === "skillRoot.rescan") {
        return { ok: true, data: roots };
      }
      if (channel === "skillRoot.catalog") {
        return {
          ok: true,
          data: {
            roots: roots.map((root) => ({
              rootId: root.id,
              status: root.enabled ? root.status : "disabled",
              ...(root.status === "unavailable" ? { reason: "Root 路径不可读取" } : {}),
            })),
            entries,
          },
        };
      }
      if (channel === "skillRoot.save") {
        const root = (payload as { root: ApplicationSkillRootViewDto }).root;
        const view = { ...root, status: "unavailable" as const };
        roots = roots.some((item) => item.id === root.id)
          ? roots.map((item) => (item.id === root.id ? view : item))
          : [...roots, view];
        return { ok: true, data: view };
      }
      if (channel === "skillRoot.delete") {
        roots = roots.filter((item) => item.id !== (payload as { id: string }).id);
        return { ok: true, data: { ok: true } };
      }
      if (channel === "applicationSkill.testActivate") {
        const skillId = (payload as { skillId: string }).skillId;
        return {
          ok: true,
          data: {
            activationId: "ui-test-activation",
            skillId,
            name: "log-analysis",
            description: "Analyze logs when a task fails.",
            bundleHash: "a".repeat(64),
            snapshotStatus: "ready",
            attempts: 1,
            instructions: "not rendered",
            resources: [],
            tools: [],
          },
        };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    },
    on: () => () => undefined,
  };
  return { bridge, calls };
}

describe("ApplicationSkillRoots", () => {
  it("显示用户显式配置的 Root 及 available/unavailable 状态", async () => {
    const { bridge } = makeBridge();
    render(<ApplicationSkillRoots bridge={bridge} />);

    expect(await screen.findByText("workspace-skills")).toBeTruthy();
    expect(screen.getByText("unavailable")).toBeTruthy();
    expect(screen.getByText("workspace")).toBeTruthy();
    expect(screen.getByText("read-only")).toBeTruthy();
    expect(screen.getByText("trusted-local")).toBeTruthy();
  });


  it("展示 Skill 身份、兼容等级、资源摘要、冲突和不可用原因", async () => {
    const entry: ApplicationSkillCatalogEntryDto = {
      id: "workspace-skills/log-analysis",
      rootId: "workspace-skills",
      rootScope: "workspace",
      rootPriority: 100,
      skillId: "log-analysis",
      relativePath: "log-analysis",
      name: "log-analysis",
      description: "Analyze logs when a task fails.",
      compatibility: "standard",
      status: "conflict",
      reasons: ["同一 scope 和 priority 下存在重复 Standard Skill identity；不会自动选择"],
      resources: {
        files: 5,
        totalBytes: 1024,
        skillBytes: 200,
        scripts: 1,
        references: 1,
        assets: 1,
        toolEntrypoints: 1,
      },
      tools: [{ name: "analyze-log", entry: "scripts/analyze.py" }],
    };
    const { bridge } = makeBridge([configuredRoot], [entry]);
    render(<ApplicationSkillRoots bridge={bridge} />);

    expect(await screen.findByRole("heading", { name: "已发现的 Application Skills" })).toBeTruthy();
    expect(screen.getByText("log-analysis")).toBeTruthy();
    expect(screen.getByText("standard")).toBeTruthy();
    expect(screen.getByText("conflict")).toBeTruthy();
    expect(screen.getByText(/文件 5.*scripts 1.*references 1.*assets 1/)).toBeTruthy();
    expect(screen.getByText("analyze-log: scripts/analyze.py")).toBeTruthy();
    expect(screen.getByText(/重复 Standard Skill identity/)).toBeTruthy();
    expect(screen.getByText("Root 路径不可读取")).toBeTruthy();
  });

  it("可测试激活 ready Skill，并仅展示 Bundle Hash、快照状态与尝试次数", async () => {
    const entry: ApplicationSkillCatalogEntryDto = {
      id: "workspace-skills/log-analysis",
      rootId: "workspace-skills",
      rootScope: "workspace",
      rootPriority: 100,
      skillId: "log-analysis",
      relativePath: "log-analysis",
      name: "log-analysis",
      description: "Analyze logs when a task fails.",
      compatibility: "standard",
      status: "ready",
      reasons: [],
      resources: { files: 1, totalBytes: 100, skillBytes: 100, scripts: 0, references: 0, assets: 0, toolEntrypoints: 0 },
      tools: [],
    };
    const { bridge, calls } = makeBridge([configuredRoot], [entry]);
    render(<ApplicationSkillRoots bridge={bridge} />);

    fireEvent.click(await screen.findByRole("button", { name: "测试激活 workspace-skills/log-analysis" }));

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "applicationSkill.testActivate",
        payload: { skillId: "workspace-skills/log-analysis" },
      });
    });
    expect(await screen.findByText(/Bundle Hash: a{64}/)).toBeTruthy();
    expect(screen.getByText("尝试 1 次")).toBeTruthy();
    expect(screen.queryByText("not rendered")).toBeNull();
  });

  it("测试激活失败时展示稳定错误信息", async () => {
    const entry: ApplicationSkillCatalogEntryDto = {
      id: "workspace-skills/log-analysis",
      rootId: "workspace-skills",
      rootScope: "workspace",
      rootPriority: 100,
      skillId: "log-analysis",
      relativePath: "log-analysis",
      name: "log-analysis",
      description: "Analyze logs when a task fails.",
      compatibility: "standard",
      status: "ready",
      reasons: [],
      resources: { files: 1, totalBytes: 100, skillBytes: 100, scripts: 0, references: 0, assets: 0, toolEntrypoints: 0 },
      tools: [],
    };
    const bridge: IpcBridge = {
      invoke: async (channel) => {
        if (channel === "skillRoot.list") return { ok: true, data: [configuredRoot] };
        if (channel === "skillRoot.catalog") {
          return { ok: true, data: { roots: [{ rootId: configuredRoot.id, status: "unavailable" }], entries: [entry] } };
        }
        if (channel === "applicationSkill.testActivate") {
          return { ok: false, error: { code: "E_SKILL_SOURCE_CHANGED", message: "Skill 源目录在激活期间持续变化" } };
        }
        return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
      },
      on: () => () => undefined,
    };
    render(<ApplicationSkillRoots bridge={bridge} />);

    fireEvent.click(await screen.findByRole("button", { name: "测试激活 workspace-skills/log-analysis" }));

    expect(await screen.findByText("Skill 源目录在激活期间持续变化")).toBeTruthy();
  });

  it("可新增 Root，并通过 skillRoot.save 保存作用域、优先级、Trust 和 Runtime", async () => {
    const { bridge, calls } = makeBridge([]);
    render(<ApplicationSkillRoots bridge={bridge} />);
    await screen.findByText("尚未配置 Application Skill Root");

    fireEvent.click(screen.getByRole("button", { name: "新增 Root" }));
    fireEvent.change(screen.getByLabelText("Root ID"), { target: { value: "team-skills" } });
    fireEvent.change(screen.getByLabelText("Root 路径"), { target: { value: "/team/skills" } });
    fireEvent.change(screen.getByLabelText("作用域"), { target: { value: "workspace" } });
    fireEvent.change(screen.getByLabelText("优先级"), { target: { value: "80" } });
    fireEvent.change(screen.getByLabelText("默认 Trust Level"), {
      target: { value: "sandboxed" },
    });
    fireEvent.change(screen.getByLabelText("默认 Runtime"), { target: { value: "container" } });
    fireEvent.change(screen.getByLabelText("Container Engine"), { target: { value: "podman" } });
    fireEvent.change(screen.getByLabelText("Container Image"), {
      target: { value: "registry.example/team-skill@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    });
    fireEvent.change(screen.getByLabelText("Container Network"), { target: { value: "bridge" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 Root" }));

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skillRoot.save",
        payload: {
          root: {
            id: "team-skills",
            path: "/team/skills",
            scope: "workspace",
            enabled: true,
            priority: 80,
            trustLevel: "sandboxed",
            runtime: {
              backend: "container",
              container: {
                engine: "podman",
                image: "registry.example/team-skill@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                network: "bridge",
              },
            },
          },
        },
      });
    });
    expect(await screen.findByText("team-skills")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "保存 Root" })).toBeNull();
  });

  it("支持启用/禁用、编辑和删除已配置 Root", async () => {
    const { bridge, calls } = makeBridge();
    render(<ApplicationSkillRoots bridge={bridge} />);
    await screen.findByText("workspace-skills");

    fireEvent.click(screen.getByRole("button", { name: "禁用 workspace-skills" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skillRoot.save",
        payload: {
          root: {
            id: configuredRoot.id,
            path: configuredRoot.path,
            scope: configuredRoot.scope,
            enabled: false,
            priority: configuredRoot.priority,
            trustLevel: configuredRoot.trustLevel,
            runtime: configuredRoot.runtime,
          },
        },
      });
    });
    expect(await screen.findByRole("button", { name: "启用 workspace-skills" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "编辑 workspace-skills" }));
    expect(screen.getByLabelText("Root ID")).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "取消编辑" }));

    fireEvent.click(screen.getByRole("button", { name: "删除 workspace-skills" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skillRoot.delete",
        payload: { id: "workspace-skills" },
      });
    });
    expect(await screen.findByText("尚未配置 Application Skill Root")).toBeTruthy();
  });

  it("保存校验失败时展示 IPC 错误并保留编辑内容", async () => {
    const bridge: IpcBridge = {
      invoke: async (channel) =>
        channel === "skillRoot.list"
          ? { ok: true, data: [] }
          : channel === "skillRoot.catalog"
            ? { ok: true, data: { roots: [], entries: [] } }
            : { ok: false, error: { code: "E_VALIDATION", message: "Root 路径必须是绝对路径" } },
      on: () => () => undefined,
    };
    render(<ApplicationSkillRoots bridge={bridge} />);
    await screen.findByText("尚未配置 Application Skill Root");

    fireEvent.click(screen.getByRole("button", { name: "新增 Root" }));
    fireEvent.change(screen.getByLabelText("Root ID"), { target: { value: "bad-root" } });
    fireEvent.change(screen.getByLabelText("Root 路径"), { target: { value: "relative/path" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 Root" }));

    expect(await screen.findByText("Root 路径必须是绝对路径")).toBeTruthy();
    expect(screen.getByDisplayValue("relative/path")).toBeTruthy();
  });
});

describe("ApplicationSkillRoots Runtime", () => {
  it("清楚说明 Trust Level 边界，并展示 Grant、Python 检查和离线环境进度", async () => {
    const entry: ApplicationSkillCatalogEntryDto = {
      id: "workspace-skills/log-analysis",
      rootId: "workspace-skills",
      rootScope: "workspace",
      rootPriority: 100,
      skillId: "log-analysis",
      relativePath: "log-analysis",
      name: "log-analysis",
      description: "Analyze logs when a task fails.",
      compatibility: "standard",
      status: "ready",
      reasons: [],
      resources: { files: 1, totalBytes: 100, skillBytes: 100, scripts: 0, references: 0, assets: 0, toolEntrypoints: 0 },
      tools: [],
    };
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const bridge: IpcBridge = {
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "skillRoot.list") return { ok: true, data: [configuredRoot] };
        if (channel === "skillRoot.catalog") return { ok: true, data: { roots: [], entries: [entry] } };
        if (channel === "applicationSkill.grantTrust") {
          return {
            ok: true,
            data: {
              skillId: entry.id,
              rootId: entry.rootId,
              trustLevel: "trusted-local",
              trustStatus: "active",
              bundleHash: "b".repeat(64),
              capabilities: ["python"],
              capabilitiesHash: "c".repeat(64),
              runtimeBackend: "trusted-local",
              invalidReasons: [],
            },
          };
        }
        if (channel === "applicationSkill.checkPython") {
          return {
            ok: true,
            data: { skillId: entry.id, configured: true, executable: true, version: "3.12.4", venvSupported: true },
          };
        }
        if (channel === "applicationSkill.prepareEnvironment") {
          return {
            ok: true,
            data: {
              skillId: entry.id,
              key: "d".repeat(64),
              state: "ready",
              cached: false,
              progress: ["checking_python", "creating_venv", "installing_offline", "ready"],
            },
          };
        }
        return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
      },
      on: () => () => undefined,
    };
    render(<ApplicationSkillRoots bridge={bridge} />);

    expect(await screen.findByText(/不是强安全沙箱/)).toBeTruthy();
    expect(screen.getByText(/不会绕过任务级网络、Secret 或外部子进程门禁/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "授权" }));
    expect(await screen.findByText("grant: active")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "检查 Python" }));
    expect(await screen.findByText(/Python: 已配置.*3\.12\.4/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "离线准备环境" }));
    expect(await screen.findByText(/环境: ready.*checking_python.*ready/)).toBeTruthy();

    expect(calls).toContainEqual({
      channel: "applicationSkill.grantTrust",
      payload: { skillId: entry.id, capabilities: ["python"] },
    });
    expect(calls).toContainEqual({ channel: "applicationSkill.checkPython", payload: { skillId: entry.id } });
    expect(calls).toContainEqual({ channel: "applicationSkill.prepareEnvironment", payload: { skillId: entry.id } });
  });

  it("对声明 Tool 发起 JSON 测试调用并展示结果、Artifact Handle 和稳定错误码", async () => {
    const entry: ApplicationSkillCatalogEntryDto = {
      id: "workspace-skills/log-analysis",
      rootId: "workspace-skills",
      rootScope: "workspace",
      rootPriority: 100,
      skillId: "log-analysis",
      relativePath: "log-analysis",
      name: "log-analysis",
      description: "Analyze logs when a task fails.",
      compatibility: "standard",
      status: "ready",
      reasons: [],
      resources: { files: 2, totalBytes: 200, skillBytes: 100, scripts: 1, references: 0, assets: 0, toolEntrypoints: 1 },
      tools: [{
        name: "analyze-log",
        description: "Analyze a log payload.",
        entry: "scripts/analyze.py",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
      }],
    };
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const bridge: IpcBridge = {
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "skillRoot.list") return { ok: true, data: [configuredRoot] };
        if (channel === "skillRoot.catalog") return { ok: true, data: { roots: [], entries: [entry] } };
        if (channel === "applicationSkill.testTool") {
          if ((payload as { input?: { query?: string } }).input?.query === "fail") {
            return { ok: false, error: { code: "E_SKILL_ENVIRONMENT_REQUIRED", message: "请先准备环境" } };
          }
          return {
            ok: true,
            data: {
              runId: "run-1",
              skillId: entry.id,
              toolName: "analyze-log",
              ok: true,
              result: { summary: "done" },
              artifacts: [{ handle: "application-skill-artifact://run-1/report.json", path: "report.json", bytes: 3 }],
              stderr: "diagnostic",
              stderrTruncated: false,
              durationMs: 12,
              backend: "trusted-local",
            },
          };
        }
        return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
      },
      on: () => () => undefined,
    };
    render(<ApplicationSkillRoots bridge={bridge} />);

    const input = await screen.findByLabelText(`Tool 输入 analyze-log ${entry.id}`);
    fireEvent.change(input, { target: { value: '{"query":"ANR"}' } });
    fireEvent.click(screen.getByRole("button", { name: "测试 Tool" }));

    expect((await screen.findByLabelText(`Tool 结果 analyze-log ${entry.id}`)).textContent).toContain('"summary": "done"');
    expect(screen.getByText(/application-skill-artifact:\/\/run-1\/report\.json/)).toBeTruthy();
    expect(calls).toContainEqual({
      channel: "applicationSkill.testTool",
      payload: {
        taskId: "ui-test-workspace-skills-log-analysis",
        skillId: entry.id,
        toolName: "analyze-log",
        input: { query: "ANR" },
      },
    });

    fireEvent.change(input, { target: { value: '{"query":"fail"}' } });
    fireEvent.click(screen.getByRole("button", { name: "测试 Tool" }));
    expect(await screen.findByText("E_SKILL_ENVIRONMENT_REQUIRED: 请先准备环境")).toBeTruthy();
  });
});
