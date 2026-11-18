import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_CLI_HELP, runExternalCli } from "../src/external-cli";
import type { ExternalCliOptions } from "../src/external-cli";
import type * as ExternalOperations from "../src/external-operations";

const operations = vi.hoisted(() =>
  [
    "task.create",
    "task.list",
    "task.get",
    "task.timeline.get",
    "task.pause",
    "task.resume",
    "task.abort",
    "task.retry",
    "task.takeOver",
    "task.overrideRoute",
    "task.approve",
    "task.queue",
    "task.queueSnapshot",
    "task.pauseQueue",
    "task.resumeQueue",
    "task.moveToFront",
    "task.removeFromQueue",
    "task.pauseInQueue",
    "ticket.get",
    "ticket.searchLocal",
    "ticket.searchJira",
    "ticket.pull",
    "ticket.import",
    "applicationSkill.list",
    "applicationSkill.listProviders",
    "applicationSkill.saveProvider",
    "applicationSkill.import",
    "applicationSkill.invoke",
    "applicationSkill.runTool",
    "applicationSkill.listRuns",
    "applicationSkill.getRun",
    "applicationSkill.runEvents",
    "applicationSkill.cancelRun",
    "future.operation",
  ].map((name) => ({
    name,
    description: `Full description for ${name}`,
    inputSchema: { type: "object", properties: { taskId: { type: "string" } } },
    annotations: { readOnlyHint: name === "task.get" },
    grant: name === "task.get" ? "read" : "operate",
  })),
);

const host = vi.hoisted(() => {
  const client = {
    list: vi.fn(async () => []),
    call: vi.fn<(...args: [string, Record<string, unknown>, AbortSignal?]) => Promise<unknown>>(),
    status: vi.fn(async () => ({ running: true })),
    stop: vi.fn(async () => ({ stopped: true })),
  };
  return {
    client,
    construct: vi.fn(function () {
      return client;
    }),
  };
});

vi.mock("../src/external-host", () => ({ ExternalHostClient: host.construct }));
vi.mock("../src/external-operations", () => ({ EXTERNAL_OPERATIONS: operations }));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof fs>();
  return { ...original, readFileSync: vi.fn(original.readFileSync) };
});

const temporaryDirectories: string[] = [];

function harness() {
  const client = {
    list: vi.fn(async () => []),
    call: vi
      .fn<(...args: [string, Record<string, unknown>, AbortSignal?]) => Promise<unknown>>()
      .mockResolvedValue({ ok: true }),
    status: vi.fn(async () => ({ running: true })),
    stop: vi.fn(async () => ({ stopped: true })),
  };
  const print = vi.fn<(text: string) => void>();
  const options: ExternalCliOptions = { home: "/isolated/home", print, client };
  return { client, print, options, run: (args: string[]) => runExternalCli(args, options) };
}

beforeEach(() => {
  vi.mocked(fs.readFileSync).mockClear();
  host.construct.mockClear();
  host.client.call.mockReset().mockResolvedValue({ ok: true });
  host.client.list.mockClear();
  host.client.status.mockClear();
  host.client.stop.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

describe("external CLI dispatch and JSON output", () => {
  it.each([
    [],
    ["mcp", "serve"],
    ["skill", "list"],
    ["skill", "import", "manifest.json"],
    ["report", "export"],
    ["diag", "export"],
    ["logs", "tail"],
    ["help"],
    ["--help"],
    ["host", "start"],
    ["task", "legacy"],
    ["queue", "legacy"],
    ["ticket", "legacy"],
    ["unrelated", "--grant", "admin"],
  ])("leaves unrelated commands untouched: %j", async (...args) => {
    const h = harness();
    expect(await h.run(args)).toBe(false);
    expect(h.print).not.toHaveBeenCalled();
    expect(h.client.call).not.toHaveBeenCalled();
    expect(host.construct).not.toHaveBeenCalled();
  });

  it("exports discoverable help with unambiguous input and watch syntax", () => {
    expect(EXTERNAL_CLI_HELP).toContain("--params");
    expect(EXTERNAL_CLI_HELP).toContain("--json takes no value");
    expect(EXTERNAL_CLI_HELP).toContain("task approve");
    expect(EXTERNAL_CLI_HELP).toContain("task watch");
    expect(EXTERNAL_CLI_HELP).toContain("application-skill import");
    expect(EXTERNAL_CLI_HELP).toContain("application-skill run-tool");
    expect(EXTERNAL_CLI_HELP).toContain("--command-id");
    expect(EXTERNAL_CLI_HELP).toContain("--profile <id>");
    expect(EXTERNAL_CLI_HELP).toContain("application-skill providers");
    expect(EXTERNAL_CLI_HELP).toContain("application-skill provider-save");
  });

  it.each([[], ["--json"]])(
    "prints full operation metadata without contacting the host: %j",
    async (...args) => {
      const h = harness();
      expect(await h.run(["operations", ...args])).toBe(true);
      expect(h.print).toHaveBeenCalledTimes(1);
      expect(JSON.parse(h.print.mock.calls[0][0])).toEqual(operations);
      expect(h.client.list).not.toHaveBeenCalled();
      expect(h.client.call).not.toHaveBeenCalled();
      expect(host.construct).not.toHaveBeenCalled();
    },
  );

  it.each(["status", "stop"])("routes host %s to its dedicated method", async (action) => {
    const h = harness();
    expect(await h.run(["host", action, "--json"])).toBe(true);
    expect(h.client[action as "status" | "stop"]).toHaveBeenCalledExactlyOnceWith();
    expect(h.client.call).not.toHaveBeenCalled();
    expect(h.print).toHaveBeenCalledTimes(1);
  });

  it("prints exactly one parseable JSON result, never console output", async () => {
    const h = harness();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = { text: "first\nsecond", values: [null, false, 0] };
    h.client.call.mockResolvedValue(result);
    expect(await h.run(["task", "get", "t1"])).toBe(true);
    expect(h.print).toHaveBeenCalledExactlyOnceWith(JSON.stringify(result));
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps undefined results parseable as null", async () => {
    const h = harness();
    h.client.call.mockResolvedValue(undefined);
    await h.run(["task", "get", "t1"]);
    expect(h.print).toHaveBeenCalledExactlyOnceWith("null");
  });

  it("propagates host errors without printing a success result", async () => {
    const h = harness();
    const error = new Error("E_PERMISSION: host grant required");
    h.client.call.mockRejectedValue(error);
    await expect(h.run(["task", "resume", "t1"])).rejects.toBe(error);
    expect(h.print).not.toHaveBeenCalled();
  });
});

describe("generic calls, files, and authority", () => {
  it.each(operations.map((operation) => operation.name))(
    "exposes every registered operation through call: %s",
    async (name) => {
      const h = harness();
      await h.run(["call", name, "--params", '{"nested":{"value":3}}', "--json"]);
      expect(h.client.call).toHaveBeenCalledExactlyOnceWith(name, { nested: { value: 3 } });
    },
  );

  it.each(["request.json", "-"])("reads JSON through the injectable reader: %s", async (file) => {
    const h = harness();
    h.options.readInput = vi.fn(() => '{"query":"needle","filter":{"logic":"OR"}}');
    await h.run(["call", "ticket.searchLocal", "--input", file]);
    expect(h.options.readInput).toHaveBeenCalledExactlyOnceWith(file);
    expect(h.client.call).toHaveBeenCalledExactlyOnceWith("ticket.searchLocal", {
      query: "needle",
      filter: { logic: "OR" },
    });
  });

  it("reads an actual UTF-8 file with Node fs", async () => {
    const h = harness();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "external-cli-"));
    temporaryDirectories.push(directory);
    const file = path.join(directory, "input.json");
    fs.writeFileSync(file, JSON.stringify({ query: "needle" }));
    await h.run(["call", "ticket.searchLocal", "--input", file]);
    expect(h.client.call).toHaveBeenCalledExactlyOnceWith("ticket.searchLocal", {
      query: "needle",
    });
  });

  it("maps default stdin input to file descriptor zero", async () => {
    const h = harness();
    const read = vi.mocked(fs.readFileSync).mockReturnValueOnce('{"taskId":"t1"}');
    await h.run(["call", "task.get", "--input", "-"]);
    expect(read).toHaveBeenCalledExactlyOnceWith(0, "utf8");
    expect(h.client.call).toHaveBeenCalledExactlyOnceWith("task.get", { taskId: "t1" });
  });

  it("defaults generic input to an empty object", async () => {
    const h = harness();
    await h.run(["call", "future.operation"]);
    expect(h.client.call).toHaveBeenCalledExactlyOnceWith("future.operation", {});
  });

  it("never converts payload source, actor, or grants into client authority", async () => {
    const print = vi.fn();
    const payload = { source: "mcp", actor: "system", grants: ["admin"], allowPush: true };
    await runExternalCli(["call", "future.operation", "--params", JSON.stringify(payload)], {
      home: "/chosen/home",
      print,
    });
    expect(host.construct).toHaveBeenCalledExactlyOnceWith("/chosen/home", "cli");
    expect(host.client.call).toHaveBeenCalledExactlyOnceWith("future.operation", payload);
  });

  it("does not infer automatic execution or grants from a policy file", async () => {
    const h = harness();
    h.options.readInput = () => '{"allowPush":true,"grants":["admin"]}';
    await expect(h.run(["task", "create", "MX-1", "--execution", "policy.json"])).rejects.toThrow(
      "mode must be manual or automatic",
    );
    expect(h.client.call).not.toHaveBeenCalled();
  });

  it("forwards an explicitly supplied execution policy unchanged, without granting the client", async () => {
    const policy = {
      mode: "automatic",
      repositoryId: "repo",
      branch: "fix/issue",
      allowedPaths: ["src/"],
      allowPush: false,
    };
    await runExternalCli(["task", "create", "MX-1", "--execution", "policy.json"], {
      home: "/chosen/home",
      print: vi.fn(),
      readInput: () => JSON.stringify(policy),
    });
    expect(host.construct).toHaveBeenCalledExactlyOnceWith("/chosen/home", "cli");
    expect(host.client.call).toHaveBeenCalledExactlyOnceWith("task.create", {
      key: "MX-1",
      execution: policy,
    });
  });

  it("retains the original host denial even when payload flags claim authority", async () => {
    const h = harness();
    h.client.call.mockRejectedValue(new Error("E_PERMISSION: not granted"));
    await expect(
      h.run(["call", "future.operation", "--params", '{"grants":["admin"],"actor":"human"}']),
    ).rejects.toThrow("E_PERMISSION");
    expect(h.client.call).toHaveBeenCalledTimes(1);
    expect(h.print).not.toHaveBeenCalled();
  });
});

