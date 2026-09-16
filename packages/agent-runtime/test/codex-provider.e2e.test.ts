import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodexSdkRuntime,
  WorkflowGatewayHostPort,
  WorkflowGatewayServer,
  type AgentRuntimeEvent,
  type WorkflowGatewayRequestIdentity,
} from "../src";

const enabled = process.env.WORKFLOW_E2E_CODEX === "1";
const marker = "WORKFLOW_E2E_SOURCE_READ_OK";
const runId = "codex-provider-e2e";
const testTimeoutMs = 90_000;

interface WorkspaceEntry {
  path: string;
  mode: number;
  size: number;
  digest?: string;
}

type Cleanup = () => void | Promise<void>;

const cleanup: Cleanup[] = [];

async function settleCleanup(disposers: Cleanup[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const dispose of disposers.splice(0).reverse()) {
    try {
      await dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

function surfaceCleanupErrors(
  errors: unknown[],
  testFailed: boolean,
  report: (error: AggregateError) => void = (error) => console.error(error),
): void {
  if (errors.length === 0) return;
  const aggregate = new AggregateError(errors, "Codex provider E2E cleanup failed");
  if (testFailed) {
    report(aggregate);
    return;
  }
  throw aggregate;
}

afterEach(async ({ task }) => {
  const errors = await settleCleanup(cleanup);
  surfaceCleanupErrors(errors, task.result?.state === "fail");
});

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required when WORKFLOW_E2E_CODEX=1`);
  return value;
}

function setTreeWritable(root: string, writable: boolean): void {
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const absolute = join(directory, name);
      const stats = statSync(absolute);
      if (stats.isDirectory()) {
        if (writable) chmodSync(absolute, 0o755);
        visit(absolute);
        if (!writable) chmodSync(absolute, 0o555);
      } else {
        chmodSync(absolute, writable ? 0o644 : 0o444);
      }
    }
  };
  if (writable) chmodSync(root, 0o755);
  visit(root);
  if (!writable) chmodSync(root, 0o555);
}

function makeReadOnlyWorkspace(): { root: string; snapshot: () => WorkspaceEntry[] } {
  const root = mkdtempSync(join(tmpdir(), "workflow-codex-provider-e2e-"));
  cleanup.push(() => {
    setTreeWritable(root, true);
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, "contract.txt"), `${marker}\n`, { mode: 0o444 });
  execFileSync("git", ["init", "--quiet", root], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    stdio: "ignore",
  });

  const snapshot = (): WorkspaceEntry[] => {
    const entries: WorkspaceEntry[] = [];
    const visit = (directory: string): void => {
      for (const name of readdirSync(directory).sort()) {
        const absolute = join(directory, name);
        const stats = statSync(absolute);
        const path = relative(root, absolute);
        if (stats.isDirectory()) {
          entries.push({ path: `${path}/`, mode: stats.mode & 0o777, size: stats.size });
          visit(absolute);
        } else {
          entries.push({
            path,
            mode: stats.mode & 0o777,
            size: stats.size,
            digest: createHash("sha256").update(readFileSync(absolute)).digest("hex"),
          });
        }
      }
    };
    visit(root);
    return entries;
  };

  setTreeWritable(root, false);
  return { root, snapshot };
}

function makeIsolatedHome(): string {
  const home = mkdtempSync(join(tmpdir(), "workflow-codex-home-e2e-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

describe("Codex provider E2E cleanup", () => {
  it("settles every cleanup attempt without replacing an existing test failure", async () => {
    const calls: string[] = [];
    const disposers: Cleanup[] = [
      () => calls.push("first"),
      () => {
        calls.push("failing");
        throw new Error("injected cleanup failure");
      },
      async () => {
        calls.push("last");
      },
    ];

    const errors = await settleCleanup(disposers);

    expect(calls).toEqual(["last", "failing", "first"]);
    expect(errors).toEqual([expect.objectContaining({ message: "injected cleanup failure" })]);
    const reported: AggregateError[] = [];
    expect(() => surfaceCleanupErrors(errors, true, (error) => reported.push(error))).not.toThrow();
    expect(reported).toHaveLength(1);
    expect(() => surfaceCleanupErrors(errors, false)).toThrow("Codex provider E2E cleanup failed");
  });
});

describe.skipIf(!enabled)("CodexSdkRuntime real-provider MCP acceptance", () => {
  it(
    "invokes the host-owned source.read route from a read-only isolated workspace",
    async () => {
      const apiKey = required("WORKFLOW_E2E_CODEX_API_KEY");
      const { root, snapshot } = makeReadOnlyWorkspace();
      const isolatedHome = makeIsolatedHome();
      const before = snapshot();
      const calls: Array<{
        input: Record<string, unknown>;
        identity: WorkflowGatewayRequestIdentity;
      }> = [];
      const events: AgentRuntimeEvent[] = [];
      const hostPort = new WorkflowGatewayHostPort();
      hostPort.register(
        {
          name: "source.read",
          kind: "source",
          description: "Read the deterministic provider E2E fixture",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string", const: "contract.txt" } },
            required: ["path"],
            additionalProperties: false,
          },
          capabilities: ["read"],
        },
        (input, context) => {
          calls.push({ input, identity: context.identity });
          return { marker, text: readFileSync(join(root, "contract.txt"), "utf8").trim() };
        },
      );
      const server = new WorkflowGatewayServer({
        identity: { gatewayId: "workflow", taskId: "codex-e2e-task", runId },
        hostPort,
        allowedTools: ["source.read"],
        timeoutMs: 10_000,
      });
      cleanup.push(() => server.stop());
      const gateway = await server.start();
      const runtime = new CodexSdkRuntime({
        apiKey,
        ...(process.env.WORKFLOW_E2E_CODEX_BASE_URL
          ? { baseUrl: process.env.WORKFLOW_E2E_CODEX_BASE_URL }
          : {}),
        config: {
          ...(process.env.WORKFLOW_E2E_CODEX_MODEL
            ? { model: process.env.WORKFLOW_E2E_CODEX_MODEL }
            : {}),
        },
        env: {
          HOME: isolatedHome,
          CODEX_HOME: isolatedHome,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          TMPDIR: isolatedHome,
        },
        defaultTimeoutMs: testTimeoutMs,
        resolveCliVersion: () => "isolated-e2e",
      });
      cleanup.push(() => runtime.cancel(runId));

      const result = await runtime.execute({
        taskId: "codex-e2e-task",
        runId,
        agentId: "codex-e2e-agent",
        workingDirectory: root,
        sandboxMode: "read-only",
        workflowGateway: gateway,
        timeoutMs: testTimeoutMs,
        prompt: [
          "Acceptance check: call the MCP tool source.read with path contract.txt.",
          `After the tool returns, reply with only its marker ${marker}.`,
        ].join(" "),
        onEvent: (event) => {
          events.push(event);
        },
      });

      expect(gateway.allowedTools).toEqual(["source.read"]);
      expect(hostPort.definitions(new Set(gateway.allowedTools))).toEqual([
        expect.objectContaining({ name: "source.read", capabilities: ["read"] }),
      ]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        input: { path: "contract.txt" },
        identity: expect.objectContaining({
          gatewayId: "workflow",
          taskId: "codex-e2e-task",
          runId,
        }),
      });
      expect(result).toMatchObject({
        status: "completed",
        runId,
        metadata: { providerId: "codex-local", sandboxMode: "read-only" },
      });
      expect(result.finalResponse).toContain(marker);
      expect(snapshot()).toEqual(before);

      const redactedEvidence = {
        providerId: result.metadata?.providerId,
        status: result.status,
        threadIssued: Boolean(result.threadId),
        route: "source.read",
        routeCalls: calls.length,
        sandboxMode: result.metadata?.sandboxMode,
        workspaceUnchanged: true,
        eventTypes: events.map((event) => event.type),
      };
      const serialized = JSON.stringify({ result, events, redactedEvidence });
      expect(serialized).not.toContain(apiKey);
      expect(serialized).not.toContain(gateway.env?.WORKFLOW_GATEWAY_TOKEN);
      console.info(`[agent-provider-e2e] ${JSON.stringify(redactedEvidence)}`);
    },
    testTimeoutMs + 15_000,
  );
});
