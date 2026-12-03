import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Analyzer, ToolLoopProviderInput } from "@jira/agent-runtime";
import type { LlmClient } from "@jira/llm-client";
import { AgentService } from "../src/agent-service";

const input = { taskId: "p1", ticket: { key: "P-1", title: "opaque" }, evidence: { summary: "observed", refs: ["log:1"] } };
const manifest = (id: string) => ({ agentManifest: 1 as const, id, name: id, version: "1.0.0", category: ["test"], description: id, prompt: `PRIVATE PROMPT ${id}`, handoff: { accepts: [] as string[], emits: [] as string[] } });
const result = (agentId: string) => ({ agentId, confidence: 0.8, evidenceRefs: ["log:1"], hypotheses: [{ id: "H1", statement: "observed", confidence: 0.8, evidenceRefs: ["log:1"], excluded: false }], suspects: [] });
function service(options: ConstructorParameters<typeof AgentService>[2] = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-p1-"));
  return new AgentService(path.join(root, "agents"), path.join(root, "state.json"), options);
}
describe("P1 production Agent orchestration", () => {
  it("no model/executor is a configuration error, never a fabricated analysis", async () => {
    await expect(service().analyze(input, ["general"])).rejects.toThrow(/LLM|配置/);
  });
  it("L2 routing uses configured LLM and declarative prompt reaches the real Analyzer", async () => {
    const chat = vi.fn().mockResolvedValueOnce({ content: JSON.stringify({ primary: ["chosen"], confidence: 0.9, reason: "model route" }) }).mockResolvedValueOnce({ content: JSON.stringify(result("chosen")) });
    const agents = service({ llm: { chat } as unknown as LlmClient }); agents.save(manifest("chosen"));
    const route = await agents.route(input); expect(route).toMatchObject({ source: "l2", primary: ["chosen"] });
    const output = await agents.analyze(input, route.primary); expect(output[0]?.agentId).toBe("chosen");
    expect(chat.mock.calls[1][0][0].content).toContain("PRIVATE PROMPT chosen");
  });
  it("validates identity/evidence across injected Analyzer results", async () => {
    const analyzer: Analyzer = { analyze: async () => ({ ...result("foreign"), evidenceRefs: ["runtime:invented"] }) };
    await expect(service({ analyzer }).analyze(input, ["general"])).rejects.toThrow(/AgentResult|agentId|证据/);
  });
  it("declared handoff executes the target; empty accepts and cycles fail closed", async () => {
    const analyze = vi.fn(async (agent: Parameters<Analyzer["analyze"]>[0]) => agent.descriptor.id === "first"
      ? { ...result("first"), handoffRequest: { toAgentId: "second", reason: "specialist", payload: { ref: "log:1" } } }
      : result(agent.descriptor.id));
    const agents = service({ analyzer: { analyze } });
    agents.save({ ...manifest("first"), handoff: { accepts: [], emits: ["second"] } });
    agents.save({ ...manifest("second"), handoff: { accepts: ["first"], emits: [] } });
    expect((await agents.analyze(input, ["first"])).map(item => item.agentId)).toEqual(["second"]);
    expect(analyze).toHaveBeenCalledTimes(2);
    agents.save(manifest("second"));
    await expect(agents.analyze(input, ["first"])).rejects.toThrow(/accepts|移交/);
  });
  it("reports the exact bounded tool that stopped an analysis without executing the fourth call", async () => {
    const execute = vi.fn(async (call: { callId: string; name: string }) => ({
      kind: "read" as const, callId: call.callId, toolName: call.name,
      ok: true, summary: "truncated", output: { truncated: true },
    }));
    const nextTurn = vi.fn(async (turn: ToolLoopProviderInput) => ({
      assistantText: "", finishReason: "tool_calls", toolCalls: [
        { callId: `search-${turn.turn}-1`, name: "jira.search", input: { jql: "project = MX" } },
        { callId: `search-${turn.turn}-2`, name: "jira.search", input: { jql: "project = MX" } },
      ],
    }));
    const agents = service({ toolLoop: { provider: { nextTurn }, executor: { execute } } });
    await expect(agents.analyze(input, ["business"])).rejects.toThrow(
      "Agent Tool Loop 未完成: tool_call_limit（jira.search，每次运行最多 3 次）",
    );
    expect(execute).toHaveBeenCalledTimes(3);
    expect(nextTurn.mock.calls[0]?.[0].messages[0]?.content).toContain(
      "8 model turns total and 3 requests per tool name",
    );
  });

  it("denied tools never reach the host executor", async () => {
    const execute = vi.fn(); let turn = 0;
    const agents = service({ toolLoop: { provider: { nextTurn: async () => ++turn === 1
      ? { assistantText: "", toolCalls: [{ callId: "bad", name: "jira.transition", input: {} }], finishReason: "tool_calls" }
      : { assistantText: JSON.stringify(result("general")), toolCalls: [], finishReason: "stop" } }, executor: { execute } } });
    await agents.analyze(input, ["general"]); expect(execute).not.toHaveBeenCalled();
  });
});