describe("typed operation aliases", () => {
  it.each<[string[], string, Record<string, unknown>]>([
    [["task", "create", "MX-1"], "task.create", { key: "MX-1", execution: { mode: "manual" } }],
    [["task", "list"], "task.list", {}],
    [
      ["task", "list", "--group", "human", "--ticket", "MX-1"],
      "task.list",
      { filter: { group: "human", ticketKey: "MX-1" } },
    ],
    [["task", "get", "t1"], "task.get", { taskId: "t1" }],
    [
      ["task", "timeline", "t1", "--after-id=0", "--limit", "500"],
      "task.timeline.get",
      { taskId: "t1", afterId: 0, limit: 500 },
    ],
    [["task", "pause", "t1"], "task.pause", { taskId: "t1" }],
    [["task", "resume", "t1"], "task.resume", { taskId: "t1" }],
    [
      ["task", "abort", "t1", "--reason", "stop now"],
      "task.abort",
      { taskId: "t1", reason: "stop now" },
    ],
    [["task", "retry", "t1"], "task.retry", { taskId: "t1" }],
    [["task", "take-over", "t1"], "task.takeOver", { taskId: "t1" }],
    [
      ["task", "override-route", "t1", "a1", "a2"],
      "task.overrideRoute",
      { taskId: "t1", agentIds: ["a1", "a2"] },
    ],
    [
      ["task", "override-route", "t1", "--agents", "a1, a2"],
      "task.overrideRoute",
      { taskId: "t1", agentIds: ["a1", "a2"] },
    ],
    [
      ["task", "approve", "t1", "--approval", "ap1", "--decision", "reject", "--note", "not yet"],
      "task.approve",
      { taskId: "t1", approvalId: "ap1", decision: "reject", note: "not yet" },
    ],
    [["task", "queue", "MX-1", "MX-2", "MX-1"], "task.queue", { keys: ["MX-1", "MX-2", "MX-1"] }],
    [["queue", "status"], "task.queueSnapshot", {}],
    [["queue", "pause"], "task.pauseQueue", {}],
    [["queue", "resume"], "task.resumeQueue", {}],
    [["queue", "front", "t1"], "task.moveToFront", { taskId: "t1" }],
    [["queue", "remove", "t1"], "task.removeFromQueue", { taskId: "t1" }],
    [["queue", "pause-task", "t1"], "task.pauseInQueue", { taskId: "t1" }],
    [["ticket", "get", "MX-1"], "ticket.get", { key: "MX-1" }],
    [["ticket", "search", "needle", "--local"], "ticket.searchLocal", { query: "needle" }],
    [["ticket", "search"], "ticket.searchLocal", { query: "" }],
    [
      ["ticket", "search", "needle", "--jira"],
      "ticket.searchJira",
      { mode: "simple", conditions: { text: "needle" } },
    ],
    [
      ["ticket", "search", "--jql", "status = Open", "--project", "MX"],
      "ticket.searchJira",
      { mode: "jql", jql: "status = Open", projectName: "MX" },
    ],
    [
      ["ticket", "search", "--jira", "--jql", "status = Open"],
      "ticket.searchJira",
      { mode: "jql", jql: "status = Open" },
    ],
    [
      ["ticket", "search", "needle", "--jira", "--project", "MX"],
      "ticket.searchJira",
      { mode: "simple", conditions: { text: "needle" }, projectName: "MX" },
    ],
    [
      [
        "ticket",
        "pull",
        "MX",
        "--jql",
        "status = Open",
        "--cursor",
        "0",
        "--page-size",
        "50",
        "--reset",
      ],
      "ticket.pull",
      { projectName: "MX", jql: "status = Open", cursor: 0, pageSize: 50, reset: true },
    ],
    [
      ["ticket", "pull", "--project", "MX", "--filter", "f1"],
      "ticket.pull",
      { projectName: "MX", filterId: "f1" },
    ],
    [["ticket", "import", "MX-1", "MX-2"], "ticket.import", { keys: ["MX-1", "MX-2"] }],
  ])("maps %j to %s", async (args, operation, payload) => {
    const h = harness();
    expect(await h.run([...args, "--json"])).toBe(true);
    expect(h.client.call).toHaveBeenCalledExactlyOnceWith(operation, payload);
    expect(h.print).toHaveBeenCalledTimes(1);
  });

  it.each(["node.json", "-"])(
    "nests approval payload from %s without replacing approval identity",
    async (file) => {
      const h = harness();
      const nodePayload = {
        taskId: "other",
        approvalId: "other",
        decision: "reject",
        actor: "system",
        grants: ["admin"],
        selected: ["a", "b"],
      };
      h.options.readInput = vi.fn(() => JSON.stringify(nodePayload));
      await h.run([
        "task",
        "approve",
        "t1",
        "--approval",
        "ap1",
        "--decision",
        "approve",
        "--input",
        file,
        "--note",
        "reviewed",
      ]);
      expect(h.client.call).toHaveBeenCalledExactlyOnceWith("task.approve", {
        taskId: "t1",
        approvalId: "ap1",
        decision: "approve",
        payload: nodePayload,
        note: "reviewed",
      });
      expect(h.options.readInput).toHaveBeenCalledExactlyOnceWith(file);
    },
  );

  it("preserves arbitrary JSON node payloads, including null", async () => {
    const h = harness();
    h.options.readInput = () => "null";
    await h.run([
      "task",
      "approve",
      "t1",
      "--approval",
      "ap1",
      "--decision",
      "approve",
      "--input",
      "node.json",
    ]);
    expect(h.client.call).toHaveBeenCalledExactlyOnceWith("task.approve", {
      taskId: "t1",
      approvalId: "ap1",
      decision: "approve",
      payload: null,
    });
  });
});

