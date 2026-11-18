import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuditWriter, openDatabase, type Db } from "@jira/core-storage";
import { MAX_IPC_PAYLOAD_BYTES, MAX_IPC_RESPONSE_BYTES, TypedError } from "@jira/shared-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_GRANTS,
  EXTERNAL_OPERATIONS,
  ExternalOperationRegistry,
  parseExternalGrants,
  type ExternalGrant,
} from "../src/external-operations";

const databases: Db[] = [];
const homes: string[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function auditFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "external-operations-test-"));
  homes.push(home);
  const db = openDatabase(path.join(home, "storage.db"));
  databases.push(db);
  const audit = new AuditWriter(db);
  const registry = new ExternalOperationRegistry();
  registry.setAudit(audit);
  return { registry, audit };
}

describe("external operation grants and catalog", () => {
  it("keeps Jira fix decisions revision-bound and separates read, control and approve", async () => {
    const registry = new ExternalOperationRegistry();
    const handler = vi.fn(() => ({}));
    for (const name of ["fix.snapshot", "fix.answer", "fix.permit", "fix.cancel"])
      registry.handle(name, handler);
    expect(registry.list(["read"]).map(tool => tool.name)).toEqual(["fix.snapshot"]);
    const command = { taskId: "fix-1", expectedRevision: 3, commandId: "client-1" };
    const answer = { ...command, requestId: "input-1", requestRevision: 1, intentHash: "a".repeat(64), decision: true };
    await expect(registry.call("fix.permit", answer, "cli", ["read", "control"])).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(registry.call("fix.answer", answer, "desktop", ["read", "approve"])).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(registry.call("fix.cancel", command, "mcp", ["read"])).rejects.toMatchObject({ code: "E_PERMISSION" });
    for (const payload of [{ ...answer, human: true }, { ...answer, intentHash: "unbound" }, { ...answer, expectedRevision: 0 }])
      await expect(registry.call("fix.permit", payload, "cli", ["read", "approve"])).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(handler).not.toHaveBeenCalled();
    await registry.call("fix.answer", answer, "cli", ["read", "control"]);
    expect(handler).toHaveBeenCalledExactlyOnceWith(undefined, answer);
  });

  it("publishes strict AgentPort schemas with separate ordinary-input and permission grants", async () => {
    const registry = new ExternalOperationRegistry();
    const grants: Record<string, ExternalGrant> = {
      "agentRun.catalog": "read", "agentRun.list": "read", "agentRun.get": "read",
      "agentRun.events": "read", "agentRun.interactions": "read", "agentRun.readArtifact": "read",
      "agentRun.start": "control", "agentRun.cancel": "control", "agentRun.provideInput": "control",
      "agentRun.respondPermission": "approve",
    };
    for (const [name, grant] of Object.entries(grants)) {
      const operation = EXTERNAL_OPERATIONS.find((candidate) => candidate.name === name)!;
      expect(operation.grant).toBe(grant);
      expect(operation.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      registry.handle(name, () => ({}));
    }
    expect(registry.list(["read"]).filter((operation) => operation.name.startsWith("agentRun.")).map((operation) => operation.name).sort())
      .toEqual(Object.keys(grants).filter((name) => grants[name] === "read").sort());
    const reply = { agentRunId: "run", commandId: "command", requestId: "request", revision: 1, value: true };
    await expect(registry.call("agentRun.respondPermission", reply, "mcp", ["read", "control"])).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(registry.call("agentRun.provideInput", reply, "cli", ["read", "approve"])).rejects.toMatchObject({ code: "E_PERMISSION" });
  });

  it("defaults to read, normalizes explicit grants, and never invents model authority", () => {
    expect(parseExternalGrants()).toEqual(["read"]);
    expect(parseExternalGrants([])).toEqual(["read"]);
    expect(parseExternalGrants(" control, approve,control ")).toEqual([
      "read",
      "control",
      "approve",
    ]);
    expect(parseExternalGrants(["automatic", "read", "automatic"])).toEqual(["read", "automatic"]);
    expect(EXTERNAL_GRANTS).not.toContain("model");
    expect(new Set(EXTERNAL_OPERATIONS.map((op) => op.name)).size).toBe(EXTERNAL_OPERATIONS.length);
    for (const operation of EXTERNAL_OPERATIONS) {
      expect(EXTERNAL_GRANTS).toContain(operation.grant);
      expect(operation.annotations?.readOnlyHint).toBe(operation.grant === "read");
    }
  });

  it.each(["model", "admin", "read,model", "", ["control", "model"]])(
    "rejects unknown caller grants: %j",
    (grants) => {
      expect(() => parseExternalGrants(grants)).toThrowError(
        expect.objectContaining({ code: "E_VALIDATION" }),
      );
    },
  );

  it("registers raw handlers but lists and calls only registered, granted catalog operations", async () => {
    const registry = new ExternalOperationRegistry();
    const hidden = vi.fn(() => "private");
    const get = vi.fn(() => ({ taskId: "task-1" }));
    registry.handle("internal.secret", hidden);
    registry.handle("task.get", get);
    registry.handle("task.create", () => ({ taskId: "created" }));
    expect(registry.list(["read"]).map((tool) => tool.name)).toEqual(["task.get"]);
    expect(registry.list(["control"]).map((tool) => tool.name)).toEqual(["task.create"]);
    expect(registry.list([])).toEqual([]);
    expect(registry.list(EXTERNAL_GRANTS).map((tool) => tool.name)).toEqual([
      "task.get",
      "task.create",
    ]);
    expect(registry.list(["read"])[0]).toMatchObject({
      name: "task.get",
      inputSchema: { type: "object", required: ["taskId"] },
      annotations: { readOnlyHint: true },
    });
    expect(registry.list(["read"])[0]).not.toHaveProperty("grant");
    for (const name of ["internal.secret", "external.list", "task.records", "model.call"]) {
      await expect(registry.call(name, {}, "cli", EXTERNAL_GRANTS)).rejects.toMatchObject({
        code: "E_CHANNEL_UNKNOWN",
      });
    }
    expect(hidden).not.toHaveBeenCalled();
    expect(() => registry.handle("task.get", () => "replacement")).toThrow("Duplicate handler");
    const input = { taskId: "task-1" };
    await expect(registry.call("task.get", input, "cli", ["read"])).resolves.toEqual(input);
    expect(get).toHaveBeenCalledExactlyOnceWith(undefined, input);
  });

  it.each([
    ["task.list", {}],
    ["task.get", { taskId: "task-1" }],
    ["task.records", { taskId: "task-1" }],
    ["task.timeline.get", { taskId: "task-1", afterId: 0, limit: 500 }],
    ["task.queueCounts", {}],
    ["task.queueSnapshot", {}],
    ["ticket.get", { key: "TEST-1" }],
    ["ticket.searchLocal", { query: "test", page: 0, pageSize: 200 }],
    ["ticket.searchJira", { jql: "project = TEST", startAt: 0, maxResults: 100 }],
    ["repo.list", {}],
    ["config.get", { scope: "user" }],
    ["vault.list", {}],
    ["mcp.list", {}],
    ["scheduler.status", {}],
  ] as Array<[string, Record<string, unknown>]>)(
    "allows standard read-only operation %s",
    async (name, input) => {
      const registry = new ExternalOperationRegistry();
      const handler = vi.fn(() => ({ fixture: name }));
      registry.handle(name, handler);
      expect(registry.list(parseExternalGrants()).map((tool) => tool.name)).toEqual([name]);
      await expect(registry.call(name, input, "mcp", parseExternalGrants())).resolves.toEqual({
        fixture: name,
      });
      expect(handler).toHaveBeenCalledExactlyOnceWith(undefined, input);
    },
  );
});

describe("external operation authority and schema boundary", () => {
  it("requires control for task creation and an additional automatic grant for automatic execution", async () => {
    const registry = new ExternalOperationRegistry();
    const handler = vi.fn(() => ({ taskId: "task-1" }));
    registry.handle("task.create", handler);
    const automatic = {
      key: "TEST-1",
      execution: { mode: "automatic", repositoryId: "fixture", allowPush: false },
    };
    await expect(
      registry.call("task.create", automatic, "cli", ["read", "control"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(
      registry.call("task.create", automatic, "cli", ["read", "automatic"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(
      registry.call("task.create", { key: "TEST-1" }, "mcp", ["read"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(handler).not.toHaveBeenCalled();
    for (const input of [{ key: "TEST-1" }, { key: "TEST-1", execution: { mode: "manual" } }]) {
      await expect(
        registry.call("task.create", input, "cli", ["read", "control"]),
      ).resolves.toEqual({ taskId: "task-1" });
    }
    await registry.call("task.create", automatic, "cli", ["read", "control", "automatic"]);
    expect(handler).toHaveBeenLastCalledWith(undefined, automatic);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("requires approve independently of control and forwards the exact approval ID", async () => {
    const registry = new ExternalOperationRegistry();
    const handler = vi.fn(() => ({ accepted: true }));
    registry.handle("task.approve", handler);
    const input = {
      taskId: "task-1",
      approvalId: "approval-1",
      decision: "approve",
      payload: { confirmed: true },
    };
    await expect(
      registry.call("task.approve", input, "cli", ["read", "control", "automatic"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(handler).not.toHaveBeenCalled();
    await expect(registry.call("task.approve", input, "cli", ["read", "approve"])).resolves.toEqual(
      { accepted: true },
    );
    expect(handler).toHaveBeenCalledExactlyOnceWith(undefined, input);
  });

  it.each([
    ["task.create", { key: "TEST-1", actor: "human" }],
    ["task.get", { taskId: "task-1", actor: "cli" }],
    [
      "task.approve",
      { taskId: "task-1", approvalId: "approval-1", decision: "approve", actor: "human" },
    ],
    ["task.create", { key: "TEST-1", grants: ["control", "automatic"] }],
    ["task.create", {}],
    ["task.create", { key: "" }],
    ["task.create", { key: "TEST-1", execution: "automatic" }],
    ["task.get", { taskId: 1 }],
    ["task.queue", { keys: [] }],
    ["task.queue", { keys: Array.from({ length: 101 }, () => "TEST-1") }],
    ["task.approve", { taskId: "task-1", decision: "approve" }],
    ["task.approve", { taskId: "task-1", approvalId: "approval-1", decision: "yes" }],
    ["task.timeline.get", { taskId: "task-1", limit: 501 }],
    ["task.timeline.get", { taskId: "task-1", afterId: -1 }],
    ["config.get", { scope: "system" }],
  ] as Array<[string, Record<string, unknown>]>)(
    "rejects invalid or authority-injecting %s input: %j",
    async (name, input) => {
      const registry = new ExternalOperationRegistry();
      const handler = vi.fn(() => ({}));
      registry.handle(name, handler);
      await expect(registry.call(name, input, "mcp", EXTERNAL_GRANTS)).rejects.toMatchObject({
        code: "E_VALIDATION",
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it("bounds payloads before dispatch and results before returning them", async () => {
    const registry = new ExternalOperationRegistry();
    const handler = vi.fn(() => "x".repeat(MAX_IPC_RESPONSE_BYTES));
    registry.handle("ticket.searchLocal", handler);
    await expect(
      registry.call("ticket.searchLocal", { query: "x".repeat(MAX_IPC_PAYLOAD_BYTES) }, "cli", [
        "read",
      ]),
    ).rejects.toMatchObject({ code: "E_PAYLOAD_TOO_LARGE" });
    expect(handler).not.toHaveBeenCalled();
    await expect(registry.call("ticket.searchLocal", {}, "cli", ["read"])).rejects.toMatchObject({
      code: "E_PAYLOAD_TOO_LARGE",
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

const sdkProvider = { id: "sdk-profile", name: "SDK profile", runtime: "codex-sdk", enabled: true };
const applicationSkillOperations: Array<[string, ExternalGrant, Record<string, unknown>]> = [
  ["applicationSkill.list", "read", {}],
  ["applicationSkill.listProviders", "read", {}],
  ["applicationSkill.saveProvider", "configure", sdkProvider],
  ["applicationSkill.import", "configure", { path: "/skills/package", name: "package" }],
  [
    "applicationSkill.invoke",
    "control",
    { skillId: "skill-1", input: null, commandId: "cmd-1", profileId: "sdk-profile" },
  ],
  [
    "applicationSkill.runTool",
    "control",
    {
      skillId: "skill-1",
      toolName: "convert",
      input: { value: 3 },
      commandId: "cmd-2",
    },
  ],
  ["applicationSkill.listRuns", "read", {}],
  ["applicationSkill.getRun", "read", { id: "run-1" }],
  ["applicationSkill.runEvents", "read", { id: "run-1", afterSequence: 0 }],
  ["applicationSkill.cancelRun", "control", { id: "run-1" }],
];

describe("application Skill external operation contracts", () => {
  it.each(applicationSkillOperations)(
    "%s requires only its independent %s grant and forwards the exact payload",
    async (name, requiredGrant, payload) => {
      const registry = new ExternalOperationRegistry();
      const result = { fixture: name };
      const handler = vi.fn(() => result);
      registry.handle(name, handler);
      expect(EXTERNAL_OPERATIONS.find((operation) => operation.name === name)).toMatchObject({
        grant: requiredGrant,
        inputSchema: { additionalProperties: false },
      });
      for (const actor of ["cli", "mcp"] as const) {
        for (const grant of EXTERNAL_GRANTS) {
          if (grant === requiredGrant) {
            expect(registry.list([grant]).map((tool) => tool.name)).toEqual([name]);
            await expect(registry.call(name, payload, actor, [grant])).resolves.toEqual(result);
          } else {
            expect(registry.list([grant])).toEqual([]);
            await expect(registry.call(name, payload, actor, [grant])).rejects.toMatchObject({
              code: "E_PERMISSION",
            });
          }
        }
      }
      expect(handler).toHaveBeenCalledTimes(2);
      expect(handler).toHaveBeenCalledWith(undefined, payload);
    },
  );

  it.each(applicationSkillOperations)(
    "%s rejects unknown authority fields",
    async (name, grant, payload) => {
      const registry = new ExternalOperationRegistry();
      const handler = vi.fn(() => ({}));
      registry.handle(name, handler);
      for (const field of [
        "actor",
        "source",
        "grants",
        "capabilities",
        "taskId",
        "runtime",
        "unexpected",
      ]) {
        await expect(
          registry.call(name, { ...payload, [field]: "injected" }, "mcp", [grant]),
        ).rejects.toMatchObject({ code: "E_VALIDATION" });
      }
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["applicationSkill.import", {}],
    ["applicationSkill.import", { path: " " }],
    ["applicationSkill.import", { path: "/skills", name: "" }],
    ["applicationSkill.invoke", { skillId: "s", commandId: "c" }],
    ["applicationSkill.invoke", { skillId: "s", input: {} }],
    ["applicationSkill.invoke", { skillId: " ", input: {}, commandId: "c" }],
    ["applicationSkill.invoke", { skillId: "s", input: {}, commandId: "" }],
    ["applicationSkill.invoke", { skillId: "s", input: {}, commandId: "x".repeat(257) }],
    ["applicationSkill.invoke", { skillId: "s", input: {}, commandId: "c", profileId: "" }],
    ["applicationSkill.invoke", { skillId: "s", input: {}, commandId: "c", profileId: " " }],
    ["applicationSkill.invoke", { skillId: "s", input: {}, commandId: "c", profileId: 1 }],
    ["applicationSkill.invoke", { skillId: "s", input: {}, commandId: "c", profileId: null }],
    [
      "applicationSkill.invoke",
      { skillId: "s", input: {}, commandId: "c", profileId: "x".repeat(257) },
    ],
    ["applicationSkill.invoke", { skillId: "s", input: {}, commandId: "c", profileRevision: 10 }],
    [
      "applicationSkill.invoke",
      { skillId: "s", input: {}, commandId: "c", profileHash: "caller-hash" },
    ],
    ["applicationSkill.listProviders", { profileId: "sdk-profile" }],
    ["applicationSkill.runTool", { skillId: "s", input: {}, commandId: "c" }],
    ["applicationSkill.runTool", { skillId: "s", toolName: 3, input: {}, commandId: "c" }],
    [
      "applicationSkill.runTool",
      { skillId: "s", toolName: "convert", input: {}, commandId: "c", profileId: "sdk-profile" },
    ],
    ["applicationSkill.getRun", {}],
    ["applicationSkill.getRun", { id: [] }],
    ["applicationSkill.cancelRun", { id: "" }],
    ["applicationSkill.runEvents", { id: "r", afterSequence: -1 }],
    ["applicationSkill.runEvents", { id: "r", afterSequence: 1.5 }],
    ["applicationSkill.runEvents", { id: "r", afterSequence: "1" }],
    ["applicationSkill.runEvents", { id: "r", afterSequence: Number.MAX_SAFE_INTEGER + 1 }],
  ] as Array<[string, Record<string, unknown>]>)(
    "rejects invalid %s payload: %j",
    async (name, payload) => {
      const registry = new ExternalOperationRegistry();
      const handler = vi.fn(() => ({}));
      registry.handle(name, handler);
      await expect(registry.call(name, payload, "cli", EXTERNAL_GRANTS)).rejects.toMatchObject({
        code: "E_VALIDATION",
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it.each([null, false, 0, "instruction", [1, 2], { grants: ["configure"], commandId: "nested" }])(
    "preserves arbitrary JSON Skill input without promoting it to authority: %j",
    async (input) => {
      const registry = new ExternalOperationRegistry();
      const handler = vi.fn(() => ({ id: "run-1" }));
      registry.handle("applicationSkill.invoke", handler);
      const payload = { skillId: "skill-1", commandId: "caller-command", input };
      await registry.call("applicationSkill.invoke", payload, "cli", ["control"]);
      expect(handler).toHaveBeenCalledExactlyOnceWith(undefined, payload);
    },
  );

  it.each([
    "applicationSkill.grantTrust",
    "applicationSkill.revokeTrust",
    "applicationSkill.prepareEnvironment",
  ])("does not grant %s authority with Skill execution control", async (name) => {
    const registry = new ExternalOperationRegistry();
    const handler = vi.fn(() => ({}));
    registry.handle(name, handler);
    expect(registry.list(["read", "control"])).toEqual([]);
    await expect(
      registry.call(name, { grants: ["configure"] }, "cli", ["read", "control"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("application Skill provider configuration boundary", () => {
  it.each(["id", "name", "runtime", "enabled"])("requires the explicit %s field", async (field) => {
    const registry = new ExternalOperationRegistry();
    const handler = vi.fn(() => sdkProvider);
    registry.handle("applicationSkill.saveProvider", handler);
    const payload = Object.fromEntries(
      Object.entries(sdkProvider).filter(([key]) => key !== field),
    );
    await expect(
      registry.call("applicationSkill.saveProvider", payload, "cli", ["configure"]),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { enabled: false, runtime: "claude-agent-sdk" },
    {
      model: "model",
      endpoint: "https://api.example.invalid/v1",
      credentialRef: "vault://sdk.existing-key",
    },
    { apiKey: "fixture-secret" },
  ])("accepts schema-conforming SDK configuration: %j", async (optional) => {
    const registry = new ExternalOperationRegistry();
    const handler = vi.fn(() => sdkProvider);
    registry.handle("applicationSkill.saveProvider", handler);
    const payload = { ...sdkProvider, ...optional };
    await expect(
      registry.call("applicationSkill.saveProvider", payload, "mcp", ["configure"]),
    ).resolves.toEqual(sdkProvider);
    expect(handler).toHaveBeenCalledExactlyOnceWith(undefined, payload);
  });

  it.each([
    { id: "" },
    { name: " " },
    { runtime: "in-process" },
    { runtime: "none" },
    { enabled: "true" },
    { enabled: 1 },
    { model: "" },
    { endpoint: null },
    { credentialRef: "plaintext" },
    { credentialRef: "vault://" },
    { apiKey: " " },
    { apiKey: null },
    { apiKey: "fixture-secret", credentialRef: "vault://existing-key" },
    { credentialRef: "vault://existing-key", apiKey: "" },
    { grants: ["configure"] },
    { profileRevision: 9 },
    { profileConfigHash: "caller-hash" },
    { source: "native-config" },
    { args: ["--unsafe"] },
  ])("rejects invalid configuration or credential ambiguity: %j", async (invalid) => {
    const registry = new ExternalOperationRegistry();
    const handler = vi.fn(() => sdkProvider);
    registry.handle("applicationSkill.saveProvider", handler);
    await expect(
      registry.call("applicationSkill.saveProvider", { ...sdkProvider, ...invalid }, "cli", [
        "configure",
      ]),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("never persists API keys in the external-operation audit or returns request data", async () => {
    const { registry, audit } = auditFixture();
    const secret = "provider-configuration-secret-never-audited";
    registry.handle("applicationSkill.saveProvider", () => sdkProvider);
    await expect(
      registry.call("applicationSkill.saveProvider", { ...sdkProvider, apiKey: secret }, "cli", [
        "configure",
      ]),
    ).resolves.toEqual(sdkProvider);
    const records = audit.query({});
    expect(records).toHaveLength(2);
    expect(JSON.stringify(records)).not.toContain(secret);
    expect(records.map((row) => JSON.parse(row.payload))).toEqual([
      { operation: "applicationSkill.saveProvider" },
      { operation: "applicationSkill.saveProvider" },
    ]);
  });
});

describe("external operation durable audit boundary", () => {
  it.each(["cli", "mcp"] as const)(
    "records requested/completed operations for %s without persisting input",
    async (actor) => {
      const { registry, audit } = auditFixture();
      registry.handle("task.get", async () => ({ taskId: "task-1" }));
      await registry.call("task.get", { taskId: "task-1" }, actor, ["read"]);
      const rows = audit.query({}).reverse();
      expect(rows.map((row) => [row.actor, row.action, JSON.parse(row.payload)])).toEqual([
        [actor, "external.operation.requested", { operation: "task.get", targetTaskId: "task-1" }],
        [actor, "external.operation.completed", { operation: "task.get", targetTaskId: "task-1" }],
      ]);
      expect(audit.query({ taskId: "task-1" })).toEqual([]);
    },
  );

  it("records typed handler failures, preserves their error, and does not audit rejected admission", async () => {
    const { registry, audit } = auditFixture();
    const failure = new TypedError("E_TASK_STATE", "fixture is not actionable");
    const handler = vi.fn(async () => {
      throw failure;
    });
    registry.handle("task.approve", handler);
    const input = { taskId: "task-1", approvalId: "approval-1", decision: "approve" };
    await expect(
      registry.call("task.approve", input, "cli", ["read", "control"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(
      registry.call("task.approve", { ...input, actor: "human" }, "cli", ["approve"]),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(audit.query({})).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
    await expect(registry.call("task.approve", input, "cli", ["approve"])).rejects.toBe(failure);
    expect(
      audit
        .query({ taskId: "task-1" })
        .reverse()
        .map((row) => [row.actor, row.action, JSON.parse(row.payload)]),
    ).toEqual([
      ["cli", "external.operation.requested", { operation: "task.approve" }],
      ["cli", "external.operation.failed", { operation: "task.approve", code: "E_TASK_STATE" }],
    ]);
  });
});