describe("P1 fail-closed boundaries", () => {
  it("enforces declared allow, deny and approval before host execution", async () => {
    const execute = vi.fn(async (call) => ({ callId: call.callId, toolName: call.name, kind: "read" as const, ok: true, summary: "read" }));
    let turn = 0;
    const agents = service({ toolLoop: { provider: { nextTurn: async () => ++turn === 1 ? {
      assistantText: "", finishReason: "tool_calls", toolCalls: ["source.read", "source.secret", "source.approval", "jira.transition"].map((name, index) => ({ callId: String(index), name, input: {} })),
    } : { assistantText: JSON.stringify(result("limited")), finishReason: "stop", toolCalls: [] } }, executor: { execute } } });
    agents.save({ ...manifest("limited"), tools: { allow: ["source.*"], deny: ["source.secret"], requiresApproval: ["source.approval"] } });
    await agents.analyze(input, ["limited"]);
    expect(execute.mock.calls.map(([call]) => call.name)).toEqual(["source.read"]);
  });

  it("rejects provider mismatch rather than silently using configured transport", async () => {
    const nextTurn = vi.fn();
    const agents = service({ toolLoop: { providerId: "host", provider: { nextTurn }, executor: { execute: vi.fn() } } });
    agents.save({ ...manifest("different"), model: { provider: "other" } });
    await expect(agents.analyze(input, ["different"])).rejects.toThrow(/provider/);
    expect(nextTurn).not.toHaveBeenCalled();
  });

  it("rejects cycles, missing targets, undeclared emits and oversized chains", async () => {
    const edges: Record<string, string> = { a: "b", b: "a" };
    const analyze = vi.fn(async (agent: Parameters<Analyzer["analyze"]>[0]) => ({ ...result(agent.descriptor.id), handoffRequest: { toAgentId: edges[agent.descriptor.id], reason: "next", payload: {} } }));
    const agents = service({ analyzer: { analyze } });
    const save = (id: string, accepts: string[], emits: string[]) => agents.save({ ...manifest(id), handoff: { accepts, emits } });
    save("a", ["b"], ["b"]); save("b", ["a"], ["a"]);
    await expect(agents.analyze(input, ["a"])).rejects.toThrow(/循环/);
    expect(analyze).toHaveBeenCalledTimes(2);
    edges.b = "missing";
    await expect(agents.analyze(input, ["a"])).rejects.toThrow(/不存在/);
    edges.b = "c"; save("c", ["b"], ["d"]);
    await expect(agents.analyze(input, ["a"])).rejects.toThrow(/emits/);
    save("b", ["a"], ["c"]); save("d", ["c"], []); edges.c = "d";
    await expect(agents.analyze(input, ["a"])).rejects.toThrow(/超限/);
  });
});

it("rejects host runtime metadata authored by an Agent", async () => {
  const agents = service({ analyzer: { analyze: async () => ({ ...result("general"), runtime: { providerId: "forged", runId: "forged", status: "completed" } }) } });
  await expect(agents.analyze(input, ["general"])).rejects.toThrow(/runtime/);
});

it.skipIf(process.platform !== "darwin")("explicit sandbox plugins participate in production routing and handoff, never the LLM executor", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-plugin-p1-"));
  const file = path.join(root, "agent.mjs");
  const pluginResult = { ...result("plugin"), handoffRequest: { toAgentId: "target", reason: "needs target", payload: { observed: true } } };
  fs.writeFileSync(file, `export default { descriptor: ${JSON.stringify({ id: "plugin", name: "plugin", version: "1.0.0", description: "plugin", category: ["test"], manifestVersion: 1, parallelizable: false, match: { anyOf: [{ field: "keyword", in: ["plugin-exact"] }] }, tools: { allow: [] }, handoff: { accepts: [], emits: ["target"] } })}, analyze: async () => (${JSON.stringify(pluginResult)}) };`);
  const analyze = vi.fn(async (agent: Parameters<Analyzer["analyze"]>[0]) => result(agent.descriptor.id));
  const agents = service({ analyzer: { analyze } });
  try {
    await agents.registerPlugin(file, { expectedAgentId: "plugin" });
    agents.save({ ...manifest("target"), handoff: { accepts: ["plugin"], emits: [] } });
    const pluginInput = { ...input, evidence: { ...input.evidence, keywords: ["plugin-exact"] } };
    const route = await agents.route(pluginInput);
    expect(route.primary).toEqual(["plugin"]);
    const results = await agents.analyze(pluginInput, route.primary);
    expect(results.map(item => item.agentId)).toEqual(["target"]);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(analyze.mock.calls[0][0].descriptor.id).toBe("target");
    await expect(agents.registerPlugin(file, { expectedAgentId: "plugin" })).rejects.toThrow(/重复/);
    await agents.unregisterPlugin("plugin");
    await expect(agents.analyze(pluginInput, ["plugin"])).rejects.toThrow(/不存在/);
  } finally {
    await agents.unregisterPlugin("plugin");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