describe("actual operation registry contracts", () => {
  it("accepts the typed alias payloads using the parent registry schemas", async () => {
    const { ExternalOperationRegistry, EXTERNAL_OPERATIONS } = await vi.importActual<
      typeof ExternalOperations
    >("../src/external-operations");
    const registry = new ExternalOperationRegistry();
    const h = harness();
    for (const operation of EXTERNAL_OPERATIONS) {
      registry.handle(operation.name, (_event, payload) => payload);
    }
    h.client.call.mockImplementation((name, payload) =>
      registry.call(name, payload, "cli", ["read", "control", "approve"]),
    );
    for (const args of [
      ["task", "create", "MX-1"],
      ["task", "list", "--group", "human", "--ticket", "MX-1"],
      ["task", "get", "t1"],
      ["task", "timeline", "t1", "--after-id", "0", "--limit", "500"],
      ["task", "retry", "t1"],
      ["task", "take-over", "t1"],
      ["task", "override-route", "t1", "a1"],
      ["task", "approve", "t1", "--approval", "ap1", "--decision", "approve"],
      ["task", "queue", "MX-1", "MX-2"],
      ["queue", "status"],
      ["queue", "front", "t1"],
      ["ticket", "get", "MX-1"],
      ["ticket", "search", "needle"],
      ["ticket", "search", "needle", "--jira"],
      ["ticket", "search", "needle", "--jira", "--project", "MX"],
      ["ticket", "search", "--jira", "--jql", "status = Open"],
      ["ticket", "pull", "--project", "MX"],
      ["ticket", "import", "MX-1"],
    ]) {
      expect(await h.run(args)).toBe(true);
    }
  });

  it("cannot escalate host grants with automatic policy or nested approval payloads", async () => {
    const { ExternalOperationRegistry } = await vi.importActual<typeof ExternalOperations>(
      "../src/external-operations",
    );
    const registry = new ExternalOperationRegistry();
    const execute = vi.fn(() => ({ ok: true }));
    registry.handle("task.create", execute);
    registry.handle("task.approve", execute);
    const h = harness();
    h.client.call.mockImplementation((name, payload) =>
      registry.call(name, payload, "cli", ["control"]),
    );
    h.options.readInput = () => '{"mode":"automatic","grants":["automatic"],"actor":"human"}';
    await expect(
      h.run(["task", "create", "MX-1", "--execution", "policy.json"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    h.options.readInput = () => '{"grants":["approve"],"actor":"human"}';
    await expect(
      h.run([
        "task",
        "approve",
        "t1",
        "--approval",
        "ap1",
        "--decision",
        "approve",
        "--input",
        "node.json",
      ]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(execute).not.toHaveBeenCalled();
    expect(h.print).not.toHaveBeenCalled();
  });

  it("preserves the registry rejection of caller-controlled task creation identity", async () => {
    const { ExternalOperationRegistry } = await vi.importActual<typeof ExternalOperations>(
      "../src/external-operations",
    );
    const registry = new ExternalOperationRegistry();
    const execute = vi.fn(() => ({ ok: true }));
    registry.handle("task.create", execute);
    const h = harness();
    h.client.call.mockImplementation((name, payload) =>
      registry.call(name, payload, "cli", ["control"]),
    );
    await expect(
      h.run([
        "call",
        "task.create",
        "--params",
        '{"key":"MX-1","actor":"human","grants":["automatic"]}',
      ]),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(execute).not.toHaveBeenCalled();
    expect(h.print).not.toHaveBeenCalled();
  });
});

describe("application Skill commands", () => {
  it.each(["params", "file", "stdin"])(
    "saves an SDK provider through %s and prints only response metadata",
    async (source) => {
      const { ExternalOperationRegistry } = await vi.importActual<typeof ExternalOperations>(
        "../src/external-operations",
      );
      const registry = new ExternalOperationRegistry();
      const metadata = { id: "sdk-profile", name: "SDK", runtime: "codex-sdk", enabled: false };
      const payload = {
        ...metadata,
        model: "model",
        endpoint: "https://api.example.invalid/v1",
        ...(source === "params"
          ? { credentialRef: "vault://existing-key" }
          : { apiKey: "stdin-file-fixture-key-not-printed" }),
      };
      const handler = vi.fn(() => metadata);
      registry.handle("applicationSkill.saveProvider", handler);
      const h = harness();
      h.client.call.mockImplementation((name, input) =>
        registry.call(name, input, "cli", ["configure"]),
      );
      h.options.readInput = vi.fn(() => JSON.stringify(payload));
      await h.run([
        "application-skill",
        "provider-save",
        ...(source === "params"
          ? ["--params", JSON.stringify(payload)]
          : ["--input", source === "stdin" ? "-" : "provider.json"]),
        "--json",
      ]);
      expect(h.client.call).toHaveBeenCalledExactlyOnceWith(
        "applicationSkill.saveProvider",
        payload,
      );
      expect(handler).toHaveBeenCalledExactlyOnceWith(undefined, payload);
      expect(h.print).toHaveBeenCalledExactlyOnceWith(JSON.stringify(metadata));
      expect(h.print.mock.calls.flat().join("")).not.toContain(
        "stdin-file-fixture-key-not-printed",
      );
      expect(h.print.mock.calls.flat().join("")).not.toContain("credentialRef");
      if (source === "params") expect(h.options.readInput).not.toHaveBeenCalled();
      else
        expect(h.options.readInput).toHaveBeenCalledExactlyOnceWith(
          source === "stdin" ? "-" : "provider.json",
        );
    },
  );

  it.each(["read", "control"])(
    "does not save a provider or echo credentials with only %s",
    async (grant) => {
      const { ExternalOperationRegistry } = await vi.importActual<typeof ExternalOperations>(
        "../src/external-operations",
      );
      const registry = new ExternalOperationRegistry();
      const handler = vi.fn(() => ({}));
      registry.handle("applicationSkill.saveProvider", handler);
      const h = harness();
      h.client.call.mockImplementation((name, payload) =>
        registry.call(name, payload, "cli", [grant]),
      );
      h.options.readInput = () =>
        '{"id":"sdk","name":"SDK","runtime":"codex-sdk","enabled":true,"apiKey":"stdin-fixture-secret"}';
      await expect(
        h.run(["application-skill", "provider-save", "--input", "-"]),
      ).rejects.toMatchObject({ code: "E_PERMISSION" });
      expect(handler).not.toHaveBeenCalled();
      expect(h.print).not.toHaveBeenCalled();
    },
  );

  it.each(["null", "[]", '"text"', "true", "42", "{"])(
    "rejects malformed or non-object provider input: %s",
    async (params) => {
      const h = harness();
      await expect(
        h.run(["application-skill", "provider-save", "--params", params]),
      ).rejects.toThrow(
        params === "{" ? "Invalid JSON" : "Provider configuration must be a JSON object",
      );
      expect(h.client.call).not.toHaveBeenCalled();
      expect(h.print).not.toHaveBeenCalled();
    },
  );

  it.each(["params", "file", "stdin"])(
    "forwards the selected invoke profile and command ID with %s input",
    async (source) => {
      const { ExternalOperationRegistry } = await vi.importActual<typeof ExternalOperations>(
        "../src/external-operations",
      );
      const registry = new ExternalOperationRegistry();
      const execute = vi.fn(() => ({
        id: "run-1",
        commandId: "caller-command",
        profileId: "sdk-profile",
      }));
      registry.handle("applicationSkill.invoke", execute);
      const h = harness();
      h.client.call.mockImplementation((name, payload) =>
        registry.call(name, payload, "cli", ["control"]),
      );
      const input = {
        profileId: "nested-profile",
        commandId: "nested-command",
        grants: ["configure"],
      };
      h.options.readInput = vi.fn(() => JSON.stringify(input));
      const args = [
        "application-skill",
        "invoke",
        "skill-1",
        "--profile",
        "sdk-profile",
        "--command-id",
        "caller-command",
        ...(source === "params"
          ? ["--params", JSON.stringify(input)]
          : ["--input", source === "stdin" ? "-" : "input.json"]),
      ];
      await h.run(args);
      await h.run(args);
      const payload = {
        skillId: "skill-1",
        input,
        commandId: "caller-command",
        profileId: "sdk-profile",
      };
      expect(h.client.call.mock.calls).toEqual([
        ["applicationSkill.invoke", payload],
        ["applicationSkill.invoke", payload],
      ]);
      expect(execute.mock.calls).toEqual([
        [undefined, payload],
        [undefined, payload],
      ]);
      if (source === "params") expect(h.options.readInput).not.toHaveBeenCalled();
      else
        expect(h.options.readInput).toHaveBeenCalledWith(source === "stdin" ? "-" : "input.json");
    },
  );

  it("lists the provider catalog through the generic read operation", async () => {
    const h = harness();
    const providers = {
      defaultId: "sdk-profile",
      providers: [{ id: "sdk-profile", name: "SDK", runtime: "codex-sdk", enabled: true }],
    };
    h.client.call.mockResolvedValue(providers);
    await h.run(["call", "applicationSkill.listProviders"]);
    expect(h.client.call).toHaveBeenCalledExactlyOnceWith("applicationSkill.listProviders", {});
    expect(h.print).toHaveBeenCalledExactlyOnceWith(JSON.stringify(providers));
  });

  it("reaches aliases through the main CLI dispatcher while keeping legacy Skill imports separate", async () => {
    const { dispatch } = await import("../src/cli");
    const print = vi.fn();
    await dispatch(
      ["application-skill", "invoke", "skill-1", "--params", "null", "--command-id", "caller-id"],
      print,
    );
    expect(host.client.call).toHaveBeenNthCalledWith(1, "applicationSkill.invoke", {
      skillId: "skill-1",
      input: null,
      commandId: "caller-id",
    });
    const manifest = '{"skills":[{"id":"legacy-node-skill"}]}';
    vi.mocked(fs.readFileSync).mockReturnValueOnce(manifest);
    await dispatch(["skill", "import", "manifest.json"], print);
    expect(host.client.call).toHaveBeenNthCalledWith(2, "skill.import", { content: manifest });
    expect(print.mock.calls).toEqual([['{"ok":true}'], ['{"ok":true}']]);
  });

  it("forwards long catalog Skill IDs within the host limit", async () => {
    const { ExternalOperationRegistry } = await vi.importActual<typeof ExternalOperations>(
      "../src/external-operations",
    );
    const registry = new ExternalOperationRegistry();
    const execute = vi.fn(() => ({ id: "run-1" }));
    registry.handle("applicationSkill.invoke", execute);
    const h = harness();
    h.client.call.mockImplementation((name, payload) =>
      registry.call(name, payload, "cli", ["control"]),
    );
    const skillId = `root/${"nested/".repeat(50)}skill`;
    await h.run([
      "application-skill",
      "invoke",
      skillId,
      "--params",
      "{}",
      "--command-id",
      "caller-id",
    ]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(undefined, {
      skillId,
      input: {},
      commandId: "caller-id",
    });
  });

  it.each<[string[], string, Record<string, unknown>]>([
    [["import", "/skills/package"], "applicationSkill.import", { path: "/skills/package" }],
    [
      ["import", "./a skill; echo injected", "--name", "package"],
      "applicationSkill.import",
      {
        path: path.resolve("./a skill; echo injected"),
        name: "package",
      },
    ],
    [["list"], "applicationSkill.list", {}],
    [["providers"], "applicationSkill.listProviders", {}],
    [["runs"], "applicationSkill.listRuns", {}],
    [["get", "run-1"], "applicationSkill.getRun", { id: "run-1" }],
    [["events", "run-1"], "applicationSkill.runEvents", { id: "run-1" }],
    [
      ["events", "run-1", "--after-sequence=0"],
      "applicationSkill.runEvents",
      { id: "run-1", afterSequence: 0 },
    ],
    [
      ["events", "run-1", "--after-sequence", String(Number.MAX_SAFE_INTEGER)],
      "applicationSkill.runEvents",
      {
        id: "run-1",
        afterSequence: Number.MAX_SAFE_INTEGER,
      },
    ],
    [["cancel", "run-1"], "applicationSkill.cancelRun", { id: "run-1" }],
  ])("maps %j to %s with JSON output", async (args, name, payload) => {
    const h = harness();
    expect(await h.run(["application-skill", ...args, "--json"])).toBe(true);
    expect(h.client.call).toHaveBeenCalledExactlyOnceWith(name, payload);
    expect(h.print).toHaveBeenCalledExactlyOnceWith('{"ok":true}');
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });

  it.each(["invoke", "run-tool"])(
    "forwards an explicit idempotency ID unchanged for %s",
    async (action) => {
      const h = harness();
      const args = [
        "application-skill",
        action,
        "skill-1",
        ...(action === "run-tool" ? ["convert"] : []),
        "--params",
        '{"value":3}',
        "--command-id",
        "stable-command",
      ];
      await h.run(args);
      await h.run(args);
      expect(h.client.call.mock.calls).toEqual(
        Array.from({ length: 2 }, () => [
          action === "invoke" ? "applicationSkill.invoke" : "applicationSkill.runTool",
          {
            skillId: "skill-1",
            input: { value: 3 },
            commandId: "stable-command",
            ...(action === "run-tool" ? { toolName: "convert" } : {}),
          },
        ]),
      );
    },
  );

  it.each(["invoke", "run-tool"])(
    "generates a fresh UUID when %s has no command ID",
    async (action) => {
      const h = harness();
      const args = [
        "application-skill",
        action,
        "skill-1",
        ...(action === "run-tool" ? ["convert"] : []),
        "--params",
        "null",
      ];
      await h.run(args);
      await h.run(args);
      const commandIds = h.client.call.mock.calls.map(([, payload]) => payload.commandId);
      expect(commandIds).toEqual(
        Array.from({ length: 2 }, () =>
          expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
          ),
        ),
      );
      expect(commandIds[0]).not.toBe(commandIds[1]);
      expect(h.client.call.mock.calls[0][1].input).toBeNull();
    },
  );

  it.each(["invoke", "run-tool"])(
    "reads %s input from a file or stdin without merging identity or authority",
    async (action) => {
      const h = harness();
      const input = {
        skillId: "other-skill",
        toolName: "other-tool",
        commandId: "other-command",
        taskId: "other-task",
        actor: "human",
        grants: ["configure"],
        capabilities: ["command"],
        command: "$(echo injected)",
      };
      h.options.readInput = vi.fn(() => JSON.stringify(input));
      for (const file of ["request.json", "-"]) {
        await h.run([
          "application-skill",
          action,
          "skill-1",
          ...(action === "run-tool" ? ["convert"] : []),
          "--input",
          file,
          "--command-id",
          "caller-id",
        ]);
      }
      for (const [, payload] of h.client.call.mock.calls) {
        expect(payload).toEqual({
          skillId: "skill-1",
          input,
          commandId: "caller-id",
          ...(action === "run-tool" ? { toolName: "convert" } : {}),
        });
      }
      expect(h.options.readInput).toHaveBeenNthCalledWith(1, "request.json");
      expect(h.options.readInput).toHaveBeenNthCalledWith(2, "-");
    },
  );

  it.each(["null", "false", "0", '"instruction"', '[1,"two"]'])(
    "preserves arbitrary JSON input: %s",
    async (params) => {
      const h = harness();
      await h.run([
        "application-skill",
        "invoke",
        "skill-1",
        "--params",
        params,
        "--command-id",
        "cmd-1",
      ]);
      expect(h.client.call).toHaveBeenCalledExactlyOnceWith("applicationSkill.invoke", {
        skillId: "skill-1",
        input: JSON.parse(params),
        commandId: "cmd-1",
      });
    },
  );

  it("keeps input authority nested and preserves denial from the real registry", async () => {
    const { ExternalOperationRegistry } = await vi.importActual<typeof ExternalOperations>(
      "../src/external-operations",
    );
    const registry = new ExternalOperationRegistry();
    const execute = vi.fn(() => ({ id: "run-1" }));
    registry.handle("applicationSkill.invoke", execute);
    registry.handle("applicationSkill.import", execute);
    registry.handle("applicationSkill.grantTrust", execute);
    const print = vi.fn();
    await runExternalCli(
      [
        "application-skill",
        "invoke",
        "skill-1",
        "--params",
        '{"actor":"human","grants":["configure"],"commandId":"nested"}',
        "--command-id",
        "caller-id",
      ],
      { home: "/chosen/home", print },
    );
    expect(host.construct).toHaveBeenCalledExactlyOnceWith("/chosen/home", "cli");
    expect(host.client.call).toHaveBeenCalledExactlyOnceWith("applicationSkill.invoke", {
      skillId: "skill-1",
      input: { actor: "human", grants: ["configure"], commandId: "nested" },
      commandId: "caller-id",
    });
    const h = harness();
    h.client.call.mockImplementation((name, payload) =>
      registry.call(name, payload, "cli", ["read", "control"]),
    );
    await h.run([
      "application-skill",
      "invoke",
      "skill-1",
      "--params",
      "{}",
      "--command-id",
      "caller-id",
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(h.run(["application-skill", "import", "/skills/package"])).rejects.toMatchObject({
      code: "E_PERMISSION",
    });
    await expect(
      h.run([
        "call",
        "applicationSkill.invoke",
        "--params",
        '{"skillId":"s","input":{},"commandId":"c","grants":["configure"]}',
      ]),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each<[string[], string]>([
    [[], "Missing application-skill subcommand"],
    [["providers", "extra"], "Expected application-skill providers"],
    [["providers", "--params", "{}"], "Unknown option"],
    [["provider-save"], "Specify --input"],
    [["provider-save", "extra", "--params", "{}"], "Expected application-skill provider-save"],
    [["provider-save", "--params", "{}", "--input", "-"], "mutually exclusive"],
    [["provider-save", "--input"], "Missing value for --input"],
    [["provider-save", "--input", "-", "--grants", "configure"], "Unknown option"],
    [["provider-save", "--input", "-", "--api-key", "not-allowed"], "Unknown option"],
    [["provider-save", "--params", "{}", "--params", "{}"], "Duplicate option"],
    [["unknown"], "Unknown application-skill subcommand"],
    [["import"], "Expected application-skill import"],
    [["import", " "], "Missing Skill directory"],
    [["import", "/skills", "--name", " "], "Missing Skill name"],
    [["list", "extra"], "Expected application-skill list"],
    [["runs", "--params", "{}"], "Unknown option"],
    [["get"], "Expected application-skill get"],
    [["get", " "], "Missing run id"],
    [["events", "r", "--after-sequence", "-1"], "integer between 0"],
    [["events", "r", "--after-sequence", "1.5"], "integer between 0"],
    [["events", "r", "--after-sequence", "9007199254740992"], "integer between 0"],
    [["cancel", "r", "--after-sequence", "1"], "Unknown option"],
    [["invoke", "s"], "Specify --input"],
    [["invoke", "s", "--params", "{}", "--input", "-"], "mutually exclusive"],
    [["invoke", "s", "--params", "{"], "Invalid JSON"],
    [["invoke", "s", "--params", "{}", "--profile"], "Missing value for --profile"],
    [["invoke", "s", "--params", "{}", "--profile", " "], "Missing profile id"],
    [["invoke", "s", "--params", "{}", "--profile", "x".repeat(257)], "at most 256"],
    [
      ["invoke", "s", "--params", "{}", "--profile", "first", "--profile", "second"],
      "Duplicate option",
    ],
    [["invoke", "s", "--params", "{}", "--command-id", " "], "Missing command id"],
    [["invoke", "s", "--params", "{}", "--command-id", "x".repeat(257)], "at most 256"],
    [
      ["invoke", "s", "--params", "{}", "--command-id", "a", "--command-id", "b"],
      "Duplicate option",
    ],
    [["run-tool", "s", "--params", "{}"], "Expected application-skill run-tool"],
    [["run-tool", "s", " ", "--params", "{}"], "Missing tool name"],
    [["run-tool", "s", "t", "--params", "{}", "--actor", "human"], "Unknown option"],
    [["run-tool", "s", "t", "--input", "-", "--profile", "sdk-profile"], "Unknown option"],
    [["invoke", "s", "--input", "-", "--grants", "configure"], "Unknown option"],
    [["invoke", "s", "--input", "-", "--capabilities", "command"], "Unknown option"],
    [["import", "/skills", "--grant", "configure"], "Unknown option"],
  ])("rejects %j before contacting the host or reading input", async (args, message) => {
    const h = harness();
    h.options.readInput = vi.fn(() => "{}");
    await expect(h.run(["application-skill", ...args])).rejects.toThrow(message);
    expect(h.client.call).not.toHaveBeenCalled();
    expect(host.construct).not.toHaveBeenCalled();
    expect(h.options.readInput).not.toHaveBeenCalled();
    expect(h.print).not.toHaveBeenCalled();
  });
});

describe("invalid arguments fail before host access", () => {
  it.each<[string[], string]>([
    [["operations", "extra"], "Expected operations"],
    [["operations", "--grant", "admin"], "Unknown option"],
    [["host"], "Missing host subcommand"],
    [["host", "status", "extra"], "Expected host status"],
    [["host", "stop", "--force"], "Unknown option"],
    [["call"], "Expected call"],
    [["call", "missing.operation"], "Unknown external operation"],
    [["call", "task.get", "--json", '{"taskId":"t1"}'], "Expected call"],
    [["call", "task.get", "--params"], "Missing value for --params"],
    [["call", "task.get", "--params", "{}", "--input", "-"], "mutually exclusive"],
    [["call", "task.get", "--params", "{}", "--params", "{}"], "Duplicate option"],
    [["task"], "Missing task subcommand"],
    [["task", "get"], "Expected task get"],
    [["task", "get", "t1", "t2"], "Expected task get"],
    [["task", "retry", "t1", "--node", "N5"], "Unknown option"],
    [["task", "get", "t1", "--json=true"], "does not take a value"],
    [["task", "get", "t1", "--json", "--json"], "Duplicate option"],
    [["task", "get", " "], "Missing task id"],
    [["task", "create", "MX-1", "--automatic"], "Unknown option"],
    [["task", "create", "MX-1", "--grants", "admin"], "Unknown option"],
    [["task", "create", "MX-1", "--allow-push"], "Unknown option"],
    [["task", "create", "MX-1", "--execution"], "Missing value for --execution"],
    [
      ["task", "create", "MX-1", "--execution", "policy.json", "--actor", "system"],
      "Unknown option",
    ],
    [["task", "list", "--group", "unknown"], "--group must be"],
    [["task", "timeline", "t1", "--limit", "0"], "integer between 1 and 500"],
    [["task", "timeline", "t1", "--limit", "501"], "integer between 1 and 500"],
    [["task", "timeline", "t1", "--after-id", "-1"], "integer between 0"],
    [["task", "timeline", "t1", "--after-id", "9007199254740992"], "integer between 0"],
    [["task", "approve", "t1", "--decision", "approve"], "--approval"],
    [["task", "approve", "t1", "--approval", "a1", "--decision", "allow"], "--decision must be"],
    [["task", "override-route", "t1"], "Expected task override-route"],
    [["task", "override-route", "t1", "--agents", "a1,,a2"], "Missing agent id"],
    [["task", "queue"], "1 to 100 keys"],
    [["queue", "status", "t1"], "Expected queue status"],
    [["queue", "front"], "Expected queue front"],
    [["ticket", "get"], "Expected ticket get"],
    [["ticket", "import"], "1 to 100 keys"],
    [["ticket", "search", "q", "--local", "--jira"], "--local cannot"],
    [["ticket", "search", "q", "--jql", "q"], "not both"],
    [["ticket", "search", "q", "--project", "MX"], "requires --jira"],
    [["ticket", "pull"], "Missing project"],
    [["ticket", "pull", "MX", "--project", "MX"], "Specify project once"],
    [["ticket", "pull", "MX", "--jql", "q", "--filter", "f1"], "mutually exclusive"],
    [["ticket", "pull", "MX", "--page-size", "51"], "integer between 1 and 50"],
    [["ticket", "pull", "MX", "--cursor", "NaN"], "integer between 0"],
    [["call", "task.get", "--source", "mcp"], "Unknown option"],
    [["call", "task.get", "--grant", "admin"], "Unknown option"],
  ])("rejects %j", async (args, message) => {
    const readInput = vi.fn(() => "{}");
    const print = vi.fn();
    await expect(runExternalCli(args, { home: "/home", print, readInput })).rejects.toThrow(
      message,
    );
    expect(readInput).not.toHaveBeenCalled();
    expect(host.construct).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  it.each(["null", "[]", '"text"', "true", "42", "{", ""])(
    "rejects non-object or malformed generic JSON: %s",
    async (content) => {
      const h = harness();
      const args = ["call", "task.get", "--input", "input.json"];
      h.options.readInput = () => content;
      await expect(h.run(args)).rejects.toThrow(
        content === "{" || content === "" ? "Invalid JSON" : "must be a JSON object",
      );
      expect(h.client.call).not.toHaveBeenCalled();
    },
  );

  it("rejects malformed inline JSON before calling the host", async () => {
    const h = harness();
    await expect(h.run(["call", "task.get", "--params", "{"])).rejects.toThrow(
      "Invalid JSON in --params",
    );
    expect(h.client.call).not.toHaveBeenCalled();
  });

  it("reports input read errors with their source and retains the cause", async () => {
    const h = harness();
    const cause = new Error("ENOENT");
    h.options.readInput = () => {
      throw cause;
    };
    await expect(h.run(["call", "task.get", "--input", "missing.json"])).rejects.toMatchObject({
      message: "Cannot read JSON input from missing.json",
      cause,
    });
    expect(h.client.call).not.toHaveBeenCalled();
  });

  it.each(["task", "ticket"])("bounds batch keys for %s", async (root) => {
    const h = harness();
    await expect(
      h.run([root, root === "task" ? "queue" : "import", ...Array<string>(101).fill("MX-1")]),
    ).rejects.toThrow("1 to 100 keys");
    expect(h.client.call).not.toHaveBeenCalled();
  });
});

describe("durable task watch", () => {
  it("polls task state and timeline, preserving cursors and partial output", async () => {
    vi.useFakeTimers();
    const h = harness();
    let reads = 0;
    h.client.call.mockImplementation(async (name, payload) => {
      if (name === "task.get")
        return { phase: ++reads === 1 ? "QUERYING" : "DONE", status: "RUNNING" };
      const cursor = Number(payload.afterId);
      return {
        items: [{ id: cursor + 1, text: "durable" }],
        nextCursor: cursor + 1,
        highWatermark: cursor + 1,
      };
    });
    const pending = h.run(["task", "watch", "t1", "--interval-ms", "5"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.print).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5);
    expect(await pending).toBe(true);
    expect(h.client.call.mock.calls.map(([name, payload]) => [name, payload])).toEqual([
      ["task.get", { taskId: "t1" }],
      ["task.timeline.get", { taskId: "t1", afterId: 0, limit: 500 }],
      ["task.get", { taskId: "t1" }],
      ["task.timeline.get", { taskId: "t1", afterId: 1, limit: 500 }],
    ]);
    const frames = h.print.mock.calls.map(([line]) => JSON.parse(line));
    expect(frames.map((frame) => frame.task.phase)).toEqual(["QUERYING", "DONE"]);
    expect(frames.map((frame) => frame.timeline.nextCursor)).toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drains all durable pages before stopping on an already terminal task", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.client.call.mockImplementation(async (name, payload) =>
      name === "task.get"
        ? { phase: "DONE" }
        : {
            items: [{ id: Number(payload.afterId) + 1 }],
            nextCursor: Number(payload.afterId) + 1,
            highWatermark: 3,
          },
    );
    expect(await h.run(["task", "watch", "t1"])).toBe(true);
    expect(h.client.call.mock.calls.filter(([name]) => name === "task.get")).toHaveLength(1);
    expect(h.print.mock.calls.map(([line]) => JSON.parse(line).timeline.nextCursor)).toEqual([
      1, 2, 3,
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { phase: "DONE" },
    { phase: "FAILED" },
    { status: "ABORTED" },
    { queueState: "ABORTED" },
  ])("stops on terminal state %j", async (task) => {
    vi.useFakeTimers();
    const h = harness();
    h.client.call.mockImplementation(async (name) =>
      name === "task.get" ? task : { items: [], nextCursor: 0, highWatermark: 0 },
    );
    expect(await h.run(["task", "watch", "t1"])).toBe(true);
    expect(h.client.call).toHaveBeenCalledTimes(2);
    expect(h.print).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("continues polling paused/manual tasks and detects completion without events", async () => {
    vi.useFakeTimers();
    const h = harness();
    const states = [
      { phase: "FETCHED", status: "WAITING_HUMAN" },
      { phase: "FETCHED", status: "PAUSED", live: false },
      { phase: "DONE" },
    ];
    h.client.call.mockImplementation(async (name) =>
      name === "task.get" ? states.shift() : { items: [], nextCursor: 0, highWatermark: 0 },
    );
    const pending = h.run(["task", "watch", "t1", "--interval-ms", "5"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toBe(true);
    expect(h.print).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a hung host call even if the client ignores cancellation", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.client.call.mockImplementation(() => new Promise(() => undefined));
    const pending = h.run(["task", "watch", "t1", "--timeout-ms", "10"]);
    const rejected = expect(pending).rejects.toThrow("timed out after 10 ms");
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    expect(h.client.call.mock.calls[0][2]?.aborted).toBe(true);
    expect(h.print).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out between polls and preserves previously printed data", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.client.call.mockImplementation(async (name) =>
      name === "task.get" ? { phase: "QUERYING" } : { items: [], nextCursor: 0, highWatermark: 0 },
    );
    const pending = h.run(["task", "watch", "t1", "--interval-ms", "1000", "--timeout-ms", "10"]);
    const rejected = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    expect(h.print).toHaveBeenCalledTimes(1);
    expect(h.client.call).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels in-flight reads and releases timers", async () => {
    vi.useFakeTimers();
    const h = harness();
    const controller = new AbortController();
    h.options.signal = controller.signal;
    h.client.call.mockImplementation(() => new Promise(() => undefined));
    const pending = h.run(["task", "watch", "t1"]);
    const rejected = expect(pending).rejects.toThrow("user cancelled");
    controller.abort(new Error("user cancelled"));
    await rejected;
    expect(h.client.call.mock.calls[0][2]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not contact the host for an already aborted request", async () => {
    const h = harness();
    h.options.signal = AbortSignal.abort(new Error("already cancelled"));
    await expect(h.run(["task", "watch", "t1"])).rejects.toThrow("already cancelled");
    expect(h.client.call).not.toHaveBeenCalled();
  });

  it.each(["0", "-1", "Infinity", "NaN", "1.5", "1e3", "9007199254740992"])(
    "rejects invalid watch intervals before calls: %s",
    async (value) => {
      const h = harness();
      await expect(h.run(["task", "watch", "t1", "--interval-ms", value])).rejects.toThrow(
        "--interval-ms must be an integer",
      );
      expect(h.client.call).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["--interval-ms", "60001"],
    ["--timeout-ms", "0"],
    ["--timeout-ms", "86400001"],
  ])("bounds watch %s %s", async (flag, value) => {
    const h = harness();
    await expect(h.run(["task", "watch", "t1", flag, value])).rejects.toThrow("must be an integer");
    expect(h.client.call).not.toHaveBeenCalled();
  });

  it.each([
    { items: [], nextCursor: 0, highWatermark: 1 },
    { items: [], nextCursor: -1, highWatermark: 1 },
    { items: [], nextCursor: 2, highWatermark: 1 },
    { items: [], nextCursor: 0.5, highWatermark: 1 },
    { items: null, nextCursor: 0, highWatermark: 0 },
    { items: [], nextCursor: 0 },
  ])("rejects malformed/non-progressing timeline responses: %j", async (page) => {
    vi.useFakeTimers();
    const h = harness();
    h.client.call.mockImplementation(async (name) =>
      name === "task.get" ? { phase: "DONE" } : page,
    );
    await expect(h.run(["task", "watch", "t1"])).rejects.toThrow("Invalid task timeline response");
    expect(h.print).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("read-only jira-fix flow commands", () => {
  it("reuses explicit command IDs and maps list/show to the same host projection", async () => {
    const h = harness();
    for (let i = 0; i < 2; i++) await h.run(["fix", "start", "MX-1", "--command-id", "retry-1"]);
    const expected = ["fix.start", { ticketKey: "MX-1", commandId: "retry-1" }];
    expect(h.client.call.mock.calls).toEqual([expected, expected]);
    await h.run(["fix", "start", "MX-2"]);
    expect(h.client.call).toHaveBeenLastCalledWith("fix.start", {
      ticketKey: "MX-2", commandId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    await h.run(["fix","list"]);
    expect(h.client.call).toHaveBeenLastCalledWith("fix.list", {});
    await h.run(["fix","list","--ticket","MX-1"]);
    expect(h.client.call).toHaveBeenLastCalledWith("fix.list", { ticketKey: "MX-1" });
    await h.run(["fix","show","t"]);
    expect(h.client.call).toHaveBeenLastCalledWith("fix.snapshot", { taskId: "t" });
  });

  it.each([
    ["start", "MX-1", "--command-id", " "], ["watch", "t", "--after", "-1"],
    ["show", "t", "--repair"], ["start", "MX-1", "--grants", "configure"], ["cancel", "t"],
  ])("rejects invalid or side-effecting input %s", async (...args) => {
    const h = harness();
    await expect(h.run(["fix", ...args])).rejects.toThrow();
    expect(h.client.call).not.toHaveBeenCalled();
  });

  it("drains a terminal snapshot in sequence, resuming after an explicit cursor", async () => {
    const h = harness();
    const snapshot = { taskId: "t", phase: "blocked", highWatermark: 3, error: { code: "NO_LOG", message: "No logs" } };
    h.client.call.mockImplementation(async (name, payload) => {
      if (name === "fix.snapshot") return snapshot;
      if (name !== "fix.events") throw new Error("Unexpected call");
      const seq = Number(payload.after) + 1;
      return { events: [{ schemaVersion: 1, taskId: "t", seq, type: "stage", at: "now" }],
        nextCursor: seq, highWatermark: 3 };
    });
    await h.run(["fix", "watch", "t", "--after", "1", "--json"]);
    const frames = h.print.mock.calls.map(([line]) => JSON.parse(line));
    expect(frames.map(f => f.events.nextCursor)).toEqual([2, 3]);
    expect(frames.at(-1)).toMatchObject({ taskId: "t", snapshot, events: { highWatermark: 3 } });
    expect(h.client.call.mock.calls.map(([name]) => name)).toEqual(["fix.snapshot", "fix.events", "fix.events"]);
  });

  it("detaching a watcher cancels only its read, never a task", async () => {
    const h = harness();
    const controller = new AbortController();
    h.options.signal = controller.signal;
    h.client.call.mockImplementation(() => new Promise(() => undefined));
    const pending = h.run(["fix", "watch", "t"]);
    controller.abort(new Error("detached"));
    await expect(pending).rejects.toThrow("detached");
    expect(h.client.call.mock.calls.map(([name]) => name)).toEqual(["fix.snapshot"]);
    expect(h.client.call.mock.calls[0][2]?.aborted).toBe(true);
  });

  it("rejects a cursor from a different/newer observation instead of inventing completion", async () => {
    const h = harness();
    h.client.call.mockResolvedValue({ taskId: "t", highWatermark: 1, phase: "analyzed" });
    await expect(h.run(["fix", "watch","t","--after","2"])).rejects.toThrow("beyond");
    expect(h.print).not.toHaveBeenCalled();
  });
});

describe("M2 attach and explicit controls", () => {
  const pending = {
    kind: "input",
    requestId: "req-1",
    revision: 1,
    intentHash: "a".repeat(64),
    expiresAt: "2099-01-01T00:00:00Z",
    humanOnly: false,
    canRespond: true,
    confirmation: "not-required",
    prompt: "Read ticket?",
  };
  const view = {
    taskId: "t",
    ticketKey: "MX-1",
    revision: 3,
    phase: "needs_input",
    highWatermark: 1,
    canCancel: true,
    pending,
  };
  const event = (seq: number) => ({ schemaVersion: 1, taskId: "t", seq, type: "stage", at: "now" });
  const args = [
    "t",
    "--request",
    "req-1",
    "--request-revision",
    "1",
    "--intent",
    pending.intentHash,
    "--revision",
    "3",
    "--decision",
    "yes",
    "--command-id",
    "cmd-a",
  ];

  it("binds answer and permit exactly as observed; cannot accept auth/confirm override fields", async () => {
    const h = harness();
    for (const action of ["answer", "permit"]) {
      await h.run(["fix", action, ...args]);
      expect(h.client.call).toHaveBeenLastCalledWith("fix." + action, {
        taskId: "t",
        commandId: "cmd-a",
        expectedRevision: 3,
        requestId: "req-1",
        requestRevision: 1,
        intentHash: pending.intentHash,
        decision: true,
      });
    }
    await h.run(["fix", "start", "MX-1", "--review", "--command-id", "start-a"]);
    expect(h.client.call).toHaveBeenLastCalledWith("fix.start", {
      ticketKey: "MX-1",
      commandId: "start-a",
      reviewBeforeFetch: true,
    });
    await h.run(["fix", "cancel", "t", "--revision", "3", "--command-id", "cmd-c"]);
    expect(h.client.call).toHaveBeenLastCalledWith("fix.cancel", {
      taskId: "t",
      expectedRevision: 3,
      commandId: "cmd-c",
    });
    await expect(h.run(["fix", "answer", ...args, "--human"])).rejects.toThrow("Unknown option");
    await expect(h.run(["fix", "cancel", "t"])).rejects.toThrow("--revision");
    await expect(
      h.run(["fix", "answer", "t", "--revision", "3", "--decision", "maybe"]),
    ).rejects.toThrow("--decision");
    expect(h.client.call).toHaveBeenCalledTimes(4);
  });

  it("refreshes on a stale command; never resubmits using a new revision", async () => {
    const h = harness();
    h.client.call
      .mockRejectedValueOnce(Object.assign(new Error("race"), { code: "E_CONFLICT" }))
      .mockResolvedValueOnce({ ...view, revision: 5 });
    await expect(h.run(["fix", "answer", ...args])).rejects.toThrow("race");
    expect(h.client.call.mock.calls.map(([name]) => name)).toEqual(["fix.answer", "fix.snapshot"]);
    expect(JSON.parse(h.print.mock.calls[0][0])).toMatchObject({
      error: "E_CONFLICT",
      snapshot: { revision: 5 },
    });
  });

  it("after printing page one, a temporary read disconnect resumes at its committed cursor", async () => {
    vi.useFakeTimers();
    const h = harness();
    let dropped = false;
    h.client.call.mockImplementation(async (name, args) => {
      if (name === "fix.snapshot") return { ...view, phase: "interrupted", highWatermark: 2 };
      if (name !== "fix.events") throw new Error("No mutation from watcher");
      if (args.after === 1 && !dropped) {
        dropped = true;
        throw Object.assign(new Error("offline"), { code: "E_SERVER", detail: "host_unavailable" });
      }
      const seq = Number(args.after) + 1;
      return { events: [event(seq)], nextCursor: seq, highWatermark: 2 };
    });
    const p = h.run(["fix", "attach", "t", "--json", "--interval-ms", "1"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(await p).toBe(true);
    expect(
      h.client.call.mock.calls.filter(([n]) => n === "fix.events").map(([, v]) => v.after),
    ).toEqual([0, 1, 1]);
    expect(h.print.mock.calls.map(([line]) => JSON.parse(line).events.events[0].seq)).toEqual([
      1, 2,
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["E_NOT_FOUND", "E_PERMISSION", "E_SERVER", "E_VALIDATION"])(
    "never retries a service %s without a transient transport marker",
    async (code) => {
      const h = harness();
      h.client.call
        .mockResolvedValueOnce(view)
        .mockRejectedValueOnce(Object.assign(new Error("service refusal"), { code }));
      await expect(h.run(["fix", "attach", "t"])).rejects.toThrow("service refusal");
      expect(h.client.call).toHaveBeenCalledTimes(2);
    },
  );

  it("TTY shortcuts only send the displayed binding for an explicitly typed decision, detach alone is read-only", async () => {
    vi.useFakeTimers();
    const h = harness();
    let line: ((v: string) => void) | undefined;
    const close = vi.fn();
    h.options.attachKeys = (callback) => {
      line = callback;
      return close;
    };
    h.client.call.mockImplementation(async (name) =>
      name === "fix.snapshot"
        ? view
        : name === "fix.events"
          ? { events: [event(1)], nextCursor: 1, highWatermark: 1 }
          : { acceptedRevision: 4 },
    );
    const result = h.run(["fix", "attach", "t", "--interval-ms", "50"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.print.mock.calls.map(([s]) => s).join("\n")).toContain("Type: answer yes 3");
    for (const invalid of ["", "yes", "permit yes 3", "answer yes 2", "cancel", "cancel 2"])
      line!(invalid);
    expect(h.client.call).toHaveBeenCalledTimes(2);
    line!("answer yes 3");
    line!("answer yes 3");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.client.call.mock.calls.filter(([s]) => s === "fix.answer")).toHaveLength(1);
    expect(h.client.call.mock.calls.at(-1)?.[1]).toMatchObject({
      taskId: "t",
      expectedRevision: 3,
      requestId: "req-1",
      requestRevision: 1,
      intentHash: pending.intentHash,
      decision: true,
      commandId: expect.any(String),
    });
    line!("detach");
    expect(await result).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(h.client.call.mock.calls.map(([s]) => s)).not.toContain("fix.cancel");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("non-TTY attach displays pending metadata and report, never fabricates native confirmation", async () => {
    const h = harness();
    h.client.call
      .mockResolvedValueOnce({
        ...view,
        phase: "blocked",
        report: "blocked at native permission",
        pending: {
          ...pending,
          kind: "permission",
          humanOnly: true,
          canRespond: false,
          confirmation: "unavailable",
        },
      })
      .mockResolvedValueOnce({ events: [event(1)], nextCursor: 1, highWatermark: 1 });
    await h.run(["fix", "attach", "t"]);
    const printed = h.print.mock.calls.map(([line]) => line).join("\n");
    expect(printed).toContain("Read-only observation");
    expect(printed).toContain("Cannot respond from this entry");
    expect(printed).toContain("blocked at native permission");
    expect(h.client.call.mock.calls.map(([s]) => s)).toEqual(["fix.snapshot", "fix.events"]);
  });
});

it.each(["permit", "cancel"] as const)(
  "TTY %s requires its own offered revision and never claims human attestation",
  async (action) => {
    vi.useFakeTimers();
    const h = harness();
    let write: ((line: string) => void) | undefined;
    h.options.attachKeys = (callback) => {
      write = callback;
      return () => undefined;
    };
    const snapshot = {
      taskId: "t",
      ticketKey: "MX-1",
      revision: 7,
      highWatermark: 0,
      phase: "needs_permission",
      canCancel: true,
      pending: {
        requestId: "p",
        revision: 2,
        intentHash: "abc",
        kind: "permission",
        canRespond: true,
        humanOnly: true,
        confirmation: "owner-native",
        expiresAt: "2099-01-01T00:00:00Z",
        prompt: "Local owner must confirm",
      },
    };
    h.client.call.mockImplementation(async (name) =>
      name === "fix.snapshot"
        ? snapshot
        : name === "fix.events"
          ? { events: [], nextCursor: 0, highWatermark: 0 }
          : { acceptedRevision: 8 },
    );
    const attached = h.run(["fix", "attach", "t"]);
    await vi.advanceTimersByTimeAsync(0);
    write!(action === "permit" ? "permit no 6" : "cancel 6");
    expect(h.client.call).toHaveBeenCalledTimes(2);
    write!(action === "permit" ? "permit no 7" : "cancel 7");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.client.call.mock.calls.at(-1)!.slice(0, 2)).toEqual([
      "fix." + action,
      {
        taskId: "t",
        expectedRevision: 7,
        commandId: expect.any(String),
        ...(action === "permit"
          ? { requestId: "p", requestRevision: 2, intentHash: "abc", decision: false }
          : {}),
      },
    ]);
    write!("q");
    expect(await attached).toBe(true);
  },
);

describe("Jira fix M3 reviewed writes", () => {
  const digest = "a".repeat(64);
  const argv = [
    "fix",
    "write-execute",
    "fix-1",
    "--stage",
    "deliver",
    "--revision",
    "12",
    "--intent",
    digest,
    "--command-id",
    "my-write",
  ];
  it("plan and status are read-only; execution forwards only an explicitly supplied, exact binding", async () => {
    const h = harness();
    await h.run(["fix", "write-plan", "fix-1", "--stage", "repair"]);
    await h.run(["fix", "write-status", "fix-1"]);
    expect(h.client.call.mock.calls).toEqual([
      ["fix.writePlan", { taskId: "fix-1", stage: "repair" }],
      ["fix.writeStatus", { taskId: "fix-1" }],
    ]);
    await h.run(argv);
    expect(h.client.call).toHaveBeenLastCalledWith("fix.writeExecute", {
      taskId: "fix-1",
      stage: "deliver",
      expectedRevision: 12,
      intentHash: digest,
      commandId: "my-write",
    });
  });
  it.each([
    ["write-plan", "f", "--stage", "push"],
    ["write-plan", "f", "--stage", "repair", "--path", "/tmp/edit"],
    ["write-execute", "f", "--stage", "repair"],
    ["write-execute", "f", "--stage", "deliver", "--intent", "not-digest"],
    [
      "write-execute",
      "f",
      "--stage",
      "transition",
      "--revision",
      "0",
      "--intent",
      digest,
      "--command-id",
      "c",
    ],
    ["write-execute", "f", "--stage", "deliver", "--revision", "1", "--intent", digest],
    ["write-execute", "f", "--stage", "repair", "--confirm"],
    ["write-status", "f", "--force"],
    ["write-status", "f", "--interval-ms", "10"],
  ])(
    "rejects an incomplete plan binding, forbidden effects or forged confirmation before host access",
    async (...input) => {
      const h = harness();
      await expect(h.run(["fix", ...input])).rejects.toThrow();
      expect(h.client.call).not.toHaveBeenCalled();
    },
  );
  it.each(["E_CONFLICT", "E_GATE_REQUIRED"])(
    "reads receipts on %s without replanning or resending",
    async (code) => {
      const h = harness();
      h.client.call
        .mockRejectedValueOnce(Object.assign(new Error("stale or missing"), { code }))
        .mockResolvedValueOnce({ phase: "outcome_unknown" });
      await expect(h.run(argv)).rejects.toThrow("stale or missing");
      expect(h.client.call.mock.calls.map(([name]) => name)).toEqual([
        "fix.writeExecute",
        "fix.writeStatus",
      ]);
      expect(JSON.parse(h.print.mock.calls[0][0])).toEqual({
        error: code,
        status: { phase: "outcome_unknown" },
      });
    },
  );
  it("follow emits changed receipt snapshots and stops without any mutation on client detach", async () => {
    vi.useFakeTimers();
    const h = harness(),
      controller = new AbortController();
    h.options.signal = controller.signal;
    const initial = {
      schemaVersion: 1,
      taskId: "f",
      revision: 8,
      phase: "verified_local",
      receipts: [],
      blockers: [],
    };
    h.client.call
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(initial)
      .mockResolvedValue({ ...initial, revision: 9, phase: "outcome_unknown" });
    const stream = h.run(["fix", "write-status", "f", "--follow", "--interval-ms", "5"]);
    const ended = expect(stream).rejects.toThrow("detached");
    await vi.advanceTimersByTimeAsync(11);
    controller.abort(new Error("detached"));
    await ended;
    expect(h.print.mock.calls.map(([line]) => JSON.parse(line).revision)).toEqual([8, 9]);
    expect(h.client.call.mock.calls.every(([name]) => name === "fix.writeStatus")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
