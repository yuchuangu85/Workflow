import { existsSync, mkdtempSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { callCli, callCliToolTurn } from "../src/cli";

const node = process.execPath;
const run = (body: string, ...args: string[]) => ["-e", body, ...args];
const messages = [{ role: "system" as const, content: "sys" }, { role: "user" as const, content: "hello\n世界" }];

async function waitForFile(file: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(file)) return;
    await delay(10);
  }
  throw new Error("child fixture did not become ready");
}

function expectProcessGone(pid: number): void {
  expect(() => process.kill(pid, 0)).toThrow();
}

function stubbornChild(ready: string): string {
  return `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(ready)},String(process.pid));setInterval(()=>{},10);`;
}

describe("CLI transport contract", () => {
  it("passes the complete text prompt through stdin and preserves argv special characters", async () => {
    const capture = join(mkdtempSync(join(tmpdir(), "cli-contract-")), "argv.json");
    const script = "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{require('node:fs').writeFileSync(process.argv[1],JSON.stringify({stdin:s,argv:process.argv.slice(2)}));process.stdout.write('ok')});";
    const special = "quote' \" $HOME && spaces\nquoted";
    const result = await callCli({ command: node, args: run(script, capture, special), messages, outputFormat: "auto" });
    const saved = JSON.parse(readFileSync(capture, "utf8"));
    unlinkSync(capture);
    expect(saved).toEqual({ stdin: "system: sys\nuser: hello\n世界", argv: [special] });
    expect(result.content).toBe("ok");
  });

  it("fails closed when a child closes stdin before a large prompt is delivered", async () => {
    const largeMessages = [{ role: "user" as const, content: "x".repeat(2 * 1024 * 1024) }];
    const script = "process.stdin.destroy();process.stdout.write(JSON.stringify({result:'must-not-succeed'}));setTimeout(()=>process.exit(0),25);";
    await expect(callCli({ command: node, args: run(script), messages: largeMessages, outputFormat: "claude-json" })).rejects.toMatchObject({ code: "E_SERVER", message: "CLI input delivery failed" });
  });

  it("supports messages-json input and one prompt argv without shell interpretation", async () => {
    const prompt = JSON.stringify(messages);
    const script = "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({result:process.argv[1]})));";
    const result = await callCli({ command: node, args: run(script), messages, inputFormat: "messages-json", promptArgument: true, outputFormat: "claude-json" });
    expect(result).toMatchObject({ content: prompt, model: null });
  });

  it("parses Claude JSON result, model, usage and positive reported cost", async () => {
    const script = "process.stdout.write(JSON.stringify({result:'done',model:'claude-test',usage:{input_tokens:3,output_tokens:2},total_cost_usd:0.004}));";
    await expect(callCli({ command: node, args: run(script), messages, outputFormat: "claude-json" })).resolves.toEqual({
      content: "done", model: "claude-test", usage: { promptTokens: 3, completionTokens: 2, usageKnown: true, reportedCostUsd: 0.004 },
    });
  });

  it("marks missing usage unknown and never turns zero reported cost into an estimate", async () => {
    const script = "process.stdout.write(JSON.stringify({result:'done',total_cost_usd:0}));";
    const result = await callCli({ command: node, args: run(script), messages, outputFormat: "claude-json" });
    expect(result.usage).toEqual({ promptTokens: 0, completionTokens: 0, usageKnown: false });
    expect(result.usage).not.toHaveProperty("estimatedCostUsd");
    expect(result.usage).not.toHaveProperty("reportedCostUsd");
  });

  it("parses the final Codex JSONL agent message and turn usage", async () => {
    const script = "console.log(JSON.stringify({type:'thread.started',model:'gpt-test'}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'final'}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:7,output_tokens:4}}));";
    await expect(callCli({ command: node, args: run(script), messages, outputFormat: "codex-jsonl" })).resolves.toMatchObject({ content: "final", model: "gpt-test", usage: { promptTokens: 7, completionTokens: 4, usageKnown: true } });
  });

  it("rejects requested malformed output and native reported failures, including auto JSON", async () => {
    await expect(callCli({ command: node, args: run("process.stdout.write('not-json')"), messages, outputFormat: "json" })).rejects.toThrow("valid JSON");
    await expect(callCli({ command: node, args: run("process.stdout.write(JSON.stringify({is_error:true,result:'unsafe'}))"), messages, outputFormat: "auto" })).rejects.toMatchObject({ code: "E_SERVER" });
    await expect(callCli({ command: node, args: run("process.stdout.write(JSON.stringify({subtype:'error_max_turns',result:'unsafe'}))"), messages, outputFormat: "claude-json" })).rejects.toMatchObject({ code: "E_SERVER" });
    await expect(callCli({ command: node, args: run("console.log(JSON.stringify({type:'turn.failed'}))"), messages, outputFormat: "codex-jsonl" })).rejects.toMatchObject({ code: "E_SERVER" });
  });

  it("keeps auto plain-text compatibility without leaking the command path as model", async () => {
    await expect(callCli({ command: node, args: run("process.stdout.write('not-json')"), messages, outputFormat: "auto" })).resolves.toMatchObject({ content: "not-json", model: null, usage: { usageKnown: false } });
    await expect(callCli({ command: node, args: run("process.stdout.write('ok')"), messages, model: "configured-model" })).resolves.toMatchObject({ model: "configured-model" });
  });

  it("uses the strict tool-loop envelope and requires valid usage and fields", async () => {
    const capture = join(mkdtempSync(join(tmpdir(), "cli-tool-")), "input.json");
    const valid = "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{require('node:fs').writeFileSync(process.argv[1],s);process.stdout.write(JSON.stringify({protocol:'mx.tool-loop.v1',assistantText:'ok',toolCalls:[{callId:' c1 ',name:' tool ',input:{}}],finishReason:' stop ',usage:{promptTokens:2,completionTokens:1}}))});";
    const result = await callCliToolTurn({ command: node, args: run(valid, capture), runId: "r", turn: 1, messages, tools: [], outputFormat: "json" });
    expect(JSON.parse(readFileSync(capture, "utf8"))).toMatchObject({ protocol: "mx.tool-loop.v1", runId: "r", turn: 1, messages, tools: [] });
    unlinkSync(capture);
    expect(result).toMatchObject({ toolCalls: [{ callId: "c1", name: "tool" }], finishReason: "stop", model: null, usage: { promptTokens: 2, completionTokens: 1, usageKnown: true } });

    for (const invalid of [
      { protocol: "wrong", assistantText: "", toolCalls: [], finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1 } },
      { protocol: "mx.tool-loop.v1", assistantText: "", toolCalls: [], finishReason: " ", usage: { promptTokens: 1, completionTokens: 1 } },
      { protocol: "mx.tool-loop.v1", assistantText: "", toolCalls: [{ callId: "", name: "tool", input: {} }], finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1 } },
      { protocol: "mx.tool-loop.v1", assistantText: "", toolCalls: [], finishReason: "stop" },
    ]) {
      const script = `process.stdout.write(${JSON.stringify(JSON.stringify(invalid))})`;
      await expect(callCliToolTurn({ command: node, args: run(script), runId: "r", turn: 1, messages, tools: [] })).rejects.toMatchObject({ code: "E_VALIDATION" });
    }
  });

  it("does not launch after pre-abort", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "cli-preabort-")), "launched");
    const controller = new AbortController();
    controller.abort();
    await expect(callCli({ command: node, args: run("require('node:fs').writeFileSync(process.argv[1],'yes')", marker), messages, signal: controller.signal })).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(existsSync(marker)).toBe(false);
  });

  it("kills a confirmed SIGTERM-ignoring process on timeout and awaits close", async () => {
    const ready = join(mkdtempSync(join(tmpdir(), "cli-timeout-")), "ready");
    const pending = callCli({ command: node, args: run(stubbornChild(ready)), messages, timeoutMs: 500 });
    await waitForFile(ready);
    const pid = Number(readFileSync(ready, "utf8"));
    await expect(pending).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expectProcessGone(pid);
  });

  it("kills and closes an inflight SIGTERM-ignoring process on abort", async () => {
    const ready = join(mkdtempSync(join(tmpdir(), "cli-inflight-")), "ready");
    const controller = new AbortController();
    const pending = callCli({ command: node, args: run(stubbornChild(ready)), messages, signal: controller.signal });
    await waitForFile(ready);
    const pid = Number(readFileSync(ready, "utf8"));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
    expectProcessGone(pid);
  });

  it("kills an owned descendant that outlives its process-group leader and holds stdout open", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "cli-descendant-"));
    const parentReady = join(dir, "parent");
    const descendantReady = join(dir, "descendant");
    const descendant = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(descendantReady)},String(process.pid));setInterval(()=>{},10);`;
    const parent = [
      "const {spawn}=require('node:child_process');",
      `require('node:fs').writeFileSync(${JSON.stringify(parentReady)},String(process.pid));`,
      `spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','inherit','inherit']});`,
      "setInterval(()=>{},10);",
    ].join("");
    const controller = new AbortController();
    const pending = callCli({ command: node, args: run(parent), messages, signal: controller.signal });
    await waitForFile(parentReady);
    await waitForFile(descendantReady);
    const parentPid = Number(readFileSync(parentReady, "utf8"));
    const descendantPid = Number(readFileSync(descendantReady, "utf8"));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
    expectProcessGone(parentPid);
    expectProcessGone(descendantPid);
  });

  it("does not expose unrelated parent secrets and accepts explicit env", async () => {
    const script = "process.stdout.write(JSON.stringify({result:JSON.stringify({path:process.env.PATH,secret:process.env.CLI_CONTRACT_SECRET,proxy:process.env.HTTP_PROXY,node:process.env.NODE_OPTIONS,explicit:process.env.EXPLICIT_OK})}));";
    process.env.CLI_CONTRACT_SECRET = "must-not-leak";
    try {
      const result = await callCli({ command: node, args: run(script), messages, env: { EXPLICIT_OK: "yes" }, outputFormat: "claude-json" });
      expect(JSON.parse(result.content)).toEqual({ path: process.env.PATH, explicit: "yes" });
    } finally {
      delete process.env.CLI_CONTRACT_SECRET;
    }
  });
});
