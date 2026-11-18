import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationMode, FixSnapshot } from "@jira/shared-ipc";
import {
  createJiraFixConversationAnswer,
  type ConversationModelApproval,
} from "../src/jira-fix-conversation-answer";
import type { ConversationAnswerInput } from "../src/jira-fix-conversation-service";

const sha = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
const summary = "当前 Crash 分析仍不能确认业务根因。";
const snapshot: FixSnapshot = {
  schemaVersion: 1,
  taskId: "task-private-marker",
  agentRunId: "agent-private-marker",
  ticketKey: "MX-1",
  revision: 1,
  phase: "analyzed",
  updatedAt: "2026-11-19T00:00:00.000Z",
  highWatermark: 3,
  summary,
  report: summary + "\n- Crash 候选证据：Java FATAL EXCEPTION [log-88:1-2]",
  evidence: [{ id: "log-88", sha256: sha("private raw attachment") }],
  writePolicyHash: sha("write-policy-private-marker"),
  pending: {
    requestId: "pending-private-marker",
    revision: 1,
    kind: "permission",
    prompt: "pending-private-marker",
    intentHash: "intent-private-marker",
    expiresAt: "",
    humanOnly: true,
    canRespond: false,
    confirmation: "unavailable",
  },
};
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
interface Result {
  code?: number;
  model?: string;
  answer?: string;
}
type FixtureOptions = {
  reply?: (n: number) => Result;
  confirm?: (a: ConversationModelApproval) => Promise<boolean>;
  noConfirm?: boolean;
};
async function fixture(options: FixtureOptions = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fix-chat-model-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, "config.json");
  const requests: { bytes: Buffer; method?: string; url?: string }[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({ bytes: Buffer.concat(chunks), method: req.method, url: req.url });
    const r = options.reply?.(requests.length) ?? {};
    res.writeHead(r.code ?? 200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        model: r.model ?? "fixture-model",
        choices: [{ message: { content: r.answer ?? '{"keys":["f0"]}' } }],
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(
    () =>
      new Promise<void>((r, j) => {
        server.close((e) => (e ? j(e) : r()));
        server.closeAllConnections();
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("No HTTP fixture");
  const origin = "http://127.0.0.1:" + addr.port;
  vi.stubEnv("MX_AGENT_CONVERSATION_MODEL_PROVIDER", "chat");
  vi.stubEnv("MX_AGENT_CONVERSATION_MODEL_ORIGIN", origin);
  const save = (overrides: Record<string, unknown> = {}) =>
    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        llm: {
          default: "other",
          providers: [
            {
              id: "other",
              kind: "api",
              model: "other",
              baseUrl: origin + "/alternate",
              apiKey: "vault://unavailable",
            },
            {
              id: "chat",
              kind: "api",
              model: "fixture-model",
              protocol: "openai-compatible",
              apiKey: "vault://jira-conversation-local-model",
              baseUrl: origin + "/v1",
              ...overrides,
            },
          ],
        },
      }),
    );
  save();
  const vault = {
      get: vi.fn<(ref: string) => Promise<string>>().mockResolvedValue("local-dummy-key"),
    },
    audit = { append: vi.fn() };
  const confirm = vi.fn<(a: ConversationModelApproval) => Promise<boolean>>(
    options.confirm ?? (async () => true),
  );
  const adapter = createJiraFixConversationAnswer({
    configFile,
    audit,
    vault,
    ...(!options.noConfirm ? { confirm } : {}),
  });
  const input = (
    mode: ConversationMode = "local-model",
    more: Partial<ConversationAnswerInput> = {},
  ): ConversationAnswerInput => ({
    question: "依据哪段日志？",
    conversationId: "conversation-private-marker",
    turnId: "turn-private-marker",
    signal: new AbortController().signal,
    snapshot,
    history: [],
    mode,
    profile: adapter.profile(mode),
    ...more,
  });
  return { adapter, requests, confirm, save, origin, vault, audit, input };
}

it("binds every consent to the exact POST bytes over real loopback and returns only locally grounded citations", async () => {
  const f = await fixture();
  const a = await f.adapter.answer(f.input());
  expect(a.citations).toContainEqual({ kind: "evidence", ...snapshot.evidence[0] });
  const answer2 = await f.adapter.answer(
    f.input("local-model", {
      turnId: "turn-two",
      question: "这段日志的证据是什么？",
      history: [
        {
          turnId: "prior-private-marker",
          seq: 1,
          status: "completed",
          createdAt: "",
          useHistory: false,
          question: "依据哪段日志？",
          answer: { text: "private prior answer", citations: a.citations },
        },
      ],
    }),
  );
  expect(answer2.citations).toEqual(a.citations);
  expect(f.confirm).toHaveBeenCalledTimes(2);
  expect(f.requests).toHaveLength(2);
  expect(f.vault.get.mock.calls).toEqual([
    ["jira-conversation-local-model"],
    ["jira-conversation-local-model"],
  ]);
  for (const [i, { bytes, method, url }] of f.requests.entries()) {
    const auth = f.confirm.mock.calls[i][0];
    expect(auth).toMatchObject({
      taskId: snapshot.taskId,
      ticketKey: snapshot.ticketKey,
      profile: f.adapter.profile("local-model"),
      origin: f.origin,
      provider: "chat",
      model: "fixture-model",
      historyTurns: i,
      turnId: i ? "turn-two" : "turn-private-marker",
      payloadSha256: sha(bytes),
      payloadBytes: bytes.length,
    });
    expect(method).toBe("POST");
    expect(url).toBe("/v1/chat/completions");
    expect(bytes.toString()).not.toMatch(
      /private.marker|private prior answer|private raw attachment|jira-conversation-local-model|intentHash|writePolicyHash|"tools"|thread_id|turnId/,
    );
    expect(bytes.toString()).not.toContain(snapshot.writePolicyHash);
    const body = JSON.parse(bytes.toString());
    expect(Object.keys(body)).toEqual(["model", "messages", "temperature", "max_tokens"]);
    expect(JSON.parse(body.messages[1].content).previousQuestions).toEqual(
      i ? ["依据哪段日志？"] : [],
    );
  }
  expect(JSON.stringify(f.audit.append.mock.calls)).not.toMatch(
    /哪段日志|Java FATAL|local-dummy-key/,
  );
});
it("evidence mode and requested writes have no confirmation, credentials, network, or callable command", async () => {
  const f = await fixture();
  const offline = await f.adapter.answer(f.input("evidence"));
  expect(offline.citations.length).toBeGreaterThan(0);
  for (const [question, stage] of [
    ["提交这个修复", "deliver"],
    ["修复它", "repair"],
    ["transition the ticket", "transition"],
    ["删除文件", undefined],
  ]) {
    const a = await f.adapter.answer(f.input("local-model", { question }));
    expect(a.suggestedStage).toBe(stage);
    expect(a.citations).toEqual([]);
    expect(Object.keys(a).sort()).toEqual(
      stage ? ["citations", "suggestedStage", "text"] : ["citations", "text"],
    );
  }
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.vault.get).not.toHaveBeenCalled();
  expect(f.requests).toHaveLength(0);
});
it("fails closed without an exact dedicated model profile and refuses external/CLI/credential substitutions", async () => {
  const f = await fixture();
  for (const cfg of [
    { baseUrl: "https://example.invalid/v1" },
    { baseUrl: f.origin + "/other" },
    { model: " bad " },
    { apiKey: "vault://jira-fix-local-model" },
    { kind: "cli", command: "codex" },
  ]) {
    f.save(cfg);
    expect(() => f.adapter.profile("local-model")).toThrow();
  }
  f.save();
  vi.stubEnv("MX_AGENT_CONVERSATION_MODEL_PROVIDER", undefined);
  vi.stubEnv("MX_AGENT_CONVERSATION_MODEL_ORIGIN", undefined);
  vi.stubEnv("MX_AGENT_FIX_MODEL_PROVIDER", "chat");
  vi.stubEnv("MX_AGENT_FIX_MODEL_ORIGIN", f.origin);
  expect(() => f.adapter.profile("local-model")).toThrow();
  expect(f.adapter.profile("evidence")).toBe("evidence:v1");
  expect(f.requests).toHaveLength(0);
  expect(f.vault.get).not.toHaveBeenCalled();
});
it("missing, denied or cancelled native confirmation sends zero bytes and reads no Vault secret", async () => {
  const missing = await fixture({ noConfirm: true });
  await expect(missing.adapter.answer(missing.input())).rejects.toMatchObject({
    code: "E_PERMISSION",
  });
  const denied = await fixture({ confirm: async () => false });
  await expect(denied.adapter.answer(denied.input())).rejects.toMatchObject({
    code: "E_PERMISSION",
  });
  const controller = new AbortController();
  let started!: () => void;
  const waiting = new Promise<void>((r) => {
    started = r;
  });
  let finish!: (v: boolean) => void;
  const cancelled = await fixture({
    confirm: async () => {
      started();
      return new Promise((r) => {
        finish = r;
      });
    },
  });
  const pending = cancelled.adapter.answer(
    cancelled.input("local-model", { signal: controller.signal }),
  );
  await waiting;
  controller.abort();
  await expect(pending).rejects.toThrow();
  finish(true);
  for (const f of [missing, denied, cancelled]) {
    expect(f.vault.get).not.toHaveBeenCalled();
    expect(f.requests).toHaveLength(0);
  }
});
it("rechecks the pinned profile after native confirmation, after Vault, and after receiving data", async () => {
  const first = await fixture({
    confirm: async () => {
      first.save({ model: "changed" });
      return true;
    },
  });
  await expect(first.adapter.answer(first.input())).rejects.toMatchObject({ code: "E_CONFLICT" });
  expect(first.requests).toHaveLength(0);
  expect(first.vault.get).not.toHaveBeenCalled();
  const second = await fixture();
  second.vault.get.mockImplementationOnce(async () => {
    second.save({ model: "changed" });
    return "local-dummy-key";
  });
  await expect(second.adapter.answer(second.input())).rejects.toMatchObject({ code: "E_CONFLICT" });
  expect(second.requests).toHaveLength(0);
  expect(second.vault.get).toHaveBeenCalledTimes(1);
  const third = await fixture({
    reply: () => {
      third.save({ model: "changed" });
      return {};
    },
  });
  await expect(third.adapter.answer(third.input())).rejects.toMatchObject({ code: "E_CONFLICT" });
  expect(third.requests).toHaveLength(1);
});
it("no retries or implicit fallback on transport failures, wrong model, free-form output, fake citations, or extra fields", async () => {
  const replies: Result[] = [
    { code: 503 },
    { model: "other" },
    { answer: "just run shell" },
    { answer: '{"keys":["unknown"]}' },
    { answer: '{"keys":["f0"],"suggestedStage":"repair"}' },
    { answer: '{"keys":["f0"],"citations":[{"id":"forged"}]}' },
  ];
  const f = await fixture({ reply: (n) => replies[n - 1] });
  for (const [i] of replies.entries()) {
    await expect(f.adapter.answer(f.input())).rejects.toMatchObject({
      code: i === 0 ? "E_SERVER" : "E_VALIDATION",
    });
    expect(f.requests).toHaveLength(i + 1);
  }
  expect(f.confirm).toHaveBeenCalledTimes(replies.length);
  expect(f.requests.every((x) => x.url === "/v1/chat/completions")).toBe(true);
});
it("secrets in input or prior questions never reach a native approval or HTTP request", async () => {
  const f = await fixture();
  for (const q of [
    "证据 password=private",
    "evidence from /Users/private/data",
    "Bearer private-data 证据",
  ]) {
    await expect(f.adapter.answer(f.input("local-model", { question: q }))).rejects.toThrow();
    await expect(
      f.adapter.answer(
        f.input("local-model", {
          history: [
            {
              question: q,
              turnId: "p",
              seq: 1,
              createdAt: "",
              useHistory: false,
              status: "completed",
            },
          ],
        }),
      ),
    ).rejects.toThrow();
  }
  expect(f.requests).toHaveLength(0);
  expect(f.vault.get).not.toHaveBeenCalled();
  expect(f.confirm).not.toHaveBeenCalled();
});

it("cancels a stalled Vault lookup without waiting on an unrelated credential operation or dispatching late", async () => {
  const f = await fixture(),
    controller = new AbortController();
  let start!: () => void;
  const waiting = new Promise<void>((r) => {
    start = r;
  });
  let finish!: (v: string) => void;
  f.vault.get.mockImplementationOnce(() => {
    start();
    return new Promise((r) => {
      finish = r;
    });
  });
  const result = f.adapter.answer(f.input("local-model", { signal: controller.signal }));
  await waiting;
  controller.abort();
  await expect(result).rejects.toThrow();
  finish("local-dummy-key");
  await new Promise((r) => setImmediate(r));
  expect(f.requests).toHaveLength(0);
});
