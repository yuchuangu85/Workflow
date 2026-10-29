import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolLoopEvent } from "@jira/agent-runtime";
import { FileVault, ProviderProfileStore, SkillRootStore } from "@jira/core-config";
import { TOOLBOX_TOOL_NAMES, type ToolboxPorts } from "@jira/toolbox";
import { AgentService } from "../src/agent-service";
import { ApplicationSkillRuntimeService } from "../src/application-skill-runtime";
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
  tools: {
    allow: [
      "list_skills",
      "load_skill",
      "read_skill_resource",
      "run_skill_script",
      "download_jira_logs",
      "jira.search",
    ],
  },
};

let server: http.Server;
let base = "";
const received: Array<Record<string, unknown>> = [];
let scenario: "catalog" | "script" | "toolbox" = "catalog";

function providerResult(
  content: string,
  usage: { prompt_tokens: number; completion_tokens: number },
) {
  return {
    model: "mock-tool-agent",
              apiKey: "vault://mock-key",
    choices: [{ finish_reason: "stop", message: { content } }],
    usage,
  };
}

function toolCall(id: string, name: string, argumentsValue: unknown) {
  return {
    model: "mock-tool-agent",
              apiKey: "vault://mock-key",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          content: `Request ${name}.`,
          tool_calls: [
            {
              id,
              type: "function",
              function: { name, arguments: JSON.stringify(argumentsValue) },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  };
}

function completedAgentResult() {
  return JSON.stringify({
    agentId: "provider-backed",
    hypotheses: [],
    suspects: [],
    confidence: 0.88,
    evidenceRefs: ["summary"],
  });
}

function toolResultOutput(
  request: Record<string, unknown>,
  callId: string,
): Record<string, unknown> | undefined {
  const messages = request.messages;
  if (!Array.isArray(messages)) return undefined;
  const message = messages.find(
    (value) =>
      value &&
      typeof value === "object" &&
      (value as Record<string, unknown>).role === "tool" &&
      (value as Record<string, unknown>).tool_call_id === callId,
  ) as Record<string, unknown> | undefined;
  if (!message || typeof message.content !== "string") return undefined;
  try {
    const payload = JSON.parse(message.content) as { output?: unknown };
    return payload.output && typeof payload.output === "object" && !Array.isArray(payload.output)
      ? (payload.output as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function toolboxPorts(searchCalls: Array<Record<string, unknown>>): ToolboxPorts {
  const empty = async () => ({ data: {} });
  return {
    jira: {
      getIssue: empty,
      search: async (input, context) => {
        searchCalls.push({ ...input, taskId: context.taskId, traceId: context.traceId });
        return { data: { issues: [{ key: "MX-1", title: "Toolbox result" }] } };
      },
      listComments: empty,
      listAttachments: empty,
      getTransitions: empty,
    },
    source: { locate: empty, readFile: empty, symbols: empty },
    logs: { query: empty, raw: empty, timeline: empty },
    git: { blame: empty, log: empty, show: empty, diff: empty },
    memory: { caseSearch: empty },
  };
}

function configuredPython(): string | undefined {
  const names = process.platform === "win32" ? ["python.exe", "python"] : ["python3", "python"];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        const resolved = fs.realpathSync(candidate);
        if (fs.lstatSync(resolved).isFile()) {
          fs.accessSync(resolved, fs.constants.X_OK);
          return resolved;
        }
      } catch {
        // Continue searching PATH for an executable interpreter.
      }
    }
  }
  return undefined;
}

const python = configuredPython();
const withPython = python ? it : it.skip;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const request = JSON.parse(body) as Record<string, unknown>;
      received.push(request);
      res.writeHead(200, { "content-type": "application/json" });
      if (scenario === "catalog") {
        res.end(
          JSON.stringify(
            received.length === 1
              ? toolCall("catalog-1", "list_skills", {})
              : providerResult(completedAgentResult(), { prompt_tokens: 2, completion_tokens: 2 }),
          ),
        );
        return;
      }
      if (scenario === "toolbox") {
        res.end(
          JSON.stringify(
            received.length === 1
              ? toolCall("toolbox-1", "jira.search", { jql: "project = MX", maxResults: 1 })
              : providerResult(completedAgentResult(), { prompt_tokens: 2, completion_tokens: 2 }),
          ),
        );
        return;
      }

      if (received.length === 1) {
        res.end(
          JSON.stringify(
            toolCall("activation-1", "load_skill", { skillId: "workspace/log-analysis" }),
          ),
        );
        return;
      }
      if (received.length === 2) {
        const activation = toolResultOutput(request, "activation-1");
        const activationId = activation?.activationId;
        if (typeof activationId !== "string" || !activationId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "load_skill Tool Result missing activationId" }));
          return;
        }
        res.end(
          JSON.stringify(
            toolCall("script-1", "run_skill_script", {
              activationId,
              toolName: "emit_summary",
              input: { query: "provider-e2e" },
            }),
          ),
        );
        return;
      }
      res.end(
        JSON.stringify(
          providerResult(completedAgentResult(), { prompt_tokens: 3, completion_tokens: 3 }),
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

describe("configured Agent Tool Loop", () => {
  it("injects a real LlmClient provider and exposes a selection-scoped Application Skill script Tool", async () => {
    scenario = "catalog";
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
              apiKey: "vault://mock-key",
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
    const vault = new FileVault(path.join(directory, "vault"));
    await vault.set("mock-key", "test-key");
    const toolLoop = createConfiguredAgentToolLoop(
      config,
      configFile,
      vault,
      path.join(directory, "snapshots"),
    );
    expect(toolLoop).toBeDefined();
    const agents = new AgentService(
      path.join(directory, "agents"),
      path.join(directory, "state.json"),
      {
        toolLoop,
        skillCatalog: new LocalSkillRootProvider(new SkillRootStore(configFile), {
          snapshotsRoot: path.join(directory, "snapshots"),
        }),
      },
    );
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
        evidenceRefs: ["summary", expect.stringMatching(/^tool-loop:agent-task-7-/)],
      }),
    ]);
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      tools: expect.arrayContaining([
        expect.objectContaining({ function: expect.objectContaining({ name: "list_skills" }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: "load_skill" }) }),
        expect.objectContaining({
          function: expect.objectContaining({ name: "read_skill_resource" }),
        }),
        expect.objectContaining({
          function: expect.objectContaining({ name: "run_skill_script" }),
        }),
        expect.objectContaining({
          function: expect.objectContaining({ name: "download_jira_logs" }),
        }),
      ]),
    });
    const history = received[1]!.messages as Array<Record<string, unknown>>;
    const toolResult = history.find((message) => message.role === "tool");
    expect(toolResult).toMatchObject({ role: "tool", tool_call_id: "catalog-1" });
    expect(JSON.stringify(toolResult)).toContain("workspace/log-analysis");
    expect(JSON.stringify(toolResult)).not.toContain(root);
    expect(JSON.stringify(received)).not.toContain("stderr");
  });

  it("advertises all Toolbox definitions to the configured provider and dispatches through the host-only executor", async () => {
    scenario = "toolbox";
    received.length = 0;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configured-agent-toolbox-"));
    const configFile = path.join(directory, "config.json");
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        llm: {
          default: "mock",
          providers: [{ id: "mock", kind: "api", protocol: "openai-compatible", baseUrl: base + "/v1", model: "mock-tool-agent" }],
        },
      }),
    );
    const searchCalls: Array<Record<string, unknown>> = [];
    try {
      const toolLoop = createConfiguredAgentToolLoop(
        JSON.parse(fs.readFileSync(configFile, "utf8")),
        configFile,
        new FileVault(path.join(directory, "vault")),
        path.join(directory, "snapshots"),
        { toolbox: { ports: toolboxPorts(searchCalls) } },
      );
      expect(toolLoop).toBeDefined();
      const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), { toolLoop });
      agents.save(manifest);
      const results = await agents.analyze(
        { taskId: "task-toolbox-e2e", ticket: { key: "MX-1", title: "toolbox" }, evidence: { summary: "tool loop" } },
        [manifest.id],
      );
      expect(results).toHaveLength(1);
      expect(searchCalls).toEqual([{ jql: "project = MX", maxResults: 1, taskId: "task-toolbox-e2e", traceId: expect.stringMatching(/^agent-task-toolbox-e2e-/) }]);
      const definitions = (received[0]?.tools as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name);
      expect(definitions).toEqual(expect.arrayContaining([...TOOLBOX_TOOL_NAMES]));
      expect(toolResultOutput(received[1]!, "toolbox-1")).toMatchObject({
        ok: true,
        data: { issues: [{ key: "MX-1" }] },
      });
      expect(JSON.stringify(received)).not.toContain("task-toolbox-e2e");
      expect(JSON.stringify(received)).not.toContain("traceId");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  withPython(
    "executes a real Python Tool Call through the configured loopback Provider and returns its Tool Result to the next Provider turn",
    async () => {
      scenario = "script";
      received.length = 0;
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configured-agent-tool-loop-e2e-"));
      const root = path.join(directory, "skills");
      const skill = path.join(root, "log-analysis");
      const configFile = path.join(directory, "config.json");
      const snapshots = path.join(directory, "snapshots");
      const grants = path.join(directory, "application-skill-trust-grants.json");
      const environments = path.join(directory, "application-skill-environments");
      const events: ToolLoopEvent[] = [];
      fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(skill, "SKILL.md"),
        "---\nname: log-analysis\ndescription: Summarize tool loop analysis input.\n---\n\nUse the declared Python Tool.\n",
      );
      fs.writeFileSync(
        path.join(skill, "skill.json"),
        JSON.stringify({
          schemaVersion: 1,
          tools: [
            {
              name: "emit_summary",
              description: "Writes a bounded analysis artifact.",
              entry: "scripts/emit_summary.py",
              capabilities: ["python"],
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: { query: { type: "string", minLength: 1 } },
                required: ["query"],
              },
              outputSchema: {
                type: "object",
                additionalProperties: false,
                properties: { summary: { type: "string" } },
                required: ["summary"],
              },
            },
          ],
        }),
      );
      fs.writeFileSync(
        path.join(skill, "scripts", "emit_summary.py"),
        [
          "import json",
          "from pathlib import Path",
          "import sys",
          "envelope = json.loads(sys.stdin.read())",
          "query = envelope['input']['query']",
          "Path('artifacts').mkdir(exist_ok=True)",
          "Path('artifacts/provider-e2e.txt').write_text(query, encoding='utf-8')",
          "print(json.dumps({'ok': True, 'result': {'summary': 'processed:' + query}, 'artifacts': ['provider-e2e.txt']}))",
        ].join("\n"),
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
              apiKey: "vault://mock-key",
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
                trustLevel: "trusted-local",
                runtime: { backend: "trusted-local", python },
              },
            ],
          },
        }),
      );

      try {
        const roots = new SkillRootStore(configFile);
        const runtime = new ApplicationSkillRuntimeService(roots, snapshots, grants, environments);
        runtime.grant({ skillId: "workspace/log-analysis", capabilities: ["python"] });
        runtime.prepareEnvironment({ skillId: "workspace/log-analysis" });
        const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
        const vault = new FileVault(path.join(directory, "vault"));
        await vault.set("mock-key", "test-key");
        const toolLoop = createConfiguredAgentToolLoop(
          config,
          configFile,
          vault,
          snapshots,
        );
        expect(toolLoop).toBeDefined();
        const agents = new AgentService(
          path.join(directory, "agents"),
          path.join(directory, "state.json"),
          {
            toolLoop,
            skillCatalog: new LocalSkillRootProvider(roots, { snapshotsRoot: snapshots }),
          },
        );
        agents.save(manifest);

        const results = await agents.analyze(
          {
            taskId: "task-provider-e2e",
            ticket: { key: "MX-17", title: "provider tool loop" },
            evidence: { summary: "tool loop", keywords: ["tool loop"] },
            onToolLoopEvent: (event) => events.push(event),
          },
          [manifest.id],
        );

        expect(results).toEqual([
          expect.objectContaining({
            agentId: "provider-backed",
            confidence: 0.88,
            evidenceRefs: ["summary", expect.stringMatching(/^tool-loop:agent-task-provider-e2e-/)],
          }),
        ]);
        expect(received).toHaveLength(3);
        const activationResult = toolResultOutput(received[1]!, "activation-1");
        expect(activationResult).toMatchObject({
          skillId: "workspace/log-analysis",
          activationId: expect.any(String),
        });
        const scriptResult = toolResultOutput(received[2]!, "script-1");
        expect(scriptResult).toMatchObject({
          backend: "trusted-local",
          result: { summary: "processed:provider-e2e" },
          artifacts: [
            {
              handle: expect.stringMatching(/^application-skill-artifact:/),
              path: "provider-e2e.txt",
              bytes: expect.any(Number),
            },
          ],
        });
        expect(events.map((event) => event.type)).toEqual(
          expect.arrayContaining(["started", "turn", "tool-call", "tool-result", "stopped"]),
        );
        expect(events.find((event) => event.type === "stopped")).toMatchObject({
          snapshot: { state: "completed", stopReason: "provider_stop" },
        });
        expect(JSON.stringify(received)).not.toContain(root);
        expect(JSON.stringify(received)).not.toContain("stderr");
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );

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
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        llm: { default: "cc-switch-proxy", providers: [] },
      }),
    );
    expect(
      createConfiguredAgentToolLoop(
        JSON.parse(fs.readFileSync(configFile, "utf8")),
        configFile,
        new FileVault(path.join(directory, "vault")),
        path.join(directory, "snapshots"),
      ),
    ).toBeDefined();
  });

  it.each(["codex-sdk", "claude-agent-sdk"] as const)("does not overwrite an existing same-id %s Profile while constructing a native model Tool Loop", (runtime) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configured-agent-preserve-sdk-"));
    try {
      const profileFile = path.join(directory, "provider-profiles.json");
      const profiles = new ProviderProfileStore(profileFile);
      const sdk = profiles.import({ id: "shared", name: "Explicit SDK Profile", source: "imported-profile",
        transport: "none", runtime, providerName: runtime, model: "sdk-model",
        credentialRef: "vault://sdk-credential", enabled: true });
      const before = fs.readFileSync(profileFile, "utf8");
      const loop = createConfiguredAgentToolLoop({ version: 1, llm: { default: "shared", providers: [
        { id: "shared", kind: "api", protocol: "openai-compatible", baseUrl: base + "/v1",
          model: "native-model", apiKey: "vault://native-credential" },
      ] } }, path.join(directory, "config.json"), new FileVault(path.join(directory, "vault")), path.join(directory, "snapshots"));
      expect(loop).toBeDefined();
      expect(loop!.providerId).toBe("shared");
      expect(fs.readFileSync(profileFile, "utf8")).toBe(before);
      expect(new ProviderProfileStore(profileFile).get("shared")).toEqual(sdk);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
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
