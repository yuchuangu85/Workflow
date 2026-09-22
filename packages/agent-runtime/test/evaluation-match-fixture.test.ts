import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentRegistry } from "../src/registry";
import { createBuiltinAgents } from "../src/builtin/agents";

type Fixture = {
  samples: Array<{
    input: { evidence?: { keywords?: unknown } };
    labels: { agents?: unknown };
  }>;
};

describe("P2-10 match rules and evaluation fixtures", () => {
  it("routes every governed L1 sample through the production builtin match rules", () => {
    const file = path.resolve(process.cwd(), "../evaluation/fixtures/builtin/1.0.0/l1.json");
    const fixture = JSON.parse(readFileSync(file, "utf8")) as Fixture;
    const registry = new AgentRegistry();
    const analyzer = { analyze: async () => { throw new Error("fixture match test must not analyze"); } };
    for (const agent of createBuiltinAgents(analyzer)) registry.register(agent);

    for (const sample of fixture.samples) {
      const expected = Array.isArray(sample.labels.agents) ? sample.labels.agents[0] : undefined;
      const keywords = Array.isArray(sample.input.evidence?.keywords)
        ? sample.input.evidence.keywords.filter((value): value is string => typeof value === "string")
        : [];
      const matches = registry.match({ keywords });
      if (expected === "general") {
        expect(matches).toEqual([]);
      } else {
        expect(matches[0]?.agentId).toBe(expected);
      }
    }
  });
});
