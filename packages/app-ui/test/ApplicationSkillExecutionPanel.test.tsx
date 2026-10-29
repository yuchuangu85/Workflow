import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ApplicationSkillCatalogEntryDto,
  ApplicationSkillProviderListDto,
  ApplicationSkillRunDto,
  ApplicationSkillToolRunDto,
} from "@jira/shared-ipc";
import type { BridgeInvokeResult, IpcBridge } from "../src/bridge";
import { ApplicationSkillExecutionPanel } from "../src/components/ApplicationSkillExecutionPanel";

const entry: ApplicationSkillCatalogEntryDto = {
  id: "builtin/example",
  rootId: "builtin",
  rootScope: "user",
  rootPriority: 0,
  skillId: "example",
  relativePath: "example",
  name: "Example Skill",
  description: "Analyze input",
  compatibility: "standard",
  status: "ready",
  reasons: [],
  resources: {
    files: 4,
    totalBytes: 512,
    skillBytes: 128,
    scripts: 1,
    references: 1,
    assets: 1,
    toolEntrypoints: 1,
  },
  tools: [{ name: "analyze", entry: "scripts/analyze.py", inputSchema: { type: "object" } }],
};

function makeRun(
  id = "run-1",
  patch: Partial<ApplicationSkillRunDto> = {},
): ApplicationSkillRunDto {
  return {
    id,
    commandId: `command-${id}`,
    skillId: entry.id,
    kind: "invoke",
    status: "running",
    createdAt: "2026-10-29T00:00:00Z",
    updatedAt: "2026-10-29T00:00:00Z",
    ...patch,
  };
}

const providerCatalog: ApplicationSkillProviderListDto = {
  defaultId: "codex",
  providers: [
    { id: "codex", name: "Local Codex", runtime: "codex-sdk", enabled: true },
    { id: "claude", name: "Local Claude", runtime: "claude-agent-sdk", enabled: true },
    { id: "ordinary", name: "Ordinary Profile", runtime: "none", enabled: true },
    { id: "in-process", name: "In-process Profile", runtime: "in-process", enabled: true },
    { id: "disabled", name: "Disabled Profile", runtime: "codex-sdk", enabled: false },
  ],
};

