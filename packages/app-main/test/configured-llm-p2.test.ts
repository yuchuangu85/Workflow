import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it } from "vitest";
import { FileVault, type AppConfig } from "@jira/core-config";
import type { LlmAuditEvent, LlmUsageEvent } from "@jira/llm-client";
import { createConfiguredAgentToolLoop } from "../src/configured-agent-tool-loop";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function setup(llm: AppConfig["llm"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "configured-llm-p2-"));
  dirs.push(root);
  const file = path.join(root, "config.json");
  const config = { schemaVersion: 2, llm } as AppConfig;
  fs.writeFileSync(file, JSON.stringify(config));
  const audit: LlmAuditEvent[] = [];
  const usage: LlmUsageEvent[] = [];
  const configured = createConfiguredAgentToolLoop(
    config,
    file,
    new FileVault(path.join(root, "vault")),
    path.join(root, "snapshots"),
    {
      onLlmAudit: (event) => audit.push(event),
      onLlmUsage: (event) => usage.push(event),
    },
  );
  expect(configured?.llm).toBeDefined();
  return { configured: configured!, audit, usage };
}
it("production client honors CLI formats/pricing and emits metadata-only audit", async () => {
  const secret = "PRIVATE-PROMPT-KEY";
  const script = `let data='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>data+=x);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({type:'result',subtype:'success',result:data,model:'fixture',usage:{input_tokens:10,output_tokens:5},total_cost_usd:0.005})));`;
  const { configured, audit, usage } = setup({
    default: "cli",
    allowExternalApi: true,
    allowedCliCommands: [process.execPath],
    pricingUsdPerMillionTokens: { fixture: { prompt: 1, completion: 2 } },
    providers: [
      {
        id: "cli",
        kind: "cli",
        command: process.execPath,
        args: ["-e", script],
        cliInputFormat: "messages-json",
        cliOutputFormat: "claude-json",
      },
    ],
  });
  const messages = [
    { role: "system" as const, content: "host rules" },
    { role: "user" as const, content: secret },
  ];
  const output = await configured.llm!.chat(messages, { requestId: "host-test-request" });
  expect(JSON.parse(output.content)).toEqual(messages);
  expect(output.usage).toMatchObject({
    promptTokens: 10,
    completionTokens: 5,
    estimatedCostUsd: 0.00002,
    reportedCostUsd: 0.005,
  });
  expect(audit.map((event) => event.type)).toEqual(["llm.egress", "llm.started", "llm.completed"]);
  expect(audit.every((event) => event.requestId === "host-test-request")).toBe(true);
  expect(usage).toHaveLength(1);
  expect(JSON.stringify({ audit, usage })).not.toContain(secret);
  expect(usage[0]).not.toHaveProperty("content");
});
it("production does not trust CLI commands merely because providers list them", async () => {
  const { configured, audit } = setup({
    default: "cli",
    allowExternalApi: true,
    providers: [
      { id: "cli", kind: "cli", command: process.execPath, args: ["-e", "process.exit(0)"] },
    ],
  });
  await expect(configured.llm!.chat([{ role: "user", content: "secret" }])).rejects.toMatchObject({
    code: "E_PERMISSION",
  });
  expect(audit).toEqual([expect.objectContaining({ type: "llm.egress", permitted: false })]);
});
it("production forwards strict Tool Loop JSON envelope to the real CLI process", async () => {
  const script = `let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{const req=JSON.parse(s);process.stdout.write(JSON.stringify({protocol:req.protocol,assistantText:JSON.stringify(req),toolCalls:[],finishReason:'stop',usage:{promptTokens:2,completionTokens:1}}))});`;
  const { configured } = setup({
    default: "cli",
    allowExternalApi: true,
    allowedCliCommands: [process.execPath],
    providers: [{ id: "cli", kind: "cli", command: process.execPath, args: ["-e", script] }],
  });
  const result = await configured.provider.nextTurn({
    runId: "real-run",
    turn: 1,
    messages: [{ role: "user", content: "full\nmessage" }],
    toolResults: [],
  });
  const received = JSON.parse(result.assistantText);
  expect(received).toMatchObject({
    protocol: "mx.tool-loop.v1",
    runId: "real-run",
    turn: 1,
    messages: [{ role: "user", content: "full\nmessage" }],
  });
  expect(received.tools.length).toBeGreaterThan(0);
});

it("never persists CLI-controlled model strings as audit metadata", async () => {
  const secret = "REMOTE-SECRET-IN-MODEL";
  const { configured, audit, usage } = setup({
    default: "cli",
    allowExternalApi: true,
    allowedCliCommands: [process.execPath],
    providers: [
      {
        id: "cli",
        kind: "cli",
        command: process.execPath,
        cliOutputFormat: "claude-json",
        args: [
          "-e",
          `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({result:'ok',model:'${secret}',usage:{input_tokens:1,output_tokens:1}})))`,
        ],
      },
    ],
  });
  await configured.llm!.chat([{ role: "user", content: "test" }]);
  expect(usage[0].model).toBeNull();
  expect(JSON.stringify({ audit, usage })).not.toContain(secret);
});
