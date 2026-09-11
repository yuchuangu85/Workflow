import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileVault, ProviderProfileStore, SkillRootStore } from "@mx/core-config";
import { AgentService } from "../src/agent-service";
import { createConfiguredAgentToolLoop } from "../src/configured-agent-tool-loop";
import { LocalSkillRootProvider } from "../src/agent-skill-catalog";

const manifest = {
  agentManifest: 1 as const,
  id: "provider-backed",
  name: "Provider-backed Agent",
  version: "1.0.0",
  category: ["business"],
  description: "Analyze with a provider-owned Tool Loop.",
  match: { anyOf: [{ field: "keyword" as const, in: ["tool loop"] }] },
  parallelizable: true,
  handoff: { accepts: [], emits: [] },
  prompt: "Use the host Application Skill tools when needed.",
};

let server: http.Server;
let base = "";
const received: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      received.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      if (received.length === 1) {
        res.end(
          JSON.stringify({
            model: "mock-tool-agent",
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: "Read available skills.",
                  tool_calls: [
                    {
                      id: "catalog-1",
                      type: "function",
                      function: { name: "list_skills", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          model: "mock-tool-agent",
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  agentId: "provider-backed",
                  hypotheses: [],
                  suspects: [],
                  confidence: 0.88,
                  evidenceRefs: ["catalog"],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

describe("configured Agent Tool Loop", () => {
  it("injects a real LlmClient provider and exposes a selection-scoped Application Skill script Tool", async () => {
    received.length = 0;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configured-agent-tool-loop-"));
    const root = path.join(directory, "skills");
    const skill = path.join(root, "log-analysis");
    const configFile = path.join(directory, "config.json");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "SKILL.md"),
      "---\nname: log-analysis\ndescription: Analyze tool loop logs safely.\n---\n\nRead only.\n",
    );
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        llm: {
          default: "mock",
          providers: [
            {
              id: "mock",
              kind: "api",
              protocol: "openai-compatible",
              baseUrl: base + "/v1",
              model: "mock-tool-agent",
            },
          ],
        },
        skills: {
          roots: [
            {
              id: "workspace",
              path: root,
              scope: "workspace",
              enabled: true,
              priority: 10,
              trustLevel: "read-only",
              runtime: { backend: "trusted-local" },
            },
          ],
        },
      }),
    );
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    const toolLoop = createConfiguredAgentToolLoop(
      config,
      configFile,
      new FileVault(path.join(directory, "vault")),
      path.join(directory, "snapshots"),
    );
    expect(toolLoop).toBeDefined();
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      toolLoop,
      skillCatalog: new LocalSkillRootProvider(new SkillRootStore(configFile), { snapshotsRoot: path.join(directory, "snapshots") }),
    });
    agents.save(manifest);

    const results = await agents.analyze(
      {
        taskId: "task-7",
        ticket: { key: "MX-7", title: "tool loop" },
        evidence: { summary: "tool loop", keywords: ["tool loop"] },
      },
      [manifest.id],
    );

    expect(results).toEqual([
      expect.objectContaining({
        agentId: "provider-backed",
        confidence: 0.88,
        evidenceRefs: ["catalog", expect.stringMatching(/^tool-loop:agent-task-7-/)],
      }),
    ]);
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      tools: expect.arrayContaining([
        expect.objectContaining({ function: expect.objectContaining({ name: "list_skills" }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: "load_skill" }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: "read_skill_resource" }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: "run_skill_script" }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: "download_jira_logs" }) }),
      ]),
    });
    const history = received[1]!.messages as Array<Record<string, unknown>>;
    const toolResult = history.find((message) => message.role === "tool");
    expect(toolResult).toMatchObject({ role: "tool", tool_call_id: "catalog-1" });
    expect(JSON.stringify(toolResult)).toContain("workspace/log-analysis");
    expect(JSON.stringify(toolResult)).not.toContain(root);
    expect(JSON.stringify(received)).not.toContain("stderr");
  });

  it("loads a user-confirmed local-proxy Profile without reading a CC Switch database", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configured-agent-profile-"));
    const configFile = path.join(directory, "config.json");
    const profiles = new ProviderProfileStore(path.join(directory, "provider-profiles.json"));
    profiles.import({
      id: "cc-switch-proxy",
      name: "CC Switch Local Proxy",
      source: "local-proxy",
      transport: "openai-compatible",
      runtime: "none",
      providerName: "cc-switch",
      endpoint: base + "/v1",
      model: "proxy-model",
      enabled: true,
    });
    fs.writeFileSync(configFile, JSON.stringify({
      version: 1,
      llm: { default: "cc-switch-proxy", providers: [] },
    }));
    expect(createConfiguredAgentToolLoop(
      JSON.parse(fs.readFileSync(configFile, "utf8")),
      configFile,
      new FileVault(path.join(directory, "vault")),
      path.join(directory, "snapshots"),
    )).toBeDefined();
  });

  it("does not create a Tool Loop when no usable LLM is configured", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configured-agent-no-llm-"));
    expect(
      createConfiguredAgentToolLoop(
        { version: 1, llm: { default: "missing", providers: [] } },
        path.join(directory, "config.json"),
        new FileVault(path.join(directory, "vault")),
        path.join(directory, "snapshots"),
      ),
    ).toBeUndefined();
  });
});
