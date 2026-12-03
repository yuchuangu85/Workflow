import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ProviderProfileStore,
  nativeProviderProfiles,
  providerProfileFromLlmProvider,
  llmProviderFromProfile,
  stableConfigHash,
} from "../src/provider-profile";

describe("Provider/Profile model", () => {
  it("separates Model Transport from Agent Runtime and records native metadata", () => {
    const [profile] = nativeProviderProfiles({
      default: "gateway",
      providers: [
        {
          id: "gateway",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: "http://127.0.0.1:8787/v1",
          apiKey: "vault://gateway-key",
          model: "reasoning-model",
          sdkVersion: "transport-1.0.0",
        },
      ],
    });
    expect(profile).toMatchObject({
      id: "gateway",
      source: "native-config",
      transport: "openai-compatible",
      runtime: "none",
      credentialRef: "vault://gateway-key",
      sdkVersion: "transport-1.0.0",
    });
    expect(() => providerProfileFromLlmProvider({ id: "legacy", kind: "sdk" } as never)).toThrow(
      "旧版 sdk Provider 已废弃",
    );
    expect(() =>
      providerProfileFromLlmProvider({
        id: "plaintext",
        kind: "api",
        protocol: "openai-compatible",
        apiKey: "not-a-vault-ref",
      }),
    ).toThrow("apiKey 必须是 vault:// 引用");
  });

  it("reopens native Responses profiles without losing their protocol or endpoint", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-responses-profile-"));
    const file = path.join(dir, "profiles.json");
    try {
      const official = {
        id: "official-responses",
        kind: "api" as const,
        protocol: "openai-responses" as const,
        model: "reasoning-model",
        apiKey: "vault://responses-key",
      };
      const proxy = {
        ...official,
        id: "proxy-responses",
        baseUrl: "http://127.0.0.1:8787/v1",
      };
      const drafts = nativeProviderProfiles({ default: official.id, providers: [official, proxy] });
      new ProviderProfileStore(file, drafts);
      const reopened = new ProviderProfileStore(file);
      for (const provider of [official, proxy]) {
        const profile = reopened.resolveActive(provider.id);
        expect(profile.transport).toBe("openai-responses");
        expect(llmProviderFromProfile(profile)).toMatchObject(provider);
        expect(llmProviderFromProfile(profile).baseUrl).toBe(
          provider.id === proxy.id ? proxy.baseUrl : undefined,
        );
        expect(reopened.createSnapshot(provider.id).transport).toBe("openai-responses");
      }
    } finally {
      // Only the two files created by the store/test are in this temporary directory.
      fs.rmSync(file, { force: true });
      fs.rmdirSync(dir);
    }
  });

  it("preserves configured CLI transport fields through profile conversion", () => {
    const provider = {
      id: "cli",
      kind: "cli" as const,
      command: "/usr/local/bin/claude",
      args: ["--model", "sonnet"],
      model: "sonnet",
      cliVersion: "1.0.0",
      cliInputFormat: "messages-json" as const,
      cliOutputFormat: "claude-json" as const,
      cliPromptArgument: false,
    };
    const profile = providerProfileFromLlmProvider(provider);
    expect(
      llmProviderFromProfile({ ...profile, revision: 1, configHash: "a".repeat(64) }),
    ).toMatchObject(provider);
  });

  it("hashes public configuration deterministically without secret values", () => {
    const first = stableConfigHash({ b: 2, a: 1, apiKey: "first-secret" });
    const second = stableConfigHash({ apiKey: "second-secret", a: 1, b: 2 });
    expect(first).toBe(second);
    expect(first).toHaveLength(64);
  });

  it("persists source, revision, hash and expiration while keeping imported profiles sanitized", () => {
    const file = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "mx-provider-profile-")),
      "profiles.json",
    );
    const store = new ProviderProfileStore(file);
    const initial = store.import({
      id: "local-claude",
      name: "Claude Local Proxy",
      source: "local-proxy",
      transport: "anthropic",
      runtime: "none",
      providerName: "claude",
      endpoint: "http://127.0.0.1:8317/v1",
      model: "claude-sonnet",
      enabled: true,
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    expect(initial.revision).toBe(1);
    expect(initial.configHash).toHaveLength(64);
    expect(store.resolveActive("local-claude", new Date("2029-01-01T00:00:00.000Z")).id).toBe(
      "local-claude",
    );
    expect(() => store.resolveActive("local-claude", new Date("2031-01-01T00:00:00.000Z"))).toThrow(
      "已过期",
    );

    const changed = store.import({
      ...initial,
      model: "claude-opus",
      revision: undefined,
      configHash: undefined,
    });
    expect(changed.revision).toBe(2);
    expect(changed.configHash).not.toBe(initial.configHash);

    expect(() =>
      store.import({
        id: "unsafe",
        name: "unsafe",
        source: "imported-profile",
        transport: "anthropic",
        runtime: "none",
        providerName: "claude",
        enabled: true,
        token: "must-not-be-copied",
      } as never),
    ).toThrow("敏感字段");
    expect(fs.readFileSync(file, "utf8")).not.toContain("must-not-be-copied");
  });

  it("rejects remote local proxies and freezes an explicit single-provider fallback policy", () => {
    const file = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "mx-provider-profile-")),
      "profiles.json",
    );
    const store = new ProviderProfileStore(file, [
      {
        id: "primary",
        name: "Primary",
        source: "native-config",
        transport: "openai-compatible",
        runtime: "none",
        providerName: "primary",
        endpoint: "http://127.0.0.1:9000/v1",
        enabled: true,
      },
      {
        id: "backup",
        name: "Backup",
        source: "native-config",
        transport: "anthropic",
        runtime: "none",
        providerName: "backup",
        endpoint: "http://127.0.0.1:9001",
        enabled: true,
      },
    ]);
    expect(() =>
      store.import({
        id: "remote-proxy",
        name: "remote",
        source: "local-proxy",
        transport: "openai-compatible",
        runtime: "none",
        providerName: "remote",
        endpoint: "https://proxy.example.com",
        enabled: true,
      }),
    ).toThrow("回环地址");
    const snapshot = store.createSnapshot("primary", {
      permissions: ["read"],
      mcpTools: ["source.read", "source.read"],
      externalDataBoundary: { network: false },
      fallback: { enabled: true, providerIds: ["backup"], requireExplicitApproval: true },
    });
    expect(snapshot).toMatchObject({
      profileRevision: 1,
      permissions: ["read"],
      mcpTools: ["source.read"],
      fallback: { enabled: true, providerIds: ["backup"], requireExplicitApproval: true },
      externalDataBoundary: { jira: true, logs: true, source: true, network: false },
    });
    const updated = store.save({
      ...store.get("primary")!,
      model: "new-model",
      revision: undefined,
      configHash: undefined,
    });
    expect(updated.revision).toBe(2);
    expect(snapshot.profileRevision).toBe(1);
    expect(snapshot.configHash).not.toBe(updated.configHash);

    expect(() => (snapshot.fallback.providerIds as string[]).push("unexpected")).toThrow();
    expect(snapshot.fallback.providerIds).toEqual(["backup"]);
    expect(snapshot.expiresAt).toBeUndefined();
  });

  it("rejects tampered persisted hashes and revisions", () => {
    const file = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "mx-provider-profile-")),
      "profiles.json",
    );
    const store = new ProviderProfileStore(file);
    const saved = store.import({
      id: "tamper-check",
      name: "Tamper Check",
      source: "imported-profile",
      transport: "openai-compatible",
      runtime: "none",
      providerName: "gateway",
      endpoint: "http://127.0.0.1:8787/v1",
      enabled: true,
    });
    const tampered = JSON.parse(fs.readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
    tampered[0].model = "changed-without-new-hash";
    fs.writeFileSync(file, JSON.stringify(tampered));
    expect(new ProviderProfileStore(file).get(saved.id)).toBeUndefined();
  });
});