function fixture(
  initial: ApplicationSkillRunDto[] = [],
  providers: ApplicationSkillProviderListDto = { providers: [] },
) {
  const runs = new Map(initial.map((run) => [run.id, run]));
  let providerState = { ...providers, providers: [...providers.providers] };
  const invoke = vi.fn(async (channel: string, payload: unknown): Promise<BridgeInvokeResult> => {
    const data = payload as Record<string, unknown>;
    if (channel === "applicationSkill.listProviders") return { ok: true, data: providerState };
    if (channel === "applicationSkill.saveProvider") {
      const saved = {
        id: String(data.id),
        name: String(data.name),
        runtime: data.runtime as "codex-sdk" | "claude-agent-sdk",
        enabled: Boolean(data.enabled),
      };
      providerState = {
        ...providerState,
        providers: [
          ...providerState.providers.filter((provider) => provider.id !== saved.id),
          saved,
        ],
      };
      return { ok: true, data: saved };
    }
    if (channel === "applicationSkill.listRuns")
      return { ok: true, data: { runs: [...runs.values()] } };
    if (channel === "applicationSkill.getRun") return { ok: true, data: runs.get(String(data.id)) };
    if (channel === "applicationSkill.runEvents")
      return {
        ok: true,
        data: {
          events: [
            { sequence: 1, at: "2026-10-29T00:00:00Z", type: "running", message: "started" },
          ],
        },
      };
    if (channel === "applicationSkill.invoke" || channel === "applicationSkill.runTool") {
      const run = makeRun(`run-${runs.size + 1}`, {
        kind: channel === "applicationSkill.invoke" ? "invoke" : "tool",
        skillId: String(data.skillId),
        commandId: String(data.commandId),
        ...(data.toolName ? { toolName: String(data.toolName) } : {}),
      });
      runs.set(run.id, run);
      return { ok: true, data: run };
    }
    if (channel === "applicationSkill.cancelRun") {
      const run = { ...runs.get(String(data.id))!, status: "cancelled" as const };
      runs.set(run.id, run);
      return { ok: true, data: run };
    }
    if (channel === "applicationSkill.prepareEnvironment")
      return {
        ok: true,
        data: {
          skillId: data.skillId,
          key: "environment",
          state: "ready",
          cached: false,
          progress: ["ready"],
        },
      };
    if (channel === "applicationSkill.import")
      return {
        ok: true,
        data: {
          skillId: "user/imported",
          rootId: "user",
          name: "Imported Skill",
          files: 6,
          scripts: 2,
          tools: 1,
          warnings: ["需要配置解释器并授予 Trust"],
        },
      };
    return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
  });
  const bridge: IpcBridge = { invoke, on: () => () => undefined };
  return { bridge, invoke, runs };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

function fillProviderForm(id = "gui-codex", name = "GUI Codex"): void {
  fireEvent.click(screen.getByText("配置 Agent 后端"));
  fireEvent.change(screen.getByLabelText("后端 ID"), { target: { value: id } });
  fireEvent.change(screen.getByLabelText("后端名称"), { target: { value: name } });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ApplicationSkillExecutionPanel", () => {
  it("shows empty and disabled states without invoking a Skill", async () => {
    const { bridge, invoke } = fixture();
    render(<ApplicationSkillExecutionPanel bridge={bridge} entries={[]} onImported={vi.fn()} />);
    expect(await screen.findByText("暂无 Skill 运行记录")).toBeTruthy();
    expect(screen.getByText("尚无可执行的 Application Skill")).toBeTruthy();
    expect(screen.getByRole("button", { name: "指令调用" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "脚本执行" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "导入完整 Skill" })).toHaveProperty("disabled", true);
    expect(invoke.mock.calls).toEqual(
      expect.arrayContaining([
        ["applicationSkill.listRuns", {}],
        ["applicationSkill.listProviders", {}],
      ]),
    );
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("imports an explicit full directory, preserves warnings and refreshes the catalog", async () => {
    const { bridge, invoke } = fixture();
    const onImported = vi.fn();
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={onImported} />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    fireEvent.change(screen.getByLabelText("宿主 Skill 目录"), {
      target: { value: " /host/skills/example " },
    });
    fireEvent.change(screen.getByLabelText("导入名称"), { target: { value: " imported " } });
    fireEvent.click(screen.getByRole("button", { name: "导入完整 Skill" }));
    expect(await screen.findByText(/已导入 Imported Skill/)).toBeTruthy();
    expect(screen.getByText("需要配置解释器并授予 Trust")).toBeTruthy();
    expect(invoke.mock.calls).toContainEqual([
      "applicationSkill.import",
      { path: "/host/skills/example", name: "imported" },
    ]);
    expect(onImported).toHaveBeenCalledOnce();
    expect(invoke.mock.calls.some(([channel]) => channel.includes("grantTrust"))).toBe(false);
  });

  it("validates JSON and supports both invocation and a declared tool with unique command IDs", async () => {
    const { bridge, invoke } = fixture();
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    fireEvent.change(screen.getByLabelText("JSON 输入"), { target: { value: "{broken" } });
    expect(screen.getByText("输入必须是有效 JSON")).toBeTruthy();
    expect(screen.getByRole("button", { name: "指令调用" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "脚本执行" })).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("JSON 输入"), { target: { value: '{"text":"hello"}' } });
    fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    expect(await screen.findByRole("button", { name: "查看运行 run-1" })).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "脚本执行" })).toHaveProperty("disabled", false),
    );
    fireEvent.click(screen.getByRole("button", { name: "脚本执行" }));
    expect(await screen.findByRole("button", { name: "查看运行 run-2" })).toBeTruthy();
    const commands = invoke.mock.calls.filter(([channel]) =>
      ["applicationSkill.invoke", "applicationSkill.runTool"].includes(channel),
    );
    expect(commands).toEqual([
      [
        "applicationSkill.invoke",
        { skillId: entry.id, input: { text: "hello" }, commandId: expect.any(String) },
      ],
      [
        "applicationSkill.runTool",
        {
          skillId: entry.id,
          input: { text: "hello" },
          toolName: "analyze",
          commandId: expect.any(String),
        },
      ],
    ]);
    expect((commands[0][1] as { commandId: string }).commandId).not.toBe(
      (commands[1][1] as { commandId: string }).commandId,
    );
  });

  it("resets tool selection across Skills and blocks unavailable Skills and undeclared scripts", async () => {
    const { bridge, invoke } = fixture();
    const readOnly = { ...entry, id: "user/read-only", name: "Read only", tools: [] };
    const invalid = {
      ...entry,
      id: "user/invalid",
      name: "Invalid",
      status: "invalid" as const,
      reasons: ["invalid manifest"],
    };
    render(
      <ApplicationSkillExecutionPanel
        bridge={bridge}
        entries={[entry, readOnly, invalid]}
        onImported={vi.fn()}
      />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    fireEvent.change(screen.getByLabelText("执行 Skill"), { target: { value: readOnly.id } });
    expect(screen.getByText("此 Skill 未声明脚本 Tool")).toBeTruthy();
    expect(screen.getByRole("button", { name: "脚本执行" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "指令调用" })).toHaveProperty("disabled", false);
    fireEvent.change(screen.getByLabelText("执行 Skill"), { target: { value: invalid.id } });
    expect(screen.getByText("当前 Skill 不可用：invalid manifest")).toBeTruthy();
    expect(screen.getByRole("button", { name: "指令调用" })).toHaveProperty("disabled", true);
    expect(invoke.mock.calls.some(([channel]) => channel === "applicationSkill.invoke")).toBe(
      false,
    );
  });

  it("shows results, artifacts, events and host failures; only active runs can be cancelled", async () => {
    const completed = makeRun("done", {
      status: "completed",
      kind: "tool",
      toolName: "analyze",
      result: {
        runId: "done",
        skillId: entry.id,
        toolName: "analyze",
        ok: true,
        result: { count: 3 },
        artifacts: [
          {
            path: "report.json",
            bytes: 123,
            handle: "application-skill-artifact://done/report.json",
          },
        ],
        stderr: "diagnostic",
        stderrTruncated: true,
        durationMs: 42,
        backend: "trusted-local",
      },
    });
    const failed = makeRun("failed", {
      status: "failed",
      error: { code: "E_SKILL_GRANT_REQUIRED", message: "Trust required" },
    });
    const { bridge, invoke } = fixture([completed, failed, makeRun("active")]);
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "查看运行 done" }));
    expect(await screen.findByText('"count": 3', { exact: false })).toBeTruthy();
    expect(screen.getByText("report.json")).toBeTruthy();
    expect(screen.getByText("application-skill-artifact://done/report.json")).toBeTruthy();
    expect(screen.getByText("脚本诊断（已截断）")).toBeTruthy();
    expect(screen.getByRole("button", { name: "取消运行" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "查看运行 failed" }));
    expect(await screen.findByText("E_SKILL_GRANT_REQUIRED: Trust required")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看运行 active" }));
    const detail = screen.getByRole("region", { name: "运行详情" });
    await within(detail).findByText(/started/);
    fireEvent.click(within(detail).getByRole("button", { name: "取消运行" }));
    expect(await within(detail).findByText("cancelled")).toBeTruthy();
    expect(invoke.mock.calls).toContainEqual(["applicationSkill.cancelRun", { id: "active" }]);
    expect(within(detail).getByRole("button", { name: "取消运行" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("polls with event cursors, pauses while hidden, slows when idle and stops after unmount", async () => {
    vi.useFakeTimers();
    const { bridge, invoke, runs } = fixture([makeRun()]);
    const { unmount } = render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "查看运行 run-1" }));
    await flush();
    const calls = invoke.mock.calls.length;
    const visibility = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(invoke.mock.calls.length).toBe(calls);
    visibility.mockReturnValue(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(invoke.mock.calls).toContainEqual([
      "applicationSkill.runEvents",
      { id: "run-1", afterSequence: 1 },
    ]);
    runs.set("run-1", makeRun("run-1", { status: "completed", result: { response: "Finished" } }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByText("Finished")).toBeTruthy();
    const settled = invoke.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(invoke.mock.calls.length).toBe(settled);
    runs.set("external", makeRun("external"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(screen.getByRole("button", { name: "查看运行 external" })).toBeTruthy();
    const beforeUnmount = invoke.mock.calls.length;
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(invoke.mock.calls.length).toBe(beforeUnmount);
    visibility.mockRestore();
  });

  it("does not overlap slow polling requests and ignores their result after unmount", async () => {
    vi.useFakeTimers();
    let resolve!: (value: BridgeInvokeResult) => void;
    const invoke = vi.fn<IpcBridge["invoke"]>((channel) =>
      channel === "applicationSkill.listProviders"
        ? Promise.resolve({ ok: true, data: { providers: [] } })
        : new Promise<BridgeInvokeResult>((done) => {
            resolve = done;
          }),
    );
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    const { unmount } = render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(
      invoke.mock.calls.filter(([channel]) => channel === "applicationSkill.listRuns"),
    ).toHaveLength(1);
    unmount();
    await act(async () => {
      resolve({ ok: true, data: { runs: [makeRun()] } });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(
      invoke.mock.calls.filter(([channel]) => channel === "applicationSkill.listRuns"),
    ).toHaveLength(1);
  });

  it("handles old mock bridges and unsupported hosts without background retries, with manual retry", async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async () => ({ ok: true, data: {} }));
    render(
      <ApplicationSkillExecutionPanel
        bridge={{ invoke, on: () => () => undefined }}
        entries={[entry]}
        onImported={vi.fn()}
      />,
    );
    await flush();
    expect(screen.getByText(/Skill 执行接口不可用或响应无效/)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "刷新运行" }));
    await flush();
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("preserves input and reuses the command ID when retrying an ambiguous submission failure", async () => {
    const { bridge, invoke } = fixture();
    const original = bridge.invoke;
    let fail = true;
    const commands: unknown[] = [];
    bridge.invoke = async (channel, payload) => {
      if (channel === "applicationSkill.invoke") {
        commands.push(payload);
        if (fail) {
          fail = false;
          return { ok: false, error: { code: "E_TRANSPORT", message: "Connection lost" } };
        }
      }
      return original(channel, payload);
    };
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    fireEvent.change(screen.getByLabelText("JSON 输入"), { target: { value: '{"value":1}' } });
    fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    expect(await screen.findByText("E_TRANSPORT: Connection lost")).toBeTruthy();
    expect(screen.getByLabelText("JSON 输入")).toHaveProperty("value", '{"value":1}');
    fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    await screen.findByRole("button", { name: "查看运行 run-1" });
    expect(commands[0]).toEqual(commands[1]);
    expect(
      invoke.mock.calls.filter(([channel]) => channel === "applicationSkill.invoke"),
    ).toHaveLength(1);
  });

  it("prepares the selected Node or Shell Tool environment without falling back to Python", async () => {
    const { bridge, invoke } = fixture();
    const tools = [
      { name: "node_tool", entry: "scripts/run.js", runtime: "node" as const },
      { name: "shell_tool", entry: "scripts/run.sh", runtime: "shell" as const },
    ];
    render(
      <ApplicationSkillExecutionPanel
        bridge={bridge}
        entries={[{ ...entry, tools }]}
        onImported={vi.fn()}
      />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    expect(screen.getByRole("option", { name: "node_tool · node" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("声明 Tool"), { target: { value: "shell_tool" } });
    fireEvent.click(screen.getByRole("button", { name: "准备 Tool 环境" }));
    expect(await screen.findByText("Tool 环境：ready")).toBeTruthy();
    expect(invoke.mock.calls).toContainEqual([
      "applicationSkill.prepareEnvironment",
      { skillId: entry.id, toolName: "shell_tool" },
    ]);
    fireEvent.change(screen.getByLabelText("声明 Tool"), { target: { value: "node_tool" } });
    expect(screen.queryByText("Tool 环境：ready")).toBeNull();
  });

  it("ignores late detail responses after switching to another run", async () => {
    const first = makeRun("first", { status: "completed" });
    const second = makeRun("second", {
      status: "completed",
      result: { response: "Second result" },
    });
    const { bridge } = fixture([first, second]);
    const original = bridge.invoke;
    let resolve!: (value: BridgeInvokeResult) => void;
    bridge.invoke = (channel, payload) =>
      channel === "applicationSkill.getRun" && (payload as { id: string }).id === first.id
        ? new Promise((done) => {
            resolve = done;
          })
        : original(channel, payload);
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    const firstButton = await screen.findByRole("button", { name: "查看运行 first" });
    await act(async () => {
      fireEvent.click(firstButton);
    });
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    fireEvent.click(screen.getByRole("button", { name: "查看运行 second" }));
    expect(await screen.findByText("Second result")).toBeTruthy();
    await act(async () => {
      resolve({ ok: true, data: { ...first, result: { response: "Stale result" } } });
    });
    expect(screen.queryByText("Stale result")).toBeNull();
    expect(screen.getByText("Second result")).toBeTruthy();
  });

  it("downloads confirmed invocation tool artifacts as a Blob, not paths mentioned in the response", async () => {
    vi.useFakeTimers();
    const handle = "application-skill-artifact://tool-run/report.bin";
    const tool: ApplicationSkillToolRunDto = {
      runId: "tool-run",
      skillId: entry.id,
      toolName: "analyze",
      ok: true,
      result: { count: 3 },
      artifacts: [{ path: "reports/report.bin", handle, bytes: 4 }],
      stderr: "",
      stderrTruncated: false,
      durationMs: 10,
      backend: "trusted-local",
    };
    const { bridge, invoke } = fixture([
      makeRun("download", {
        status: "completed",
        result: {
          response: "Download /tmp/model-only.txt",
          toolRuns: [tool],
        },
      }),
    ]);
    const original = bridge.invoke;
    const reads: unknown[] = [];
    bridge.invoke = async (channel, payload) => {
      if (channel === "applicationSkill.readArtifact") {
        reads.push(payload);
        const offset = (payload as { offset: number }).offset;
        return {
          ok: true,
          data: {
            path: "reports/report.bin",
            totalBytes: 4,
            offset,
            bytes: 2,
            encoding: "base64",
            content: offset === 0 ? "AP8=" : "gAo=",
            eof: offset === 2,
          },
        };
      }
      return original(channel, payload);
    };
    const createObjectURL = vi.fn<(blob: Blob) => string>(() => "blob:confirmed-artifact");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe("report.bin");
      expect(this.getAttribute("href")).toBe("blob:confirmed-artifact");
    });
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "查看运行 download" }));
    });
    expect(screen.queryByRole("button", { name: /model-only/ })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "下载产物 reports/report.bin" }));
    });
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(createObjectURL.mock.calls[0][0]).toMatchObject({
      size: 4,
      type: "application/octet-stream",
    });
    expect(click).toHaveBeenCalledOnce();
    expect(reads).toEqual(
      [0, 2].map((offset) => ({ id: "download", handle, offset, length: 256 * 1024 })),
    );
    expect(
      invoke.mock.calls.filter(([channel]) => channel === "applicationSkill.getRun").length,
    ).toBeGreaterThanOrEqual(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:confirmed-artifact");
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it("surfaces denied artifact reads without publishing a partial download", async () => {
    const result: ApplicationSkillToolRunDto = {
      runId: "tool-run",
      skillId: entry.id,
      toolName: "analyze",
      ok: true,
      result: {},
      artifacts: [{ path: "report.bin", handle: "confirmed-handle", bytes: 1 }],
      stderr: "",
      stderrTruncated: false,
      durationMs: 1,
      backend: "trusted-local",
    };
    const { bridge } = fixture([makeRun("denied", { status: "completed", kind: "tool", result })]);
    const original = bridge.invoke;
    bridge.invoke = async (channel, payload) =>
      channel === "applicationSkill.readArtifact"
        ? { ok: false, error: { code: "E_PERMISSION", message: "产物已变化" } }
        : original(channel, payload);
    const createObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "查看运行 denied" }));
    fireEvent.click(await screen.findByRole("button", { name: "下载产物 report.bin" }));
    expect(await screen.findByText("E_PERMISSION: 产物已变化")).toBeTruthy();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "下载产物 report.bin" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("abandons an in-flight artifact download when the panel unmounts", async () => {
    const result: ApplicationSkillToolRunDto = {
      runId: "tool-run",
      skillId: entry.id,
      toolName: "analyze",
      ok: true,
      result: {},
      artifacts: [{ path: "report.bin", handle: "confirmed-handle", bytes: 1 }],
      stderr: "",
      stderrTruncated: false,
      durationMs: 1,
      backend: "trusted-local",
    };
    const { bridge } = fixture([
      makeRun("unmounted", { status: "completed", kind: "tool", result }),
    ]);
    const original = bridge.invoke;
    let resolve!: (value: BridgeInvokeResult) => void;
    bridge.invoke = (channel, payload) =>
      channel === "applicationSkill.readArtifact"
        ? new Promise((done) => {
            resolve = done;
          })
        : original(channel, payload);
    const createObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL: vi.fn() });
    const { unmount } = render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    const row = await screen.findByRole("button", { name: "查看运行 unmounted" });
    await act(async () => {
      fireEvent.click(row);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "下载产物 report.bin" }));
    });
    expect(resolve).toBeTypeOf("function");
    unmount();
    await act(async () => {
      resolve({
        ok: true,
        data: {
          path: "report.bin",
          totalBytes: 1,
          offset: 0,
          bytes: 1,
          encoding: "base64",
          content: "AA==",
          eof: true,
        },
      });
    });
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("selects enabled SDK and ordinary providers only for invocation, leaving scripts independent", async () => {
    const { bridge, invoke } = fixture([], providerCatalog);
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    const selector = screen.getByLabelText("Agent 后端");
    await screen.findByRole("option", { name: "Local Codex · codex-sdk" });
    expect(selector).toHaveProperty("value", "");
    expect(screen.getByRole("option", { name: "默认Agent" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Local Claude · claude-agent-sdk" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "In-process Profile · in-process" })).toBeTruthy();
    expect(
      screen.getByRole("option", { name: "Disabled Profile · codex-sdk · 已禁用" }),
    ).toHaveProperty("disabled", true);

    fireEvent.change(selector, { target: { value: "codex" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    });
    await screen.findByRole("button", { name: "查看运行 run-1" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "脚本执行" }));
    });
    await screen.findByRole("button", { name: "查看运行 run-2" });
    fireEvent.change(selector, { target: { value: "ordinary" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    });
    await screen.findByRole("button", { name: "查看运行 run-3" });
    fireEvent.change(selector, { target: { value: "" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    });
    await screen.findByRole("button", { name: "查看运行 run-4" });
    const commands = invoke.mock.calls.filter(([channel]) =>
      ["applicationSkill.invoke", "applicationSkill.runTool"].includes(channel),
    );
    expect(commands).toEqual([
      [
        "applicationSkill.invoke",
        { skillId: entry.id, input: {}, commandId: expect.any(String), profileId: "codex" },
      ],
      [
        "applicationSkill.runTool",
        { skillId: entry.id, input: {}, commandId: expect.any(String), toolName: "analyze" },
      ],
      [
        "applicationSkill.invoke",
        { skillId: entry.id, input: {}, commandId: expect.any(String), profileId: "ordinary" },
      ],
      ["applicationSkill.invoke", { skillId: entry.id, input: {}, commandId: expect.any(String) }],
    ]);
  });

  it.each(["unsupported", "malformed", "rejected"])(
    "falls back to the default Agent when provider discovery is %s",
    async (failure) => {
      const { bridge, invoke } = fixture();
      const original = bridge.invoke;
      bridge.invoke = async (channel, payload) => {
        if (channel !== "applicationSkill.listProviders") return original(channel, payload);
        if (failure === "rejected") throw new Error("Provider catalog unavailable");
        return failure === "malformed"
          ? { ok: true, data: {} }
          : {
              ok: false,
              error: { code: "E_CHANNEL_UNKNOWN", message: "Unsupported provider catalog" },
            };
      };
      render(
        <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
      );
      await screen.findByText("暂无 Skill 运行记录");
      expect(screen.getByLabelText("Agent 后端")).toHaveProperty("value", "");
      expect(within(screen.getByLabelText("Agent 后端")).getAllByRole("option")).toHaveLength(1);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", { name: "脚本执行" })).toHaveProperty("disabled", false);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
      });
      await screen.findByRole("button", { name: "查看运行 run-1" });
      const payload = invoke.mock.calls.find(
        ([channel]) => channel === "applicationSkill.invoke",
      )?.[1];
      expect(payload).toEqual({ skillId: entry.id, input: {}, commandId: expect.any(String) });
    },
  );

  it("uses a new command ID when switching providers after an ambiguous invocation failure", async () => {
    const { bridge } = fixture([], providerCatalog);
    const original = bridge.invoke;
    const commands: Array<{ commandId: string; profileId: string }> = [];
    bridge.invoke = async (channel, payload) => {
      if (channel === "applicationSkill.invoke") {
        commands.push(payload as (typeof commands)[number]);
        if (commands.length === 1)
          return { ok: false, error: { code: "E_TRANSPORT", message: "Connection lost" } };
      }
      return original(channel, payload);
    };
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await screen.findByRole("option", { name: "Local Codex · codex-sdk" });
    fireEvent.change(screen.getByLabelText("Agent 后端"), { target: { value: "codex" } });
    fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    await screen.findByText("E_TRANSPORT: Connection lost");
    fireEvent.change(screen.getByLabelText("Agent 后端"), { target: { value: "claude" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    });
    await screen.findByRole("button", { name: "查看运行 run-1" });
    expect(commands.map((command) => command.profileId)).toEqual(["codex", "claude"]);
    expect(commands[0].commandId).not.toBe(commands[1].commandId);
  });

  it("configures an SDK provider in a collapsed form, clears the password and selects it after refresh", async () => {
    const { bridge, invoke } = fixture([], providerCatalog);
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    expect(screen.getByText("配置 Agent 后端").closest("details")).toHaveProperty("open", false);
    expect(screen.queryByLabelText("后端 API Key")).toBeNull();
    fillProviderForm(" gui-codex ", " GUI Codex ");
    expect(screen.getByLabelText("后端 API Key")).toHaveProperty("value", "");
    expect(screen.getByLabelText("后端 API Key")).toHaveProperty("type", "password");
    fireEvent.change(screen.getByLabelText("后端 Model"), { target: { value: " chosen-model " } });
    fireEvent.change(screen.getByLabelText("后端 Endpoint"), {
      target: { value: "https://sdk.example.test/v1" },
    });
    fireEvent.change(screen.getByLabelText("后端 API Key"), { target: { value: "test-only-key" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存 Agent 后端" }));
    });
    await screen.findByText("已保存 Agent 后端：GUI Codex");
    expect(screen.getByLabelText("后端 API Key")).toHaveProperty("value", "");
    expect(screen.getByLabelText("Agent 后端")).toHaveProperty("value", "gui-codex");
    expect(document.body.textContent).not.toContain("test-only-key");
    const saveIndex = invoke.mock.calls.findIndex(
      ([channel]) => channel === "applicationSkill.saveProvider",
    );
    expect(invoke.mock.calls[saveIndex]).toEqual([
      "applicationSkill.saveProvider",
      {
        id: "gui-codex",
        name: "GUI Codex",
        runtime: "codex-sdk",
        enabled: true,
        model: "chosen-model",
        endpoint: "https://sdk.example.test/v1",
        apiKey: "test-only-key",
      },
    ]);
    expect(invoke.mock.calls.slice(saveIndex + 1)).toContainEqual([
      "applicationSkill.listProviders",
      {},
    ]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "指令调用" }));
    });
    expect(invoke.mock.calls).toContainEqual([
      "applicationSkill.invoke",
      {
        skillId: entry.id,
        input: {},
        commandId: expect.any(String),
        profileId: "gui-codex",
      },
    ]);
  });

  it("saves explicit loopback Claude configuration without a key and respects the enabled toggle", async () => {
    const { bridge, invoke } = fixture();
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    fillProviderForm("gui-claude", "GUI Claude");
    fireEvent.change(screen.getByLabelText("后端 Runtime"), {
      target: { value: "claude-agent-sdk" },
    });
    fireEvent.change(screen.getByLabelText("后端 Endpoint"), {
      target: { value: "http://127.0.0.1:12345/v1" },
    });
    fireEvent.click(screen.getByRole("switch", { name: "启用后端" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存 Agent 后端" }));
    });
    await screen.findByText("已保存 Agent 后端：GUI Claude");
    expect(invoke.mock.calls).toContainEqual([
      "applicationSkill.saveProvider",
      {
        id: "gui-claude",
        name: "GUI Claude",
        runtime: "claude-agent-sdk",
        enabled: false,
        endpoint: "http://127.0.0.1:12345/v1",
      },
    ]);
    expect(
      screen.getByRole("option", { name: "GUI Claude · claude-agent-sdk · 已禁用" }),
    ).toHaveProperty("disabled", true);
    expect(screen.getByLabelText("Agent 后端")).toHaveProperty("value", "");
  });

  it.each(["", "https://sdk.example.test/v1", "http://localhost.example.test/v1"])(
    "requires a key when the endpoint is not explicit loopback: %s",
    async (endpoint) => {
      const { bridge, invoke } = fixture();
      render(
        <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
      );
      await screen.findByText("暂无 Skill 运行记录");
      fillProviderForm();
      fireEvent.change(screen.getByLabelText("后端 Endpoint"), { target: { value: endpoint } });
      fireEvent.click(screen.getByRole("button", { name: "保存 Agent 后端" }));
      expect(
        await screen.findByText("未提供 API Key 时必须显式配置 loopback proxy endpoint"),
      ).toBeTruthy();
      expect(
        invoke.mock.calls.some(([channel]) => channel === "applicationSkill.saveProvider"),
      ).toBe(false);
    },
  );

  it("preserves a failed provider draft as a password field without reading any stored credentials", async () => {
    const { bridge } = fixture([], providerCatalog);
    const original = bridge.invoke;
    bridge.invoke = async (channel, payload) =>
      channel === "applicationSkill.saveProvider"
        ? { ok: false, error: { code: "E_AUTH", message: "Vault locked" } }
        : original(channel, payload);
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    fillProviderForm();
    fireEvent.change(screen.getByLabelText("后端 API Key"), { target: { value: "test-only-key" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 Agent 后端" }));
    await screen.findByText("E_AUTH: Vault locked");
    expect(screen.getByLabelText("后端 ID")).toHaveProperty("value", "gui-codex");
    expect(screen.getByLabelText("后端 API Key")).toHaveProperty("type", "password");
    expect(screen.getByLabelText("后端 API Key")).toHaveProperty("value", "test-only-key");
    expect(document.body.textContent).not.toContain("test-only-key");
    expect(screen.getByLabelText("Agent 后端")).toHaveProperty("value", "");
  });

  it("clears the password once saved even if the subsequent provider refresh fails", async () => {
    const { bridge } = fixture();
    const original = bridge.invoke;
    let saved = false;
    bridge.invoke = async (channel, payload) => {
      if (channel === "applicationSkill.listProviders" && saved)
        return { ok: false, error: { code: "E_INTERNAL", message: "Provider refresh failed" } };
      const response = await original(channel, payload);
      if (channel === "applicationSkill.saveProvider") saved = true;
      return response;
    };
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    fillProviderForm();
    fireEvent.change(screen.getByLabelText("后端 API Key"), { target: { value: "test-only-key" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 Agent 后端" }));
    await screen.findByText("E_INTERNAL: Provider refresh failed");
    expect(screen.getByText("已保存 Agent 后端：GUI Codex")).toBeTruthy();
    expect(screen.getByLabelText("后端 API Key")).toHaveProperty("value", "");
  });

  it("does not let an older provider-list response undo the newly saved selection", async () => {
    const { bridge } = fixture();
    const original = bridge.invoke;
    let resolve!: (value: BridgeInvokeResult) => void;
    let reads = 0;
    bridge.invoke = (channel, payload) =>
      channel === "applicationSkill.listProviders" && ++reads === 1
        ? new Promise((done) => {
            resolve = done;
          })
        : original(channel, payload);
    render(
      <ApplicationSkillExecutionPanel bridge={bridge} entries={[entry]} onImported={vi.fn()} />,
    );
    await screen.findByText("暂无 Skill 运行记录");
    fillProviderForm();
    fireEvent.change(screen.getByLabelText("后端 Endpoint"), {
      target: { value: "http://localhost:12345/v1" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存 Agent 后端" }));
    });
    expect(screen.getByLabelText("Agent 后端")).toHaveProperty("value", "gui-codex");
    await act(async () => {
      resolve({ ok: true, data: { providers: [] } });
    });
    expect(screen.getByLabelText("Agent 后端")).toHaveProperty("value", "gui-codex");
  });
});
