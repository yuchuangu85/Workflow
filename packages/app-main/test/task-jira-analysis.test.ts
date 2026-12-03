import * as fs from "node:fs";
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntimeInput } from "@jira/agent-runtime";
import { LlmClient, type LlmToolTurnClient } from "@jira/llm-client";
import { createDelegatedLogAnalysis, createReadOnlyJiraAnalysis, logAnalysisRuntime, selectLogAnalysisProfile, type ReadOnlyAnalysisInput } from "../src/task-jira-analysis";
import type { ProviderProfile, ProviderProfileSnapshot } from "@jira/core-config";
import { createTaskAnrAnalyzer, verifyAnrReply } from "../src/task-llm-anr";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const crash = "FATAL EXCEPTION: main\njava.lang.IllegalStateException\n    at com.example.Main.run(Main.java:42)\n";
function fixture(text = crash): ReadOnlyAnalysisInput {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "task-jira-evidence-")));
  roots.push(root);
  fs.writeFileSync(path.join(root, "crash.log"), text);
  return { taskId: "task-1", attempt: 0, ticket: { key: "APP-2", title: "Crash", description: "Crash fixture" },
    directory: root, files: ["crash.log"], signal: new AbortController().signal, onProgress: vi.fn() };
}
const profile = { id: "approved-model", revision: 1, configHash: "fixed-test-binding" };

describe("N3 connection selection", () => {
  const codex: ProviderProfile = { id: "codex", name: "Codex", providerName: "codex", source: "native-config",
    runtime: "none", transport: "openai-responses", enabled: true, revision: 1, configHash: "codex-hash" };
  const claude: ProviderProfile = { ...codex, id: "claude", name: "Claude", providerName: "claude",
    runtime: "claude-agent-sdk", transport: "none", configHash: "claude-hash" };

  it.each([codex, claude])("selects exactly $name, with no implicit fallback", selected => {
    expect(selectLogAnalysisProfile([claude, codex], selected.id)).toBe(selected);
    expect(logAnalysisRuntime(selected)).toBe(selected.id === "codex" ? "codex-sdk" : "claude-agent-sdk");
  });

  it("does not choose the remaining Claude connection for a missing or disabled Codex", () => {
    expect(() => selectLogAnalysisProfile([claude], "codex")).toThrow("不可用");
    expect(() => selectLogAnalysisProfile([claude, { ...codex, enabled: false }], "codex")).toThrow("不可用");
    expect(() => selectLogAnalysisProfile([claude], null)).toThrow("请先选择");
  });

  it("honors the frozen task profile and detects changes", () => {
    const snapshot = { profileId: codex.id, profileRevision: codex.revision, configHash: codex.configHash } as ProviderProfileSnapshot;
    expect(selectLogAnalysisProfile([claude, codex], "claude", snapshot)).toBe(codex);
    expect(() => selectLogAnalysisProfile([claude, { ...codex, revision: 2 }], "claude", snapshot)).toThrow("已变化");
  });
});

