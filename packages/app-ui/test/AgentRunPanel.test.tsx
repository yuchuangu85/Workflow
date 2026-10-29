import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AgentInteraction, AgentRun } from "@jira/shared-ipc";
import type { IpcBridge } from "../src/bridge";
import { AgentRunPanel } from "../src/components/AgentRunPanel";
import { agentRunApi, agentRunDisplay } from "../src/agent-run-api";

function fixture() {
  const run: AgentRun = { schemaVersion: 1, agentRunId: "run-1", commandId: "command-1",
    definition: { id: "anr", version: "1" }, profile: { id: "profile", revision: 1, configHash: "config" },
    status: "running", revision: 2, createdAt: "2026-10-29T00:00:00Z", updatedAt: "2026-10-29T00:00:01Z",
    capabilities: ["read"], budget: { maxCalls: 8, maxDepth: 3, maxParallel: 1, timeoutMs: 1000 },
    artifacts: [{ id: "artifact-1", schemaVersion: 1, type: "analysis", digest: "hash", size: 1,
      producerRunId: "run-1", classification: "internal", expiresAt: "2027-01-01T00:00:00Z" }],
    limitations: ["resume unsupported"], result: { conclusion: "ANR", path: "/Users/private/log.txt", apiKey: "secret", reasoning: "internal reasoning" },
    receipts: [{ schemaVersion: 1, id: "receipt-1", status: "outcome_unknown", revision: 1,
      createdAt: "2026-10-29T00:00:00Z", updatedAt: "2026-10-29T00:00:00Z",
      intent: { schemaVersion: 1, agentRunId: "run-1", commandId: "tool-command", toolInvocationId: "tool-1",
        capability: "source.read", effect: "read", requestHash: "exact-intent", scopeHash: "scope", scope: {} },
      result: { path: "/tmp/private-file" } }] };
  const interactions: AgentInteraction[] = [
    { id: "input-1", agentRunId: "run-1", revision: 3, kind: "input", prompt: "选择证据",
      schema: { type: "object", required: ["evidence"] }, intentHash: "input-hash", humanOnly: false,
      expiresAt: "2027-01-01T00:00:00Z", state: "pending" },
    { id: "permission-1", agentRunId: "run-1", revision: 4, kind: "permission", prompt: "允许精确工具调用",
      schema: { type: "boolean" }, intentHash: "permission-hash", humanOnly: true,
      expiresAt: "2027-01-01T00:00:00Z", state: "pending" },
  ];
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const invoke = vi.fn(async (channel: string, payload: unknown) => {
    calls.push({ channel, payload });
    if (channel === "agentRun.list") return { ok: true, data: [run] };
    if (channel === "agentRun.get") return { ok: true, data: run };
    if (channel === "agentRun.interactions") return { ok: true, data: interactions };
    if (channel === "agentRun.catalog") return { ok: true, data: [{ id: "anr", version: "1", inputSchema: { type: "object" } }] };
    if (channel === "agentRun.events") return { ok: true, data: { events: [{ type: "running", sequence: 2 }], nextCursor: 2 } };
    if (channel === "agentRun.readArtifact") return { ok: true, data: { content: { summary: "artifact evidence", path: "/tmp/private.log" } } };
    if (channel === "agentRun.cancel") { run.status = "cancelled"; return { ok: true, data: run }; }
    if (channel === "agentRun.provideInput" || channel === "agentRun.respondPermission") return { ok: true, data: interactions[0] };
    if (channel === "agentRun.start") return { ok: true, data: run };
    return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
  });
  const bridge: IpcBridge = { invoke, on: () => () => {} };
  return { bridge, calls, run, invoke };
}

