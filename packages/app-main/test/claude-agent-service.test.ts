import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentService } from "../src/agent-service";

const manifest = {
  agentManifest: 1 as const,
  id: "claude-review",
  name: "Claude Review",
  version: "1.0.0",
  category: ["anr"],
  description: "Claude read-only review",
  match: { anyOf: [{ field: "keyword" as const, in: ["ANR"] }] },
  prompt: "检查 ANR 根因并给出证据。",
  runtime: { provider: "claude-agent-sdk", mode: "read-only" as const },
};

describe("AgentService Claude Agent SDK integration", () => {
  it("registers the Claude provider but fails closed until a host-selected credential is configured", async () => {
    const root = mkdtempSync(join(tmpdir(), "mx-claude-agent-service-"));
    const agents = new AgentService(join(root, "agents"), join(root, "state.json"));
    agents.save(manifest);

    const [analysis] = await agents.analyze(
      {
        taskId: "task-claude-auth",
        ticket: { key: "MX-CLAUDE-1", title: "ANR" },
        evidence: { summary: "main thread blocked", keywords: ["ANR"] },
      },
      [manifest.id],
    );

    expect(analysis).toMatchObject({
      agentId: manifest.id,
      runtime: {
        providerId: "claude-agent-sdk",
        status: "failed",
      },
    });
    expect(analysis.evidenceRefs).toContain("runtime:E_CLAUDE_AUTH_REQUIRED");
  });
});
