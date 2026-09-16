import { createHash } from "node:crypto";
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
  ClaudeAgentSdkRuntime,
  WorkflowGatewayHostPort,
  WorkflowGatewayServer,
  type AgentRuntimeEvent,
  type ClaudeAgentSdkAuth,
  type WorkflowGatewayRequestIdentity,
} from "../src";

const enabled = process.env.WORKFLOW_E2E_CLAUDE === "1";
const marker = "WORKFLOW_E2E_SOURCE_READ_OK";
const runId = "claude-provider-e2e";
const testTimeoutMs = 90_000;

interface WorkspaceEntry {
  path: string;
  mode: number;
  size: number;
  digest?: string;
}

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required when WORKFLOW_E2E_CLAUDE=1`);
  return value;
}

function makeReadOnlyWorkspace(): { root: string; snapshot: () => WorkspaceEntry[] } {
  const root = mkdtempSync(join(tmpdir(), "workflow-claude-provider-e2e-"));
  writeFileSync(join(root, "contract.txt"), `${marker}\n`, { mode: 0o444 });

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

  chmodSync(root, 0o555);
  cleanup.push(() => {
    chmodSync(root, 0o755);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, snapshot };
}

function makeIsolatedConfig(): string {
  const directory = mkdtempSync(join(tmpdir(), "workflow-claude-config-e2e-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function auth(): ClaudeAgentSdkAuth {
  const apiKey = required("WORKFLOW_E2E_CLAUDE_API_KEY");
  const baseUrl = process.env.WORKFLOW_E2E_CLAUDE_BASE_URL?.trim();
  return baseUrl ? { kind: "local-proxy", baseUrl, apiKey } : { kind: "api-key", apiKey };
}

describe.skipIf(!enabled)("ClaudeAgentSdkRuntime real-provider MCP acceptance", () => {
  it(
    "uses only the host-owned source.read route from a read-only isolated workspace",
    async () => {
      const providerAuth = auth();
      const apiKey = required("WORKFLOW_E2E_CLAUDE_API_KEY");
      const { root, snapshot } = makeReadOnlyWorkspace();
      const configDirectory = makeIsolatedConfig();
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
        identity: { gatewayId: "workflow", taskId: "claude-e2e-task", runId },
        hostPort,
        allowedTools: ["source.read"],
        timeoutMs: 10_000,
      });
      const gateway = await server.start();
      const runtime = new ClaudeAgentSdkRuntime({
        auth: providerAuth,
        configDirectory,
        ...(process.env.WORKFLOW_E2E_CLAUDE_MODEL
          ? { model: process.env.WORKFLOW_E2E_CLAUDE_MODEL }
          : {}),
        defaultTimeoutMs: testTimeoutMs,
      });
      cleanup.push(async () => {
        await runtime.cancel(runId);
        await server.stop();
      });

      const result = await runtime.execute({
        taskId: "claude-e2e-task",
        runId,
        agentId: "claude-e2e-agent",
        workingDirectory: root,
        sandboxMode: "read-only",
        workflowGateway: gateway,
        timeoutMs: testTimeoutMs,
        prompt: [
          "Acceptance check: call the MCP tool source.read exactly once with path contract.txt.",
          "Do not use shell, built-in file tools, network, or any other tool.",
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
          taskId: "claude-e2e-task",
          runId,
        }),
      });
      expect(result).toMatchObject({
        status: "completed",
        runId,
        metadata: { providerId: "claude-agent-sdk", sandboxMode: "read-only" },
      });
      expect(result.finalResponse).toContain(marker);
      expect(snapshot()).toEqual(before);
      expect(
        events.some(
          (event) =>
            event.type === "item" &&
            event.itemType === "mcp.tool.requested" &&
            event.summary.includes("source.read"),
        ),
      ).toBe(true);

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
