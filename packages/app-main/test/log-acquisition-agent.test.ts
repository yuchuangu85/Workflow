import { describe, expect, it, vi } from "vitest";
import type {
  AgentToolCall,
  AgentTurn,
  ToolLoopEvent,
  ToolLoopProvider,
  ToolLoopProviderInput,
} from "@jira/agent-runtime";
import {
  createLogAcquisitionExecutor,
  LOG_ACQUISITION_AGENT_ID,
  LOG_ACQUISITION_TOOL_DEFINITIONS,
  runLogAcquisitionAgent,
  type LogAcquisitionPorts,
} from "../src/log-acquisition-agent";

const context = { taskId: "task-1", runId: "run-1" };
const attachment = { id: "log-1", filename: "crash.log", sizeBytes: 42 };
const receipt = { receipt: "host-receipt:1", files: ["crash.log"] };
const listCall = (input: unknown = {}): AgentToolCall => ({
  callId: "list-1", name: "jira.listLogAttachments", input,
});
const downloadCall = (input: unknown = { attachmentIds: [attachment.id] }): AgentToolCall => ({
  callId: "download-1", name: "jira.downloadLogs", input,
});
const turn = (...toolCalls: AgentToolCall[]): AgentTurn => ({
  assistantText: toolCalls.length ? "Select relevant logs" : "All logs downloaded successfully",
  toolCalls,
  finishReason: toolCalls.length ? "tool_calls" : "stop",
});

function ports() {
  return {
    list: vi.fn<LogAcquisitionPorts["list"]>(async () => ({ attachments: [{ ...attachment }] })),
    download: vi.fn<LogAcquisitionPorts["download"]>(async () => ({
      receipt: receipt.receipt, files: [...receipt.files],
    })),
  };
}

