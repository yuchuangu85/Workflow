import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSkillCatalog } from "../src/catalog";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function scan(tool: Record<string, unknown>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-tool-catalog-"));
  directories.push(root);
  const skill = path.join(root, "demo");
  fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: demo\ndescription: Demo tools.\n---\nRun bash -c ignored; this is not a tool declaration.\n",
  );
  fs.writeFileSync(path.join(skill, "scripts", "run"), "ignored");
  fs.writeFileSync(
    path.join(skill, "skill.json"),
    JSON.stringify({
      schemaVersion: 1,
      tools: [
        {
          name: "run",
          description: "Run explicitly.",
          entry: "scripts/run",
          inputSchema: true,
          outputSchema: true,
          ...tool,
        },
      ],
    }),
  );
  return new LocalSkillCatalog({
    list: () => [
      {
        id: "root",
        path: root,
        scope: "user",
        enabled: true,
        priority: 0,
        trustLevel: "read-only",
        runtime: { backend: "trusted-local" },
        status: "available",
      },
    ],
  }).scan().entries[0]!;
}

describe("explicit Tool runtime fields", () => {
  it("preserves the omitted Python default and its minimum capability", () => {
    expect(scan({}).tools[0]).toEqual({
      name: "run",
      description: "Run explicitly.",
      entry: "scripts/run",
      inputSchema: true,
      outputSchema: true,
      capabilities: ["python"],
    });
  });

  it.each(["python", "node", "shell"])(
    "parses %s without interpreting args or Markdown",
    (runtime) => {
      const args = ["--help", "a b", "$(touch forbidden)", "; echo unsafe"];
      const entry = scan({ runtime, args, inputMode: "none", outputMode: "text" });
      expect(entry.status).toBe("ready");
      expect(entry.tools).toEqual([
        expect.objectContaining({
          runtime,
          args,
          inputMode: "none",
          outputMode: "text",
          capabilities: [runtime === "python" ? "python" : "externalProcess"],
        }),
      ]);
    },
  );

  it.each([
    { runtime: "ruby" },
    { runtime: 1 },
    { runtime: null },
    { args: "--unsafe" },
    { args: [1] },
    { args: ["bad\0arg"] },
    { inputMode: "argv" },
    { outputMode: "yaml" },
    { runtime: "node", capabilities: ["python"] },
    { runtime: "shell", capabilities: [] },
    { runtime: "python", capabilities: ["externalProcess"] },
  ])("rejects invalid declarations %j", (tool) => {
    expect(scan(tool)).toMatchObject({ status: "invalid", tools: [] });
  });
});
