import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderProfileStore,
  type LlmConfig,
  type ProviderProfile,
  type ProviderProfileSnapshot,
  type Vault,
} from "@jira/core-config";

const captures = vi.hoisted(() => ({ codex: vi.fn(), claude: vi.fn() }));
vi.mock("@jira/agent-runtime", () => ({
  CodexSdkRuntime: class {
    id = "codex-local";
    constructor(options: unknown) {
      captures.codex(options);
    }
  },
  ClaudeAgentSdkRuntime: class {
    id = "claude-agent-sdk";
    constructor(options: unknown) {
      captures.claude(options);
    }
  },
}));
import {
  applicationSkillProviderStore,
  createApplicationSkillSdkProvider,
  saveApplicationSkillProvider,
} from "../src/application-skill-provider";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function fixture(runtime: ProviderProfile["runtime"] = "codex-sdk") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-sdk-provider-"));
  directories.push(home);
  const profile: ProviderProfile = {
    id: "selected-provider",
    name: "Selected provider",
    source: "native-config",
    transport: "none",
    runtime,
    providerName: runtime === "codex-sdk" ? "codex-local" : "claude-agent-sdk",
    revision: 2,
    configHash: "a".repeat(64),
    enabled: true,
    credentialRef: "vault://app-key",
    model: "configured-model",
  };
  const snapshot = {
    profileId: profile.id,
    profileRevision: profile.revision,
    configHash: profile.configHash,
  } as ProviderProfileSnapshot;
  const vault: Vault = {
    get: vi.fn(async () => "app-provider-key"),
    set: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(async () => []),
  };
  return { home, profile, snapshot, vault };
}

