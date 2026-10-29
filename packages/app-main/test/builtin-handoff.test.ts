import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_SPECS, type Analyzer } from "@jira/agent-runtime";
import { HandoffController } from "@jira/task-core";
import { AgentService } from "../src/agent-service";

const descriptors = BUILTIN_SPECS.map((spec) => spec.descriptor);
const caps = Object.fromEntries(descriptors.map((descriptor) => [descriptor.id, descriptor.handoff]));
const edges = descriptors.flatMap((descriptor) => descriptor.handoff.emits.map((target) => [descriptor.id, target] as const));

describe("builtin handoff declarations", () => {
  it("authorizes every emitted edge in both directions", () => {
    const controller = new HandoffController();
    expect(edges).toHaveLength(8);
    for (const [source, target] of edges) {
      expect(controller.request(source, target, caps, [source]), `${source} -> ${target}`).toMatchObject({
        accepted: true,
        chain: [source, target],
      });
    }
  });

  it.each(edges)("executes the declared %s -> %s handoff through AgentService", async (source, target) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "builtin-handoff-"));
    const calls: string[] = [];
    const analyzer: Analyzer = { analyze: async (agent, context) => {
      calls.push(agent.descriptor.id);
      if (agent.descriptor.id === target) {
        expect(context.history?.at(-1)?.note).toContain("handoff-evidence");
      }
      return {
        agentId: agent.descriptor.id,
        hypotheses: [], suspects: [], confidence: 0.8, evidenceRefs: ["summary"],
        ...(agent.descriptor.id === source ? {
          handoffRequest: { toAgentId: target, reason: "specialist evidence", payload: { summary: "handoff-evidence" } },
        } : {}),
      };
    } };
    try {
      const service = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), { analyzer });
      await expect(service.analyze({ taskId: "task", ticket: { key: "MX-HANDOFF", title: "handoff" }, evidence: { summary: "evidence" } }, [source]))
        .resolves.toEqual([expect.objectContaining({ agentId: target })]);
      expect(calls).toEqual([source, target]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("continues to reject undeclared edges, cycles and excessive chains", () => {
    const controller = new HandoffController();
    expect(controller.request("general", "crash", caps, ["general"]).accepted).toBe(false);
    expect(controller.request("crash", "network", caps, ["network", "crash"]).reason).toContain("循环");
    expect(controller.request("network", "business", caps, ["anr", "crash", "network"]).reason).toContain("超限");
  });
});