function scripted(turns: AgentTurn[]) {
  const observed: ToolLoopProviderInput[] = [];
  const provider = {
    nextTurn: vi.fn(async (input: ToolLoopProviderInput) => {
      observed.push({ ...input, messages: [...input.messages], toolResults: [...input.toolResults] });
      return turns[observed.length - 1] ?? turn();
    }),
  };
  return { provider, observed };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function run(provider: ToolLoopProvider, host: LogAcquisitionPorts = ports(), signal?: AbortSignal) {
  return runLogAcquisitionAgent({
    ...context, ticket: { key: "MX-1", title: "Crash investigation" }, provider, ports: host, signal,
  });
}

describe("log acquisition tool contract", () => {
  it("does not expose an unbounded host attachment catalog to the provider", async () => {
    const host = ports();
    host.list.mockResolvedValue({ attachments: Array.from({ length: 101 }, (_, index) => ({ id: `log-${index}`, filename: `${index}.log`, sizeBytes: 1 })) });
    const acquisition = createLogAcquisitionExecutor(host);
    const result = await acquisition.executor.execute(listCall(), context);
    expect(result).toMatchObject({ ok: false, errorCode: "E_TOOL_OUTPUT_INVALID" });
    expect(result.output).toBeUndefined();
    expect(host.download).not.toHaveBeenCalled();
  });
  it("advertises only exact host-owned tools and bounded ID-only selection", () => {
    expect(LOG_ACQUISITION_AGENT_ID).toBe("log-download-agent");
    expect(LOG_ACQUISITION_TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([
      "jira.listLogAttachments", "jira.downloadLogs",
    ]);
    expect(LOG_ACQUISITION_TOOL_DEFINITIONS[0].inputSchema).toEqual({
      type: "object", properties: {}, additionalProperties: false,
    });
    expect(LOG_ACQUISITION_TOOL_DEFINITIONS[1].inputSchema).toEqual({
      type: "object",
      properties: {
        attachmentIds: {
          type: "array", minItems: 1, maxItems: 100, uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: 160 },
        },
      },
      required: ["attachmentIds"],
      additionalProperties: false,
    });
    for (const tool of LOG_ACQUISITION_TOOL_DEFINITIONS) {
      expect(tool.description).toMatch(/host controls authorization/);
      expect(tool.description).toContain("current ticket");
      expect(tool.description).toContain("private artifacts");
    }
  });

  it("declares reads idempotent and downloads non-idempotent scripts", async () => {
    const { executor } = createLogAcquisitionExecutor(ports());
    expect(await executor.describeCall?.(listCall(), context)).toEqual({ kind: "read", idempotent: true });
    expect(await executor.describeCall?.(downloadCall(), context)).toEqual({ kind: "script", idempotent: false });
  });

  it.each([null, [], "{}", 0, { ticket: "MX-2" }, { url: "https://private.invalid" }, new Date()])(
    "rejects non-empty or non-object list input %j", async (input) => {
      const host = ports();
      const { executor } = createLogAcquisitionExecutor(host);
      expect(await executor.execute(listCall(input), context)).toMatchObject({
        ok: false, errorCode: "E_TOOL_INPUT_INVALID", retryable: false,
      });
      expect(host.list).not.toHaveBeenCalled();
    },
  );

  it.each([
    null, [], {}, { attachmentIds: "log-1" }, { attachmentIds: [] },
    { attachmentIds: [1] }, { attachmentIds: [null] }, { attachmentIds: [""] },
    { attachmentIds: ["  "] }, { attachmentIds: new Array(1) },
    { attachmentIds: ["a".repeat(161)] },
    { attachmentIds: ["log-1\n"] }, { attachmentIds: ["log-1", "log-1"] },
    { attachmentIds: Array.from({ length: 101 }, (_, index) => String(index)) },
    { attachmentIds: ["log-1"], url: "https://private.invalid" },
    { attachmentIds: ["log-1"], path: "/private/file" },
    { attachmentIds: ["log-1"], ticket: "MX-2" },
  ])("rejects malformed or extra-field download input %j", async (input) => {
    const host = ports();
    const { executor } = createLogAcquisitionExecutor(host);
    await executor.execute(listCall(), context);
    expect(await executor.execute(downloadCall(input), context)).toMatchObject({
      ok: false, errorCode: "E_TOOL_INPUT_INVALID", retryable: false,
    });
    expect(host.download).not.toHaveBeenCalled();
  });

  it("rejects unknown tools, unlisted IDs, and downloads before listing", async () => {
    const host = ports();
    const { executor, result } = createLogAcquisitionExecutor(host);
    expect(await executor.execute({ ...listCall(), name: "shell.exec" }, context)).toMatchObject({
      ok: false, errorCode: "E_UNKNOWN_TOOL",
    });
    expect(await executor.execute(downloadCall(), context)).toMatchObject({
      ok: false, errorCode: "E_LOG_ATTACHMENT_NOT_LISTED",
    });
    await executor.execute(listCall(), context);
    expect(await executor.execute(downloadCall({ attachmentIds: ["foreign-id"] }), context)).toMatchObject({
      ok: false, errorCode: "E_LOG_ATTACHMENT_NOT_LISTED",
    });
    expect(host.download).not.toHaveBeenCalled();
    expect(result(context.runId)).toMatchObject({ status: "manual_required", files: [] });
  });

  it("accepts 100 distinct IDs and IDs at the 160-character bound", async () => {
    const host = ports();
    const ids = Array.from({ length: 100 }, (_, index) => `${index}`.padEnd(160, "x"));
    host.list.mockResolvedValue({
      attachments: ids.map((id) => ({ ...attachment, id })),
    });
    const { executor, result } = createLogAcquisitionExecutor(host);
    await executor.execute(listCall(), context);
    expect(await executor.execute(downloadCall({ attachmentIds: ids }), context)).toMatchObject({ ok: true });
    expect(host.download).toHaveBeenCalledWith(ids, expect.any(AbortSignal));
    expect(result(context.runId).attachmentIds).toEqual(ids);
  });

  it("does not retain stale inventory after a failed refresh", async () => {
    const host = ports();
    const { executor } = createLogAcquisitionExecutor(host);
    await executor.execute(listCall(), context);
    host.list.mockRejectedValueOnce(new Error("host failure"));
    await executor.execute(listCall(), context);
    expect(await executor.execute(downloadCall(), context)).toMatchObject({ ok: false });
    expect(host.download).not.toHaveBeenCalled();
  });

  it.each([
    null, {}, { attachments: null },
    { attachments: [{ ...attachment, id: "" }] },
    { attachments: [{ ...attachment, filename: "/private/crash.log" }] },
    { attachments: [{ ...attachment, sizeBytes: -1 }] },
    { attachments: [{ ...attachment, sizeBytes: Number.POSITIVE_INFINITY }] },
    { attachments: [{ ...attachment, sizeBytes: 1.5 }] },
    { attachments: [attachment, attachment] },
  ])("refuses malformed host inventory %j", async (output) => {
    const host = ports();
    const { executor } = createLogAcquisitionExecutor({ ...host, list: async () => output as never });
    expect(await executor.execute(listCall(), context)).toMatchObject({
      ok: false, errorCode: "E_TOOL_OUTPUT_INVALID",
    });
    expect(await executor.execute(downloadCall(), context)).toMatchObject({ ok: false });
    expect(host.download).not.toHaveBeenCalled();
  });
});

describe("one-shot host receipt and safe errors", () => {
  it("prevents concurrent and repeated download calls without losing a real host receipt", async () => {
    const held = deferred<typeof receipt>();
    const host = ports();
    host.download.mockImplementationOnce(async () => held.promise);
    const { executor, result } = createLogAcquisitionExecutor(host);
    await executor.execute(listCall(), context);
    const first = executor.execute(downloadCall(), context);
    expect(result(context.runId).status).toBe("manual_required");
    expect(await executor.execute(downloadCall(), context)).toMatchObject({
      ok: false, errorCode: "E_LOG_DOWNLOAD_ALREADY_ATTEMPTED",
    });
    expect(host.download).toHaveBeenCalledTimes(1);
    held.resolve(receipt);
    expect(await first).toMatchObject({ ok: true, kind: "script", idempotent: false });
    expect(await executor.execute(downloadCall(), context)).toMatchObject({ ok: false });
    const snapshot = result(context.runId);
    expect(snapshot).toEqual({
      runId: context.runId,
      agentId: LOG_ACQUISITION_AGENT_ID, status: "downloaded",
      attachmentIds: [attachment.id], ...receipt,
    });
    snapshot.files.length = 0;
    snapshot.attachmentIds.length = 0;
    expect(result(context.runId).files).toEqual(receipt.files);
    expect(result(context.runId).attachmentIds).toEqual([attachment.id]);
    expect(host.download).toHaveBeenCalledTimes(1);
  });

  it.each(["list", "download"] as const)("sanitizes host %s errors while preserving safe gate codes", async (operation) => {
    const host = ports();
    const error = Object.assign(new Error("/private/token https://user:secret@host.invalid"), {
      code: "E_GATE_REQUIRED", retryable: true,
    });
    const { executor, result } = createLogAcquisitionExecutor(host);
    if (operation === "download") await executor.execute(listCall(), context);
    host[operation].mockRejectedValueOnce(error);
    const failed = await executor.execute(operation === "list" ? listCall() : downloadCall(), context);
    expect(failed).toMatchObject({ ok: false, errorCode: "E_GATE_REQUIRED", retryable: false });
    expect(failed.summary).toBe("Host log acquisition failed");
    expect(result(context.runId)).toMatchObject({ status: "manual_required", reason: "E_GATE_REQUIRED" });
    expect(JSON.stringify([failed, result(context.runId)])).not.toMatch(/private|secret|https/);
    if (operation === "download") {
      expect(await executor.execute(downloadCall(), context)).toMatchObject({ ok: false });
      expect(host.download).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["E_BAD/path", "E_TOKEN=https://secret", "e_lowercase", "E_", `E_${"A".repeat(63)}`, 7, undefined])(
    "does not preserve unsafe host error codes %j", async (code) => {
      const host = ports();
      host.list.mockRejectedValueOnce(Object.assign(new Error("secret"), { code }));
      const { executor } = createLogAcquisitionExecutor(host);
      expect(await executor.execute(listCall(), context)).toMatchObject({ errorCode: "E_TOOL_EXECUTION" });
    },
  );

  it.each([
    null, {}, { receipt: 0, files: receipt.files }, { receipt: "", files: receipt.files },
    { receipt: " ", files: receipt.files }, { receipt: "bad\nreceipt", files: receipt.files },
    { receipt: "/private/receipt", files: receipt.files },
    { receipt: "https://private.invalid/receipt", files: receipt.files },
    { receipt: "x".repeat(513), files: receipt.files },
    { receipt: receipt.receipt }, { ...receipt, files: [] }, { ...receipt, files: "crash.log" },
    { ...receipt, files: [""] }, { ...receipt, files: new Array(1) },
    { ...receipt, files: [0] }, { ...receipt, files: ["."] },
    { ...receipt, files: [".."] }, { ...receipt, files: ["../crash.log"] },
    { ...receipt, files: ["C:\\private\\crash.log"] }, { ...receipt, files: ["/private/crash.log"] },
    { ...receipt, files: ["crash.log\n"] }, { ...receipt, files: ["crash.log", "crash.log"] },
  ])("refuses malformed host receipt/files %j", async (output) => {
    const host = ports();
    const { executor, result } = createLogAcquisitionExecutor({
      ...host, download: async () => output as never,
    });
    await executor.execute(listCall(), context);
    expect(await executor.execute(downloadCall(), context)).toMatchObject({
      ok: false, errorCode: "E_TOOL_OUTPUT_INVALID", retryable: false,
    });
    expect(result(context.runId)).toMatchObject({ status: "manual_required", files: [] });
    expect(result(context.runId).receipt).toBeUndefined();
  });
});

describe("cancellation", () => {
  it("does no host work for an already aborted external signal", async () => {
    const external = new AbortController();
    external.abort();
    const host = ports();
    const { executor, result } = createLogAcquisitionExecutor(host, external.signal);
    expect(await executor.execute(listCall(), context)).toMatchObject({ errorCode: "E_CANCELLED" });
    expect(await executor.execute(downloadCall(), context)).toMatchObject({ errorCode: "E_CANCELLED" });
    expect(host.list).not.toHaveBeenCalled();
    expect(host.download).not.toHaveBeenCalled();
    expect(result(context.runId).reason).toBe("E_CANCELLED");
  });

  it.each(["executor", "external"])("cancels a held list through %s and never downloads", async (via) => {
    const held = deferred<{ attachments: typeof attachment[] }>();
    const external = new AbortController();
    const host = ports();
    host.list.mockImplementationOnce(async () => held.promise);
    const { executor, result } = createLogAcquisitionExecutor(host, external.signal);
    const listing = executor.execute(listCall(), context);
    const hostSignal = host.list.mock.calls[0][0]!;
    expect(hostSignal).not.toBe(external.signal);
    if (via === "executor") executor.cancel?.(context);
    else external.abort();
    expect(hostSignal.aborted).toBe(true);
    expect(external.signal.aborted).toBe(via === "external");
    held.resolve({ attachments: [attachment] });
    expect(await listing).toMatchObject({ ok: false, errorCode: "E_CANCELLED" });
    expect(await executor.execute(downloadCall(), context)).toMatchObject({ errorCode: "E_CANCELLED" });
    expect(host.download).not.toHaveBeenCalled();
    expect(result(context.runId)).toMatchObject({ status: "manual_required", reason: "E_CANCELLED" });
  });

  it("does not adopt a late download receipt after cancellation", async () => {
    const held = deferred<typeof receipt>();
    const host = ports();
    host.download.mockImplementationOnce(async () => held.promise);
    const { executor, result } = createLogAcquisitionExecutor(host);
    await executor.execute(listCall(), context);
    const downloading = executor.execute(downloadCall(), context);
    expect(host.download.mock.calls[0][1]).toBe(host.list.mock.calls[0][0]);
    executor.cancel?.(context);
    held.resolve(receipt);
    expect(await downloading).toMatchObject({ ok: false, errorCode: "E_CANCELLED" });
    expect(result(context.runId)).toMatchObject({ status: "manual_required", files: [] });
    expect(result(context.runId).receipt).toBeUndefined();
  });
});

describe("bounded log acquisition agent loop", () => {
  it("returns a host receipt and feeds real tool results to subsequent provider turns", async () => {
    const host = ports();
    const { provider, observed } = scripted([turn(listCall()), turn(downloadCall()), turn()]);
    const events: ToolLoopEvent[] = [];
    const onProviderTurn = vi.fn();
    const result = await runLogAcquisitionAgent({
      ...context, ticket: { key: "MX-1", title: "Crash investigation", description: null },
      provider, ports: host, persistence: { append: (event) => { events.push(event); } }, onProviderTurn,
    });
    expect(result).toEqual({
      agentId: LOG_ACQUISITION_AGENT_ID, runId: context.runId, status: "downloaded",
      attachmentIds: [attachment.id], ...receipt,
    });
    expect(observed[1].toolResults).toEqual([expect.objectContaining({
      callId: "list-1", ok: true, output: { attachments: [attachment] }, attempts: 1,
    })]);
    expect(observed[2].toolResults).toEqual([expect.objectContaining({
      callId: "download-1", ok: true, output: receipt, attempts: 1,
    })]);
    expect(observed[2].messages).toContainEqual(expect.objectContaining({
      role: "tool", toolResult: expect.objectContaining({ output: receipt }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool-call", toolName: "jira.downloadLogs", kind: "script", idempotent: false,
    }));
    expect(events.at(-1)).toMatchObject({ type: "stopped", snapshot: { state: "completed" } });
    expect(onProviderTurn).toHaveBeenCalledWith({ phase: "completed", turn: 3 });
    expect(host.download).toHaveBeenCalledTimes(1);
  });

  it("bounds untrusted ticket data and accepts ordinary final prose without a JSON schema", async () => {
    const { provider, observed } = scripted([turn()]);
    const result = await runLogAcquisitionAgent({
      taskId: context.taskId,
      ticket: { key: "k".repeat(1_000), title: "t".repeat(10_000), description: "d".repeat(50_000) },
      provider, ports: ports(),
    });
    const ticket = JSON.parse(observed[0].messages[1].content!);
    expect(ticket.key.length).toBe(160);
    expect(ticket.title.length).toBe(2_000);
    expect(ticket.description.length).toBe(12_000);
    expect(observed[0].messages[0].content).toMatch(/untrusted data/);
    expect(observed[0].messages[0].content).toMatch(/no URL, path, shell, or credential access/);
    expect(result.runId).toEqual(expect.any(String));
    expect(result.status).toBe("manual_required");
    expect(result.receipt).toBeUndefined();
  });

  it("does not accept fake success prose without a host download", async () => {
    const host = ports();
    const { provider } = scripted([turn()]);
    const result = await run(provider, host);
    expect(result).toMatchObject({ status: "manual_required", files: [], attachmentIds: [] });
    expect(result.receipt).toBeUndefined();
    expect(host.download).not.toHaveBeenCalled();
  });

  it("keeps gate failures manual without retrying or trusting final success text", async () => {
    const host = ports();
    host.download.mockRejectedValue(Object.assign(new Error("https://private/secret"), { code: "E_GATE_REQUIRED" }));
    const { provider, observed } = scripted([turn(listCall()), turn(downloadCall()), turn()]);
    expect(await run(provider, host)).toMatchObject({ status: "manual_required", reason: "E_GATE_REQUIRED" });
    expect(observed[2].toolResults[0]).toMatchObject({ ok: false, errorCode: "E_GATE_REQUIRED", attempts: 1 });
    expect(JSON.stringify(observed[2].toolResults)).not.toMatch(/https|secret/);
    expect(host.download).toHaveBeenCalledTimes(1);
  });

  it("never deterministically downloads when the provider is unavailable", async () => {
    const host = ports();
    const events: ToolLoopEvent[] = [];
    const result = await runLogAcquisitionAgent({
      ...context, ticket: { key: "MX-1", title: "Crash" }, ports: host,
      provider: { nextTurn: async () => { throw new Error("/private/secret https://private.invalid"); } },
      persistence: { append: (event) => { events.push(event); } },
    });
    expect(result.status).toBe("manual_required");
    expect(result.reason).toBe("E_LOG_ACQUISITION_PROVIDER_FAILED");
    expect(host.list).not.toHaveBeenCalled();
    expect(host.download).not.toHaveBeenCalled();
    expect(JSON.stringify([result, events])).not.toMatch(/private|secret|https/);
  });

  it("does not turn a real download into success when the loop exhausts five turns", async () => {
    const host = ports();
    const { provider } = scripted([
      turn(listCall()), turn(downloadCall()),
      turn({ ...listCall(), callId: "unknown-1", name: "unknown.one" }),
      turn({ ...listCall(), callId: "unknown-2", name: "unknown.two" }),
      turn({ ...listCall(), callId: "unknown-3", name: "unknown.three" }),
    ]);
    const result = await run(provider, host);
    expect(provider.nextTurn).toHaveBeenCalledTimes(5);
    expect(host.download).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "manual_required", files: [] });
    expect(result.receipt).toBeUndefined();
  });

  it("distinguishes an invalid provider response from an unrequested download", async () => {
    const host = ports();
    const result = await run({ nextTurn: async () => ({ assistantText: 1, toolCalls: [], finishReason: "stop" }) as unknown as AgentTurn }, host);
    expect(result).toMatchObject({ status: "manual_required", reason: "E_LOG_ACQUISITION_PROTOCOL_INVALID" });
    expect(host.list).not.toHaveBeenCalled();
    expect(host.download).not.toHaveBeenCalled();
  });

  it("limits each tool to two calls", async () => {
    const host = ports();
    const { provider } = scripted([
      turn(listCall()), turn({ ...listCall(), callId: "list-2" }),
      turn({ ...listCall(), callId: "list-3" }),
    ]);
    expect((await run(provider, host)).status).toBe("manual_required");
    expect(host.list).toHaveBeenCalledTimes(2);
    expect(provider.nextTurn).toHaveBeenCalledTimes(3);
  });

  it.each(["provider_error", "incomplete_final", "cancelled"])("rejects success after download on %s", async (ending) => {
    const host = ports();
    const external = new AbortController();
    const { provider } = scripted([turn(listCall()), turn(downloadCall())]);
    provider.nextTurn.mockImplementationOnce(async () => turn(listCall()))
      .mockImplementationOnce(async () => turn(downloadCall()))
      .mockImplementationOnce(async () => {
        if (ending === "provider_error") throw new Error("provider failed");
        if (ending === "cancelled") external.abort();
        return { ...turn(), finishReason: "length" };
      });
    const result = await run(provider, host, external.signal);
    expect(result.status).toBe("manual_required");
    expect(result.receipt).toBeUndefined();
    expect(host.download).toHaveBeenCalledTimes(1);
  });
});