describe("host-selected Skill SDK credentials", () => {
  it("configures an SDK Profile with a Vault-only secret and a renderer-safe response", async () => {
    const { home, vault } = fixture();
    const file = path.join(home, "profiles.json");
    const saved = await saveApplicationSkillProvider(file, vault, {
      id: "app-codex",
      name: "App Codex",
      runtime: "codex-sdk",
      enabled: true,
      model: "configured-model",
      apiKey: "never-persist-this-key",
    });
    expect(saved).toEqual({
      id: "app-codex",
      name: "App Codex",
      runtime: "codex-sdk",
      enabled: true,
    });
    expect(vault.set).toHaveBeenCalledWith(
      expect.stringMatching(/^application-skill-app-codex-/),
      "never-persist-this-key",
    );
    expect(fs.readFileSync(file, "utf8")).not.toContain("never-persist-this-key");
    expect(new ProviderProfileStore(file).get(saved.id)?.credentialRef).toMatch(/^vault:\/\//);
  });

  it("never replaces a Model Transport with an SDK Profile or accepts embedded endpoint credentials", async () => {
    const { home, vault, profile } = fixture("none");
    const file = path.join(home, "profiles.json");
    profile.transport = "openai-compatible";
    new ProviderProfileStore(file).save(profile);
    await expect(
      saveApplicationSkillProvider(file, vault, {
        id: profile.id,
        name: "SDK",
        runtime: "codex-sdk",
        enabled: false,
      }),
    ).rejects.toThrow("Model Transport");
    await expect(
      saveApplicationSkillProvider(file, vault, {
        id: "invalid-endpoint",
        name: "SDK",
        runtime: "codex-sdk",
        enabled: true,
        endpoint: "https://user:password@example.com",
      }),
    ).rejects.toThrow("endpoint");
    expect(vault.set).not.toHaveBeenCalled();
  });

  it("rejects ambiguous credentials and permits an explicit local proxy", async () => {
    const { home, vault } = fixture();
    const file = path.join(home, "profiles.json");
    await expect(
      saveApplicationSkillProvider(file, vault, {
        id: "sdk",
        name: "SDK",
        runtime: "claude-agent-sdk",
        enabled: true,
        apiKey: "key",
        credentialRef: "vault://other",
      }),
    ).rejects.toThrow("不能同时");
    await expect(
      saveApplicationSkillProvider(file, vault, {
        id: "sdk",
        name: "SDK",
        runtime: "claude-agent-sdk",
        enabled: true,
      }),
    ).rejects.toThrow("凭证");
    await expect(
      saveApplicationSkillProvider(file, vault, {
        id: "local-sdk",
        name: "Local SDK",
        runtime: "claude-agent-sdk",
        enabled: true,
        endpoint: "http://127.0.0.1:18888",
      }),
    ).resolves.toHaveProperty("enabled", true);
  });

  it("configures a keyless local Codex proxy as a Responses provider without consumer OpenAI authentication", async () => {
    const { profile, snapshot, vault, home } = fixture();
    profile.source = "local-proxy";
    profile.endpoint = "http://127.0.0.1:18888/v1";
    delete profile.credentialRef;
    await createApplicationSkillSdkProvider(profile, snapshot, vault, home);
    expect(captures.codex).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          model_provider: "workflow",
          model_providers: {
            workflow: expect.objectContaining({
              wire_api: "responses",
              requires_openai_auth: false,
            }),
          },
        }),
      }),
    );
  });

  it("does not overwrite an SDK Profile when synchronizing a same-id model transport", () => {
    const { home, profile } = fixture();
    const file = path.join(home, "profiles.json");
    new ProviderProfileStore(file).save(profile);
    const config: LlmConfig = {
      default: profile.id,
      providers: [
        {
          id: profile.id,
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: "http://127.0.0.1:18000/v1",
          model: "transport-model",
          apiKey: "vault://model-key",
        },
      ],
    };
    const selected = applicationSkillProviderStore(file, config).createSnapshot(profile.id);
    expect(selected.runtime).toBe("codex-sdk");
    expect(new ProviderProfileStore(file).get(profile.id)?.runtime).toBe("codex-sdk");
  });

  it("can select a configured SDK Profile without any unrelated LLM transport", () => {
    const { home, profile } = fixture();
    const file = path.join(home, "profiles.json");
    new ProviderProfileStore(file).save(profile);
    expect(applicationSkillProviderStore(file).resolveActive(profile.id).runtime).toBe("codex-sdk");
  });

  it("resolves the exact Vault reference and isolates Codex from consumer configuration", async () => {
    vi.stubEnv("UNRELATED_PROVIDER_SECRET", "never-inherit");
    vi.stubEnv("CODEX_HOME", "/personal/codex-home");
    const { profile, snapshot, vault, home } = fixture();
    const provider = await createApplicationSkillSdkProvider(profile, snapshot, vault, home);
    expect(provider?.id).toBe("codex-local");
    expect(vault.get).toHaveBeenCalledWith("app-key");
    const options = captures.codex.mock.calls[0][0];
    expect(options).toMatchObject({
      apiKey: "app-provider-key",
      config: { model: "configured-model" },
      env: { CODEX_HOME: path.join(home, "agent-runtimes", profile.id) },
    });
    expect(options.env).not.toHaveProperty("UNRELATED_PROVIDER_SECRET");
    expect(options.env.CODEX_HOME).not.toBe("/personal/codex-home");
  });

  it("configures Claude with explicit API credentials and disables project settings", async () => {
    const { profile, snapshot, vault, home } = fixture("claude-agent-sdk");
    await createApplicationSkillSdkProvider(profile, snapshot, vault, home);
    expect(captures.claude).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { kind: "api-key", apiKey: "app-provider-key" },
        model: "configured-model",
        settingSources: [],
        configDirectory: path.join(home, "agent-runtimes", profile.id),
      }),
    );
  });

  it("allows an explicitly selected local proxy without falling back to consumer OAuth", async () => {
    const { profile, snapshot, vault, home } = fixture("claude-agent-sdk");
    profile.source = "local-proxy";
    profile.endpoint = "http://127.0.0.1:18888";
    delete profile.credentialRef;
    await createApplicationSkillSdkProvider(profile, snapshot, vault, home);
    expect(vault.get).not.toHaveBeenCalled();
    expect(captures.claude).toHaveBeenCalledWith(
      expect.objectContaining({ auth: { kind: "local-proxy", baseUrl: profile.endpoint } }),
    );
  });

  it("fails closed on missing or non-Vault credentials", async () => {
    const { profile, snapshot, vault, home } = fixture();
    delete profile.credentialRef;
    await expect(createApplicationSkillSdkProvider(profile, snapshot, vault, home)).rejects.toThrow(
      "凭证",
    );
    profile.credentialRef = "plaintext-key";
    await expect(createApplicationSkillSdkProvider(profile, snapshot, vault, home)).rejects.toThrow(
      "Vault",
    );
    expect(captures.codex).not.toHaveBeenCalled();
  });

  it("rejects changed or disabled profiles after snapshot capture", async () => {
    const { profile, snapshot, vault, home } = fixture();
    await expect(
      createApplicationSkillSdkProvider({ ...profile, revision: 3 }, snapshot, vault, home),
    ).rejects.toThrow("Profile");
    await expect(
      createApplicationSkillSdkProvider({ ...profile, enabled: false }, snapshot, vault, home),
    ).rejects.toThrow("Profile");
    expect(vault.get).not.toHaveBeenCalled();
  });

  it("does not construct an SDK for normal model transports", async () => {
    const { profile, snapshot, vault, home } = fixture("none");
    expect(await createApplicationSkillSdkProvider(profile, snapshot, vault, home)).toBeUndefined();
    expect(vault.get).not.toHaveBeenCalled();
  });
});