describe("Agent Run GUI", () => {
  it("queries the shared run protocol, shows results/events/artifacts, and redacts paths and private reasoning", async () => {
    const f = fixture(); render(<AgentRunPanel bridge={f.bridge} />);
    expect(await screen.findByText("运行中")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看运行" }));
    const detail = await screen.findByRole("region", { name: "Agent 运行详情" });
    expect(within(detail).getByText(/ANR/)).toBeTruthy();
    expect(detail.textContent).not.toContain("/Users/private");
    expect(detail.textContent).not.toContain("internal reasoning");
    expect(detail.textContent).not.toContain("secret");
    expect(within(detail).getByRole("heading", { name: "能力执行回执" })).toBeTruthy();
    expect(within(detail).getByText(/receipt-1/).textContent).toContain('"outcome_unknown"');
    expect(detail.textContent).not.toContain("/tmp/private-file");
    expect(f.calls).toContainEqual({ channel: "agentRun.events", payload: { agentRunId: "run-1", cursor: 0 } });
    fireEvent.click(screen.getByRole("button", { name: "读取产物 analysis" }));
    expect(await screen.findByText(/artifact evidence/)).toBeTruthy();
    expect(detail.textContent).not.toContain("/tmp/private.log");
  });

  it("keeps JSON input and explicit permission decisions on different operations without human/capability claims", async () => {
    const f = fixture(); render(<AgentRunPanel bridge={f.bridge} />);
    const entry = await screen.findByRole("textbox", { name: "输入 JSON input-1" });
    fireEvent.change(entry, { target: { value: '{"evidence":"log:1"}' } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "提交输入" })); });
    await vi.waitFor(() => expect(f.calls).toContainEqual({ channel: "agentRun.provideInput", payload: {
      commandId: expect.any(String), agentRunId: "run-1", requestId: "input-1", revision: 3, value: { evidence: "log:1" },
    } }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "批准此权限" })); });
    await vi.waitFor(() => expect(f.calls).toContainEqual({ channel: "agentRun.respondPermission", payload: {
      commandId: expect.any(String), agentRunId: "run-1", requestId: "permission-1", revision: 4, value: true,
    } }));
    await screen.findByRole("button", { name: "拒绝此权限" });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "拒绝此权限" })); });
    expect(f.calls).toContainEqual({ channel: "agentRun.respondPermission", payload: {
      commandId: expect.any(String), agentRunId: "run-1", requestId: "permission-1", revision: 4, value: false,
    } });
    expect(f.calls.filter(call => call.channel === "agentRun.respondPermission").every(call =>
      !JSON.stringify(call.payload).includes("human") && !JSON.stringify(call.payload).includes("capabilities"))).toBe(true);
  });

  it("preserves pending work and renders server authority/schema errors rather than faking acceptance", async () => {
    const f = fixture();
    const original = f.bridge.invoke;
    const permissionCommands: unknown[] = [];
    f.bridge.invoke = async (channel, payload) => {
      if (channel === "agentRun.respondPermission") {
        permissionCommands.push(payload);
        return { ok: false, error: { code: "E_PERMISSION", message: "Human authority required /Users/private/host.log" } };
      }
      return original(channel, payload);
    };
    render(<AgentRunPanel bridge={f.bridge} />);
    fireEvent.click(await screen.findByRole("button", { name: "批准此权限" }));
    const error = await screen.findByRole("alert");
    expect(error.textContent).toContain("Human authority required");
    expect(error.textContent).not.toContain("/Users/private");
    expect(screen.getByRole("region", { name: "权限待办 permission-1" })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "批准此权限" })); });
    expect(permissionCommands).toHaveLength(2);
    expect(permissionCommands[0]).toEqual(permissionCommands[1]);
  });

  it("rejects malformed JSON without sending input and cancels through the owner protocol", async () => {
    const f = fixture(); render(<AgentRunPanel bridge={f.bridge} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "输入 JSON input-1" }), { target: { value: "{bad" } });
    fireEvent.click(screen.getByRole("button", { name: "提交输入" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(f.calls.some(call => call.channel === "agentRun.provideInput")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "取消运行" }));
    expect(await screen.findByText("已取消")).toBeTruthy();
    expect(f.calls).toContainEqual({ channel: "agentRun.cancel", payload: { agentRunId: "run-1" } });
  });

  it("starts versioned generic JSON only with an explicit complete Profile binding", async () => {
    const f = fixture(); render(<AgentRunPanel bridge={f.bridge} />);
    const start = await screen.findByRole("button", { name: "发起 Agent 运行" });
    await vi.waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "提交 Agent 请求" })); });
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "请填写目标及完整的已授权 Profile 绑定");
    const text = screen.getByRole("textbox", { name: "Agent 请求 JSON" });
    const request = JSON.parse((text as HTMLTextAreaElement).value);
    request.goal = "Analyze ANR"; request.profile = { id: "profile", revision: 1, configHash: "config" };
    fireEvent.change(text, { target: { value: JSON.stringify(request) } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "提交 Agent 请求" })); });
    await vi.waitFor(() => expect(f.calls).toContainEqual({ channel: "agentRun.start", payload: request }));
  });

  it("keeps legacy IPC/mock unavailability explicit and does not crash Agent management", async () => {
    const bridge: IpcBridge = { invoke: async () => ({ ok: true, data: {} }), on: () => () => {} };
    render(<AgentRunPanel bridge={bridge} />);
    expect((await screen.findByRole("alert")).textContent).toContain("服务不可用或版本不兼容");
    expect(screen.getByText("暂无 Agent 运行")).toBeTruthy();
  });
});

it("passes only protocol fields and defaults the event cursor", async () => {
  const f = fixture();
  const api = agentRunApi(f.bridge);
  await api.events("run-1");
  expect(f.calls[0]).toEqual({ channel: "agentRun.events", payload: { agentRunId: "run-1", cursor: 0 } });
  expect(agentRunDisplay({ path: "C:\\private\\file.txt", credential: "hidden" })).not.toContain("private");
  expect(agentRunDisplay({ skillId: "root/anr-parser", path: "/private/var/log.txt" }))
    .toContain("root/anr-parser");
  expect(agentRunDisplay({ skillId: "root/anr-parser", path: "/private/var/log.txt" }))
    .not.toContain("/private/var");
  expect(agentRunDisplay({ fileUrl: "file:///private/secret.txt", unc: "\\\\server\\private\\file.txt" }))
    .not.toMatch(/private|server|secret\.txt/);
});

it("wraps long permission bindings instead of widening the desktop viewport", async () => {
  const f = fixture();
  render(<AgentRunPanel bridge={f.bridge} />);
  const pending = await screen.findByRole("region", { name: "权限待办 permission-1" });
  expect(pending.style.overflowWrap).toBe("anywhere");
  expect(pending.style.minWidth).toBe("0");
});
