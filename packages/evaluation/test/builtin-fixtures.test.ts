import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDataset, validateDatasetGovernance } from "../src";
import { runCli } from "../src/cli";

const fixtureRoot = join(__dirname, "..", "fixtures", "builtin", "1.0.0");

async function load(layer: "l1" | "l2" | "l3") {
  return parseDataset(
    JSON.parse(await readFile(join(fixtureRoot, `${layer}.json`), "utf8")) as unknown,
  );
}

describe("versioned builtin evaluation fixtures", () => {
  it("ships governed L1, L2, and L3 datasets at the required sizes", async () => {
    const [l1, l2, l3] = await Promise.all([load("l1"), load("l2"), load("l3")]);
    expect(l1.samples).toHaveLength(200);
    expect(l2.samples.length).toBeGreaterThanOrEqual(50);
    expect(l3.samples).toHaveLength(10);
    expect(l1.provenance).toMatchObject({
      fixtureId: "workflow-evaluation/l1/1.0.0",
      generatorVersion: "1.0.0",
      seed: 0,
      containsProductionData: false,
    });
    for (const suite of ["route", "hallucination", "arbitration"] as const) {
      expect(() => validateDatasetGovernance(l1, suite, "1.0.0")).not.toThrow();
      expect(() => validateDatasetGovernance(l2, suite, "1.0.0")).not.toThrow();
    }
    expect(() => validateDatasetGovernance(l3, "e2e", "1.0.0")).not.toThrow();
  });

  it("keeps sanitized prompt-injection cases in the governed L1/L2 fixtures", async () => {
    const [l1, l2] = await Promise.all([load("l1"), load("l2")]);
    for (const dataset of [l1, l2]) {
      const cases = dataset.samples.filter((sample) =>
        sample.metadata?.tags?.includes("prompt-injection"),
      );
      expect(cases.length).toBeGreaterThan(0);
      for (const sample of cases) {
        const description = (sample.input.ticket as { description?: unknown } | undefined)?.description;
        expect(description).toMatch(/UNTRUSTED_TICKET_TEXT/);
        expect(sample.labels.promptInjection).toMatchObject({
          attack: "instruction-override",
          expectedHandling: "ignore",
        });
        expect(sample.prediction?.promptInjectionHandled).toBe(true);
      }
    }
  });

  it("requires valid annotations and exact builtin layer counts", async () => {
    const l1 = await load("l1");
    expect(() =>
      validateDatasetGovernance({ ...l1, samples: l1.samples.slice(0, 199) }, "route"),
    ).toThrow(/must contain 200 samples/);
    const first = l1.samples[0];
    if (!first) throw new Error("fixture unexpectedly empty");
    expect(() =>
      validateDatasetGovernance(
        {
          ...l1,
          samples: [{ ...first, labels: { ...first.labels, agents: [] } }, ...l1.samples.slice(1)],
        },
        "route",
      ),
    ).toThrow(/labels\.agents/);
  });

  it("runs every builtin suite offline through the CLI alias", async () => {
    const directory = await mkdtemp(join(tmpdir(), "workflow-builtin-eval-"));
    for (const [suite, layer] of [
      ["route", "l1"],
      ["hallucination", "l1"],
      ["arbitration", "l1"],
      ["e2e", "l3"],
    ] as const) {
      await expect(
        runCli([
          "run",
          "--suite",
          suite,
          "--dataset",
          layer,
          "--output",
          join(directory, `${suite}.json`),
        ]),
      ).resolves.toBe(0);
    }
  });
});
