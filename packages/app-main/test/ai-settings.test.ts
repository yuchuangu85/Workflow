import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FileVault, llmProviderFromProfile, ProviderProfileStore } from "@jira/core-config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiSettingsService, registerAiSettingsHandlers } from "../src/ai-settings";
import { createConfiguredAgentToolLoop } from "../src/configured-agent-tool-loop";
import { AgentService } from "../src/agent-service";

const FAKE_KEY = "fixture-key-never-export-this";
const manual = {
  name: "Pi local",
  agent: "pi",
  protocol: "openai-compatible",
  baseUrl: "http://127.0.0.1:11111/v1",
  model: "test-model",
};
let root: string;
let options: ConstructorParameters<typeof AiSettingsService>[0];
let service: AiSettingsService;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "workflow-ai-settings-"));
  options = {
    profilesFile: path.join(root, "provider-profiles.json"),
    selectionFile: path.join(root, "ai-selection.json"),
    vault: new FileVault(path.join(root, "vault")),
  };
  service = new AiSettingsService(options);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("AI settings", () => {
  it("projects only connection fields and persists selection and encrypted credentials separately", async () => {
    const buffer = await service.save({ ...manual, apiKey: FAKE_KEY });
    const id = buffer.profiles[0]!.id;
    expect(buffer).toEqual({ selectedId: null, profiles: [{ ...manual, id, hasApiKey: true }] });
    const entry = (await options.vault.list())[0]!;
    expect(await options.vault.get(entry)).toBe(FAKE_KEY);
    const vaultDir = path.join(root, "vault");
    for (const file of readdirSync(vaultDir)) {
      expect(readFileSync(path.join(vaultDir, file)).includes(Buffer.from(FAKE_KEY))).toBe(false);
    }
    expect(readFileSync(options.profilesFile, "utf8")).not.toContain(FAKE_KEY);
    await service.select({ id });
    const reopened = new AiSettingsService(options);
    expect(reopened.selectedId()).toBe(id);
    expect(await reopened.remove({ id })).toEqual({ selectedId: null, profiles: [] });
    expect(await options.vault.list()).toEqual([]);
    expect(() => reopened.llm(id)).toThrow(/不可用/);
  });

  it("binds an opaque import token to its endpoint, Agent and protocol and permits only a single successful use", async () => {
    service = new AiSettingsService({
      ...options,
      detect: () => ({
        agent: "pi",
        protocol: "openai-compatible",
        baseUrl: manual.baseUrl,
        model: manual.model,
        apiKey: FAKE_KEY,
        warnings: [],
      }),
    });
    const found = service.detect({ agent: "pi" });
    expect(found).toMatchObject({ hasApiKey: true, importToken: expect.any(String) });
    expect(JSON.stringify(found)).not.toContain(FAKE_KEY);
    const draft = { ...manual, importToken: found.importToken };
    await expect(
      service.save({ ...draft, baseUrl: "http://localhost:3000/v1" }),
    ).rejects.toMatchObject({ code: "E_CONFLICT" });
    await expect(service.save({ ...draft, agent: "codex" })).rejects.toMatchObject({
      code: "E_CONFLICT",
    });
    await expect(service.save({ ...draft, protocol: "anthropic" })).rejects.toMatchObject({
      code: "E_CONFLICT",
    });
    await service.save(draft);
    await expect(service.save(draft)).rejects.toMatchObject({ code: "E_CONFLICT" });
  });

  it("stores a detected Claude gateway credential in Vault and sends it as Bearer after reload", async () => {
    const seen: Array<{ path?: string; authorization?: string; apiKey: unknown }> = [];
    const server = createServer((req, res) => {
      seen.push({
        path: req.url,
        authorization: req.headers.authorization,
        apiKey: req.headers["x-api-key"],
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ content: [{ type: "text", text: "OK" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No loopback fixture");
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const data = {
        name: "Claude Gateway",
        agent: "claude",
        protocol: "anthropic",
        baseUrl,
        model: "fixture-model",
      } as const;
      service = new AiSettingsService({
        ...options,
        detect: () => ({ ...data, apiKey: FAKE_KEY, credentialScheme: "bearer", warnings: [] }),
      });
      const detected = service.detect({ agent: "claude" });
      expect(detected).toMatchObject({ hasApiKey: true, credentialScheme: "bearer" });
      expect(JSON.stringify(detected)).not.toContain(FAKE_KEY);
      await expect(
        service.save({ ...data, baseUrl: `${baseUrl}/other`, importToken: detected.importToken }),
      ).rejects.toMatchObject({ code: "E_CONFLICT" });
      const saved = (await service.save({ ...data, importToken: detected.importToken }))
        .profiles[0]!;
      expect(saved).toMatchObject({ hasApiKey: true, credentialScheme: "bearer" });
      expect(readFileSync(options.profilesFile, "utf8")).not.toContain(FAKE_KEY);
      service = new AiSettingsService(options);
      const profile = new ProviderProfileStore(options.profilesFile).get(saved.id)!;
      expect(llmProviderFromProfile(profile).credentialScheme).toBe("bearer");
      expect(service.llm(saved.id).providers[0]?.credentialScheme).toBe("bearer");
      await service.save({ ...data, id: saved.id, name: "Renamed" });
      await expect(service.test({ id: saved.id })).resolves.toEqual({ ok: true });
      expect(seen).toEqual([
        { path: "/v1/messages", authorization: `Bearer ${FAKE_KEY}`, apiKey: undefined },
      ]);
      await service.save({ ...data, id: saved.id, apiKey: "manual-x-api-key" });
      expect(service.llm(saved.id).providers[0]?.credentialScheme).toBeUndefined();
      await expect(service.test({ id: saved.id })).resolves.toEqual({ ok: true });
      expect(seen[1]).toEqual({
        path: "/v1/messages",
        authorization: undefined,
        apiKey: "manual-x-api-key",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("expires detected credentials and requires consent for a non-loopback destination", async () => {
    let time = 0;
    const baseUrl = "https://gateway.example/v1";
    service = new AiSettingsService({
      ...options,
      now: () => time,
      detect: () => ({
        agent: "codex",
        protocol: "openai-responses",
        baseUrl,
        apiKey: FAKE_KEY,
        warnings: [],
      }),
    });
    const found = service.detect({ agent: "codex" });
    const draft = {
      ...manual,
      baseUrl,
      agent: "codex",
      protocol: "openai-responses",
      importToken: found.importToken,
    };
    await expect(service.save(draft)).rejects.toMatchObject({ code: "E_PERMISSION" });
    time += 5 * 60_000;
    await expect(service.save({ ...draft, allowExternal: true })).rejects.toMatchObject({
      code: "E_CONFLICT",
    });
    const result = await service.save({
      ...draft,
      importToken: undefined,
      apiKey: FAKE_KEY,
      allowExternal: true,
    });
    const id = result.profiles[0]!.id;
    expect(service.llm(id)).toMatchObject({
      default: id,
      allowExternalApi: true,
      allowedExternalOrigins: ["https://gateway.example"],
    });
    await expect(
      service.save({
        ...draft,
        importToken: undefined,
        id,
        baseUrl: "https://other.example",
        allowExternal: true,
      }),
    ).rejects.toMatchObject({ code: "E_AUTH" });
    await expect(
      service.save({
        ...manual,
        baseUrl: "https://gateway.example/v1?token=opaque",
        allowExternal: true,
      }),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    const restricted = new AiSettingsService({ ...options, allowedOrigins: () => [] });
    expect(() => restricted.llm(id)).toThrow(/允许列表/);
  });

  it("pins previous tasks to their original profile and refuses to send after an edit", async () => {
    const one = (await service.save(manual)).profiles[0]!;
    const two = (
      await service.save({ ...manual, name: "other", model: "other-model" })
    ).profiles.find((entry) => entry.id !== one.id)!;
    await service.select({ id: one.id });
    const snap = new ProviderProfileStore(options.profilesFile).createSnapshot(
      service.selectedId()!,
    );
    await service.select({ id: two.id });
    expect(service.llm(snap.profileId, snap.configHash).providers[0]!.model).toBe(manual.model);
    await service.save({ ...manual, id: one.id, model: "replacement" });
    expect(() => service.llm(snap.profileId, snap.configHash)).toThrow(/已修改/);
  });

  it("uses the captured connection for an Agent analysis even when another default is selected", async () => {
    const requests: unknown[] = [];
    const fetch = vi.fn(async (_url, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                agentId: "fixture-agent",
                hypotheses: [],
                suspects: [],
                confidence: 0.8,
                evidenceRefs: ["summary"],
              }),
            },
          },
        ],
      });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const first = (await service.save(manual)).profiles[0]!;
      await service.select({ id: first.id });
      const profile = new ProviderProfileStore(options.profilesFile).createSnapshot(first.id);
      const second = (await service.save({ ...manual, model: "another-model" })).profiles.find(
        (entry) => entry.id !== first.id,
      )!;
      await service.select({ id: second.id });
      const agents = new AgentService(
        path.join(root, "agents"),
        path.join(root, "agents-state.json"),
        {
          resolveToolLoop: (snapshot) =>
            snapshot &&
            createConfiguredAgentToolLoop(
              { version: 1, llm: service.llm(snapshot.profileId, snapshot.configHash) },
              path.join(root, "config.json"),
              options.vault,
              root,
            ),
        },
      );
      agents.save({
        agentManifest: 1,
        id: "fixture-agent",
        name: "Fixture agent",
        version: "1.0.0",
        description: "AI settings fixture",
        category: ["business"],
        match: {},
        handoff: { accepts: [], emits: [] },
        parallelizable: false,
        prompt: "Return a structured analysis.",
      });
      await expect(
        agents.analyze(
          {
            taskId: "fixture-task",
            ticket: { key: "MX-1", title: "fixture" },
            evidence: { summary: "fixture only" },
            providerProfileSnapshot: profile,
          },
          ["fixture-agent"],
        ),
      ).resolves.toMatchObject([{ agentId: "fixture-agent" }]);
      expect(requests).toMatchObject([{ model: manual.model }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends only a synthetic probe on Test and creates an isolated host tool loop for the selected profile", async () => {
    const seen: Array<{ path?: string; auth?: string; payload: unknown }> = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const bytes of request) body += String(bytes);
      seen.push({
        path: request.url,
        auth: request.headers.authorization,
        payload: JSON.parse(body),
      });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No mock server address");
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      const audit = vi.fn();
      service = new AiSettingsService({ ...options, onLlmAudit: audit });
      const id = (await service.save({ ...manual, baseUrl, apiKey: FAKE_KEY })).profiles[0]!.id;
      await service.save({ ...manual, name: "inactive" });
      const handles = new Map<string, (event: unknown, payload: unknown) => unknown>();
      registerAiSettingsHandlers(
        { handle: (channel, listener) => void handles.set(channel, listener) },
        service,
      );
      await expect(handles.get("aiSettings.test")!(undefined, { id })).resolves.toEqual({
        ok: true,
      });
      expect(seen).toEqual([
        {
          path: "/v1/chat/completions",
          auth: `Bearer ${FAKE_KEY}`,
          payload: {
            model: manual.model,
            messages: [{ role: "user", content: "Reply with only OK." }],
          },
        },
      ]);
      expect(audit.mock.calls.some(([event]) => event.type === "llm.egress")).toBe(true);
      expect(JSON.stringify(audit.mock.calls)).not.toContain(FAKE_KEY);
      await service.select({ id });
      const loop = createConfiguredAgentToolLoop(
        { version: 1, llm: service.llm(service.selectedId()!) },
        path.join(root, "config.json"),
        options.vault,
        root,
      );
      expect(loop?.providerId).toBe(id);
      expect(loop?.llm?.listProviders()).toEqual([id]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
