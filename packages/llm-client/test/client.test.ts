import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LlmClient } from "../src/client";
import type { ChatMessage } from "../src/types";

let server: http.Server;
let base = "";
let failNext = false;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      if (req.url?.includes("/v1/messages")) {
        if (failNext) {
          failNext = false;
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "claude-mock",
            content: [{ type: "text", text: "anthropic-ok" }],
            usage: { input_tokens: 3, output_tokens: 2 },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-mock",
          choices: [{ message: { content: "openai-ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

const msgs: ChatMessage[] = [{ role: "user", content: "hi" }];

describe("LlmClient（S10）", () => {
  it("OpenAI 兼容 provider 一次 chat", async () => {
    const client = new LlmClient({
      providers: [
        {
          id: "gw",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: base + "/v1",
          apiKey: "plain-key",
        },
      ],
    });
    const r = await client.chat(msgs);
    expect(r.content).toBe("openai-ok");
    expect(r.providerId).toBe("gw");
    expect(r.usage.completionTokens).toBe(1);
  });

  it("Anthropic 协议 provider", async () => {
    const client = new LlmClient({
      providers: [{ id: "claude", kind: "api", protocol: "anthropic", baseUrl: base, apiKey: "k" }],
    });
    const r = await client.chat(msgs);
    expect(r.content).toBe("anthropic-ok");
  });

  it("降级链：主 provider 不可达自动切下一级", async () => {
    const client = new LlmClient({
      providers: [
        {
          id: "dead",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "k",
        },
        {
          id: "gw",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: base + "/v1",
          apiKey: "k",
        },
      ],
      defaultProviderId: "dead",
      fallback: { enabled: true, providerIds: ["gw"], requireExplicitApproval: true },
    });
    const r = await client.chat(msgs, { retries: 0 });
    expect(r.ok === undefined && r.content).toBe("openai-ok");
    expect(r.providerId).toBe("gw");
    expect(r.fallbackUsed).toContain("dead");
  });

  it("默认只调用显式 provider，不静默跨厂商 fallback", async () => {
    const client = new LlmClient({
      providers: [
        {
          id: "dead-default",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: "http://127.0.0.1:1/v1",
        },
        {
          id: "working-but-not-selected",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: base + "/v1",
        },
      ],
      defaultProviderId: "dead-default",
    });
    await expect(client.chat(msgs, { retries: 0 })).rejects.toThrow("全部 provider 失败");
  });

  it("重试：首次 500 第二次成功", async () => {
    failNext = true;
    const client = new LlmClient({
      providers: [{ id: "claude", kind: "api", protocol: "anthropic", baseUrl: base, apiKey: "k" }],
    });
    const r = await client.chat(msgs, { retries: 1 });
    expect(r.content).toBe("anthropic-ok");
  });

  it("合规开关：allowExternalApi=false 拒绝官方域名（无 baseUrl）", async () => {
    const client = new LlmClient({
      providers: [{ id: "official", kind: "api", protocol: "anthropic", apiKey: "k" }],
      allowExternalApi: false,
    });
    await expect(client.chat(msgs)).rejects.toThrow();
  });

  it("默认拒绝未明确允许的未知公网端点", async () => {
    const client = new LlmClient({
      providers: [
        {
          id: "unknown-public",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: "https://unknown-public.example/v1",
        },
      ],
    });
    await expect(client.chat(msgs, { retries: 0 })).rejects.toThrow("直连未开启");
  });

  it("CLI provider：node 脚本输出 JSON 解析", async () => {
    const script = "console.log(JSON.stringify({ result: 'cli-ok' }))";
    const client = new LlmClient({
      providers: [{ id: "cli", kind: "cli", command: process.execPath, args: ["-e", script] }],
    });
    const r = await client.chat(msgs);
    expect(r.content).toBe("cli-ok");
  });

  it("vault 引用注入 apiKey", async () => {
    const client = new LlmClient({
      providers: [
        {
          id: "gw",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: base + "/v1",
          apiKey: "vault://key",
        },
      ],
      resolveVault: async (ref) => (ref === "vault://key" ? "resolved" : ""),
    });
    const r = await client.chat(msgs);
    expect(r.content).toBe("openai-ok");
  });
});