describe("N3 delegates to the jira-agent analysis stages", () => {
  const logs = "Startup\r\nPRIVATE-LOG-SENTINEL: Permission denied\r\nEnd\n";
  const firstPage = { name: "read_task_log", input: { file: "crash.log", startLine: 1, limit: 3 } };
  const stage = (input: { artifacts: Array<{ path: string; text: string }>; inspection?: unknown; analyses?: unknown }, badRef = false) => {
    const [{ path: id, text }] = input.artifacts;
    expect(text.split("\n")[1]).toBe("PRIVATE-LOG-SENTINEL: Permission denied");
    const quote = badRef ? "model fabricated quote" : text.split("\n")[1];
    if (input.analyses) return { scenario: { timeline: [{ event: "Observed", evidenceRefs: [`${id}:2-2`] }],
      preconditions: [], steps: [], expected: "startup", actual: "permission denied" },
      reproduction: { status: "hypothesis", model: "unverified", steps: [], testPlan: [], limitations: [] } };
    if (input.inspection) return { summary: text, hypotheses: [{ cause: "candidate", confidence: 0.5,
      evidence: [{ path: id, startLine: 2, endLine: 2, quote }] }], videoEvidence: [], limitations: [] };
    return { builds: [{ id: "unresolved", packageName: "", versionName: "", versionCode: "", buildId: "",
      logPaths: [id], mappingRequired: false, decodeRequired: false, evidence: [] }], categories: ["general"], videoPaths: [] };
  };

  const createCodex = (overrides: { badRef?: boolean; calls?: Array<{ name: string; input: unknown }> } = {}) => {
    const nextToolTurn = vi.fn<LlmToolTurnClient["nextToolTurn"]>(async (messages, tools, { turn }) => {
      const calls = overrides.calls ?? [firstPage];
      return { providerId: "codex", model: "test", finishReason: tools.length && turn === 1 ? "tool_calls" : "stop",
        toolCalls: tools.length && turn === 1 ? calls.map((call, i) => ({ callId: `call-${i}`, ...call })) : [],
        assistantText: tools.length ? "read status" : JSON.stringify(stage(JSON.parse(messages[1]!.content!), overrides.badRef)),
        usage: { promptTokens: 0, completionTokens: 0 }, latencyMs: 0, fallbackUsed: [] };
    });
    const createCodexClient = vi.fn(() => ({ nextToolTurn }));
    const analyze = createDelegatedLogAnalysis({ workRoot: path.join(roots.at(-1)!, "private"), target: () => ({ id: "codex", createCodexClient }) });
    return { analyze, nextToolTurn, createCodexClient };
  };

  it("hands only pages read by Codex to the real inspect, general and reconstruct stages", async () => {
    const input = fixture(logs);
    const { analyze, nextToolTurn } = createCodex({ calls: [
      { ...firstPage, input: { ...firstPage.input, file: "../outside.log" } }, { ...firstPage, name: "shell" }, firstPage,
    ] });
    const report = await analyze(input);
    const progress = vi.mocked(input.onProgress).mock.calls.map(([stage]) => stage);
    expect(progress).toEqual(["stage", "readCodex", "stage", "inspect", "general", "reconstruct"]);
    const [initial, tools, { providerId }] = nextToolTurn.mock.calls[0]!;
    expect(providerId).toBe("codex");
    expect(tools.map(tool => tool.name)).toEqual(["read_task_log"]);
    expect(JSON.stringify(initial)).not.toContain("PRIVATE-LOG-SENTINEL");
    const toolResults = nextToolTurn.mock.calls[1]![0].flatMap(m => m.toolResult ? [m.toolResult] : []);
    expect(toolResults.map(r => r.ok)).toEqual([false, false, true]);
    expect(nextToolTurn.mock.calls.slice(2).map(([, tools]) => tools)).toEqual([[], [], []]);
    expect(report.categories).toEqual(["general"]);
    expect(report.report).toContain("crash.log:2-2");
    expect(report.evidence).toEqual([{ id: "log:crash.log:2", fileName: "crash.log", line: 2 }]);
    expect(JSON.stringify(report)).not.toContain("PRIVATE-LOG-SENTINEL");
    expect(JSON.stringify(nextToolTurn.mock.calls)).not.toContain(input.directory);
    expect(fs.readdirSync(path.join(input.directory, "private"))).toEqual([]);
  });

  it("rejects a fabricated quote before reconstruction", async () => {
    const input = fixture(logs);
    await expect(createCodex({ badRef: true }).analyze(input)).rejects.toThrow("jira-agent 未生成可核验");
    expect(vi.mocked(input.onProgress).mock.calls.flat()).not.toContain("reconstruct");
  });

  it("uses Responses for the selected Codex connection without tools in the kernel stages", async () => {
    const requests: Record<string, unknown>[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      const turn = requests.length;
      const output = turn === 1
        ? [{ type: "function_call", call_id: "read-1", name: firstPage.name, status: "completed", arguments: JSON.stringify(firstPage.input) }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: turn === 2 ? "done reading"
          : JSON.stringify(stage(JSON.parse(body.input.find((item: {role?: string}) => item.role === "user").content))) }] }];
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ status: "completed", model: "test-codex", output, usage: { input_tokens: 10, output_tokens: 8 } }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Invalid test endpoint address");
      const client = new LlmClient({ providers: [{ id: "codex", model: "test-codex", protocol: "openai-responses",
        kind: "api", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture-token", timeoutMs: 3_000 }] });
      const input = fixture(logs);
      const analyze = createDelegatedLogAnalysis({ workRoot: path.join(input.directory, "private"),
        target: () => ({ id: "codex", createCodexClient: () => client }) });
      await expect(analyze(input)).resolves.toMatchObject({ evidence: [{ fileName: "crash.log", line: 2 }] });
      expect(requests).toHaveLength(5);
      expect(requests.every(r => r.store === false)).toBe(true);
      expect(requests.slice(2).every(r => r.tools === undefined)).toBe(true);
      expect(JSON.stringify(requests[0])).not.toContain("PRIVATE-LOG-SENTINEL");
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("routes ANR evidence to the pinned adapter instead of inventing a Crash result", async () => {
    const input = fixture("12-03 07:14:39.000 ANR in com.example.app\n");
    const { nextToolTurn } = createCodex();
    const anrAnalyzer = vi.fn(async () => ({ incidents: [{ type: "unknown_anr", events: [
      { kind: "anr_reported", timestamp: "12-03 07:14:39.000", ref: { id: "log-1", line: 1 } },
    ] }] }));
    const analyze = createDelegatedLogAnalysis({ workRoot: path.join(input.directory, "private"),
      target: () => ({ id: "codex", createCodexClient: () => ({ nextToolTurn }) }), anrAnalyzer });
    await expect(analyze(input)).resolves.toMatchObject({ categories: ["anr"], mode: "offline",
      report: expect.stringContaining("crash.log:1") });
    expect(anrAnalyzer).toHaveBeenCalledOnce();
    expect(nextToolTurn).toHaveBeenCalledTimes(2);
  });

  it("does not start the model for a cancelled analysis", async () => {
    const input = fixture(logs);
    const { analyze, createCodexClient } = createCodex();
    await expect(analyze({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(createCodexClient).not.toHaveBeenCalled();
  });

  it("reports TSD protection without forwarding protected bytes to Codex", async () => {
    const input = fixture("%TSD-Header-###%\0PROTECTED-CODEX-SENTINEL");
    const { analyze, nextToolTurn } = createCodex();
    await expect(analyze(input)).rejects.toThrow("Codex 读取到受 TSD 保护的日志密文");
    expect(nextToolTurn.mock.calls[1]![0]).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolResult: expect.objectContaining({ ok: false, errorCode: "E_LOG_READ_TSD" }) }),
    ]));
    expect(JSON.stringify(nextToolTurn.mock.calls)).not.toContain("PROTECTED-CODEX-SENTINEL");
  });

  const createClaude = (input: ReadOnlyAnalysisInput, mutate = false) => {
    const full = path.join(input.directory, "crash.log");
    const execute = vi.fn(async (request: AgentRuntimeInput) => {
      let finalResponse = "read status";
      if (request.approvedLogFiles) request.onLogReadPage?.({ file: full, startLine: 1, lines: logs.trimEnd().split(/\r?\n/) });
      else finalResponse = JSON.stringify(stage(JSON.parse(request.prompt.split("\n").at(-1)!)));
      return { runId: request.runId, status: "completed" as const, finalResponse };
    });
    const analyze = createDelegatedLogAnalysis({ workRoot: path.join(input.directory, "private"),
      target: () => ({ id: "claude", create: async () => {
        if (mutate) fs.writeFileSync(full, "changed during runtime startup");
        return { id: "claude-agent-sdk", execute, cancel: vi.fn(async () => undefined) };
      } }),
    });
    return { analyze, execute, full };
  };

  it("uses Claude native Read for acquisition and fresh tool-free sessions for the jira-agent stages", async () => {
    const input = fixture(logs);
    const { analyze, execute, full } = createClaude(input);
    await expect(analyze(input)).resolves.toMatchObject({ evidence: [{ fileName: "crash.log", line: 2 }] });
    const requests = execute.mock.calls.map(([request]) => request);
    expect(requests[0]!.approvedLogFiles).toEqual([full]);
    expect(requests[0]!.prompt).not.toContain("PRIVATE-LOG-SENTINEL");
    expect(requests.slice(1).map(request => request.agentId)).toEqual([
      "jira-agent-inspect", "jira-agent-general", "jira-agent-reconstruct",
    ]);
    expect(requests.every(request => request.privateSession && !request.threadId)).toBe(true);
    expect(requests.slice(1).every(request => !request.approvedLogFiles && !request.workflowGateway && request.outputSchema)).toBe(true);
  });

  it("rejects a file modified while starting the Claude runtime", async () => {
    const input = fixture(logs);
    const { analyze, execute } = createClaude(input, true);
    await expect(analyze(input)).rejects.toThrow("日志文件已变化");
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("jira task analysis evidence boundary", () => {
  it("does not invoke the configured model without task-bound approval", async () => {
    const input = fixture();
    const invoke = vi.fn();
    const confirm = vi.fn(async () => false);
    const analyze = createReadOnlyJiraAnalysis({ workRoot: input.directory, model: () => ({ profile, invoke }), confirm });
    await expect(analyze(input)).rejects.toThrow("未发送日志");
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ taskId: input.taskId,
      ticketKey: "APP-2", evidenceCount: 1, payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/) }));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects mixed model classification before running a specialist", async () => {
    const input = fixture();
    const invoke = vi.fn(async () => ({ builds: [{ id: "unknown", packageName: "", versionName: "", versionCode: "", buildId: "",
      logPaths: ["log-1"], mappingRequired: false, decodeRequired: false, evidence: [] }], categories: ["crash", "general"], videoPaths: [] }));
    const analyze = createReadOnlyJiraAnalysis({ workRoot: input.directory, model: () => ({ profile, invoke }), confirm: async () => true });
    await expect(analyze(input)).rejects.toThrow("单一 Crash 分类");
    expect(invoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ role: "inspect" }));
  });

  it("does not publish a specialist result citing nonexistent lines", async () => {
    const input = fixture();
    const invoke = vi.fn()
      .mockResolvedValueOnce({ builds: [{ id: "unknown", packageName: "", versionName: "", versionCode: "", buildId: "",
        logPaths: ["log-1"], mappingRequired: false, decodeRequired: false, evidence: [] }], categories: ["crash"], videoPaths: [] })
      .mockResolvedValueOnce({ summary: "invented", hypotheses: [{ cause: "invented", confidence: 0.9,
        evidence: [{ path: "log-1", startLine: 99, endLine: 100, quote: "invented" }] }], videoEvidence: [], limitations: [] });
    const analyze = createReadOnlyJiraAnalysis({ workRoot: input.directory, model: () => ({ profile, invoke }), confirm: async () => true });
    await expect(analyze(input)).rejects.toThrow("未生成可核验的 Crash 报告");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("fails before model approval on oversized evidence or unsafe artifact references", async () => {
    const input = fixture("x".repeat(256 * 1024 + 1));
    const confirm = vi.fn(async () => true);
    const analyze = createReadOnlyJiraAnalysis({ workRoot: input.directory, model: () => ({ profile, invoke: vi.fn() }), confirm });
    await expect(analyze(input)).rejects.toThrow("256 KiB");
    await expect(analyze({ ...input, files: ["../crash.log"] })).rejects.toThrow("只读分析不解析");
    expect(confirm).not.toHaveBeenCalled();
  });
});


describe("llm-anr host JSON boundary", () => {
  const timestamp = "2025-11-02 10:00:00.000";
  const evidence = [{ id: "log-1", sha256: "0".repeat(64), text: `${timestamp} I am_anr: [0,123,com.demo,1,reason]` }];
  const anchor = { kind: "anr_reported", timestamp, ref: { id: "log-1", line: 1 } };
  const reply = (...events: unknown[]) => ({ protocol: "workflow.llm-anr.v1", incidents: [{ type: "unknown", events }] });

  it("accepts only a real dated original anchor and rejects out-of-range, altered-time or duplicate references", () => {
    expect(verifyAnrReply(reply(anchor), evidence).incidents[0]?.events).toEqual([anchor]);
    expect(() => verifyAnrReply(reply({ ...anchor, ref: { id: "log-1", line: 2 } }), evidence)).toThrow();
    expect(() => verifyAnrReply(reply({ ...anchor, timestamp: "2025-11-02 11:00:00.000" }), evidence)).toThrow();
    expect(() => verifyAnrReply(reply(anchor, anchor), evidence)).toThrow();
    expect(() => verifyAnrReply(reply({ ...anchor, kind: "focus_change" }), evidence)).toThrow();
  });

  it("blocks a mixed task without packaged llm-anr before invoking the Crash model", async () => {
    const input = fixture(crash + evidence[0]!.text);
    const model = vi.fn(() => ({ profile, invoke: vi.fn() }));
    const analyze = createReadOnlyJiraAnalysis({ workRoot: input.directory, model,
      anrAnalyzer: createTaskAnrAnalyzer({ directory: path.join(input.directory, "missing-package") }) });
    await expect(analyze(input)).rejects.toThrow("固定版本 llm-anr 缺失");
    expect(model).not.toHaveBeenCalled();
  });
});
