import { describe, expect, it, vi } from "vitest";
import {
  TOOLBOX_DEFINITIONS,
  TOOLBOX_TOOL_NAMES,
  ToolboxRegistry,
  type ToolboxPorts,
} from "../src";

function ports(): { ports: ToolboxPorts; calls: string[] } {
  const calls: string[] = [];
  const port = (name: string) => async () => {
    calls.push(name);
    return { data: { name } };
  };
  return {
    ports: {
      jira: {
        getIssue: port("jira.getIssue"),
        search: port("jira.search"),
        listComments: port("jira.listComments"),
        listAttachments: port("jira.listAttachments"),
        getTransitions: port("jira.getTransitions"),
      },
      source: {
        locate: port("source.locate"),
        readFile: port("source.readFile"),
        symbols: port("source.symbols"),
      },
      logs: { query: port("logs.query"), raw: port("logs.raw"), timeline: port("logs.timeline") },
      git: {
        blame: port("git.blame"),
        log: port("git.log"),
        show: port("git.show"),
        diff: port("git.diff"),
      },
      memory: { caseSearch: port("memory.caseSearch") },
    },
    calls,
  };
}

function call(name: string, input: unknown) {
  return { callId: `call-${name}`, name, input };
}

describe("ToolboxRegistry", () => {
  it("registers exactly the documented sixteen read-only tools with strict input schemas", async () => {
    const fixture = ports();
    const registry = new ToolboxRegistry(fixture.ports, { agentCategories: ["general"] });
    expect(registry.list().map((item) => item.name)).toEqual(TOOLBOX_TOOL_NAMES);
    expect(new Set(TOOLBOX_DEFINITIONS.map((item) => item.name)).size).toBe(16);

    const invalid = await registry.execute(
      call("source.locate", { query: "MainActivity", kind: "symbol", unexpected: true }),
      { runId: "run", taskId: "task" },
    );
    expect(invalid).toMatchObject({
      ok: false,
      errorCode: "E_TOOL_VALIDATION",
      output: { error: { code: "VALIDATION" } },
    });
    expect(fixture.calls).toEqual([]);
  });

  it("enforces category permissions before dispatching and restricts JQL fields", async () => {
    const fixture = ports();
    const crash = new ToolboxRegistry(fixture.ports, { agentCategories: ["crash"] });
    const denied = await crash.execute(call("jira.search", { jql: "project = MX" }), {
      runId: "run",
    });
    expect(denied).toMatchObject({
      ok: false,
      errorCode: "E_TOOL_DENIED",
      output: { error: { code: "DENIED" } },
    });

    const general = new ToolboxRegistry(fixture.ports, { agentCategories: ["general"] });
    const invalidJql = await general.execute(call("jira.search", { jql: "sprint = 1" }), {
      runId: "run",
    });
    expect(invalidJql).toMatchObject({ ok: false, errorCode: "E_TOOL_VALIDATION" });
    expect(fixture.calls).toEqual([]);
  });

  it("does not let dynamic git.diff approval override the fixed category matrix", async () => {
    const fixture = ports();
    const registry = new ToolboxRegistry(fixture.ports, {
      agentCategories: ["crash"],
      approvedTools: ["git.diff", "jira.search", "jira.getTransitions"],
    });

    await expect(registry.execute(call("jira.search", { jql: "project = MX" }), { runId: "run" })).resolves.toMatchObject({
      ok: false,
      output: { error: { code: "DENIED" } },
    });
    await expect(registry.execute(call("jira.getTransitions", { key: "MX-1" }), { runId: "run" })).resolves.toMatchObject({
      ok: false,
      output: { error: { code: "DENIED" } },
    });
    expect(fixture.calls).toEqual([]);
  });

  it("keeps git.diff denied by default and permits it only through a host-attested run scope", async () => {
    const fixture = ports();
    const deniedRegistry = new ToolboxRegistry(fixture.ports, { agentCategories: ["general"] });
    const denied = await deniedRegistry.execute(call("git.diff", { repoId: "repo" }), { runId: "run" });
    expect(denied).toMatchObject({ ok: false, output: { error: { code: "DENIED" } } });
    expect(fixture.calls).toEqual([]);

    const allowedRegistry = new ToolboxRegistry(fixture.ports, {
      agentCategories: ["general"],
      approvedTools: ["git.diff"],
    });
    const allowed = await allowedRegistry.execute(call("git.diff", { repoId: "repo" }), { runId: "run" });
    expect(allowed).toMatchObject({ ok: true, output: { ok: true } });
    expect(fixture.calls).toEqual(["git.diff"]);
  });

  it("returns bounded result references and a redacted task-correlated audit event", async () => {
    const fixture = ports();
    fixture.ports.source.locate = async () => ({
      data: { secret: "never-audit", body: "x".repeat(9000) },
    });
    const audit = { append: vi.fn() };
    const store = { put: vi.fn(async () => ({ ref: "toolbox-result://opaque" })) };
    const registry = new ToolboxRegistry(fixture.ports, {
      agentId: "general",
      agentCategories: ["general"],
      taskId: "task-1",
      traceId: "trace-1",
      audit,
      resultStore: store,
    });

    const result = await registry.execute(
      call("source.locate", { query: "needle", kind: "symbol" }),
      { runId: "run-1", taskId: "task-1" },
    );
    expect(result).toMatchObject({
      ok: true,
      output: {
        ok: true,
        truncated: true,
        nextCursor: "toolbox-result://opaque",
        data: { resultRef: "toolbox-result://opaque" },
      },
    });
    expect(store.put).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "source.locate", taskId: "task-1", traceId: "trace-1" }),
    );
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "tool.call",
        taskId: "task-1",
        traceId: "trace-1",
        truncated: true,
      }),
    );
    expect(JSON.stringify(audit.append.mock.calls)).not.toContain("never-audit");
  });

  it("uses the host-owned result byte ceiling when truncating read results", async () => {
    const fixture = ports();
    fixture.ports.source.locate = async () => ({ data: { body: "x".repeat(200) } });
    const store = { put: vi.fn(async () => ({ ref: "toolbox-result://budget" })) };
    const registry = new ToolboxRegistry(fixture.ports, {
      agentCategories: ["general"],
      maxResultBytes: 64,
      resultStore: store,
    });
    const result = await registry.execute(
      call("source.locate", { query: "needle", kind: "symbol" }),
      { runId: "run-budget" },
    );
    expect(result).toMatchObject({
      ok: true,
      output: { truncated: true, data: { resultRef: "toolbox-result://budget" } },
    });
    expect(store.put).toHaveBeenCalledTimes(1);
  });

  it("maps bounded call timeouts to a retryable stable ToolResult", async () => {
    const fixture = ports();
    fixture.ports.jira.getIssue = async (_input, context) =>
      await new Promise((_, reject) =>
        context.signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { code: "E_TIMEOUT" })),
        ),
      );
    const registry = new ToolboxRegistry(fixture.ports, {
      agentCategories: ["general"],
      timeoutMs: 1,
    });
    const result = await registry.execute(call("jira.getIssue", { key: "MX-1" }), { runId: "run" });
    expect(result).toMatchObject({
      ok: false,
      retryable: true,
      output: { error: { code: "TIMEOUT" } },
    });
  });

  it("cancels only the active run's read port and maps the interruption to TIMEOUT", async () => {
    const fixture = ports();
    fixture.ports.jira.getIssue = async (_input, context) =>
      await new Promise((_, reject) =>
        context.signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError", code: "E_ABORTED" })),
        ),
      );
    const registry = new ToolboxRegistry(fixture.ports, { agentCategories: ["general"] });
    const pending = registry.execute(call("jira.getIssue", { key: "MX-1" }), { runId: "run" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(registry.cancel()).toBe(true);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      retryable: true,
      output: { error: { code: "TIMEOUT" } },
    });
  });
});
