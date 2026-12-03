import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectLocalAiConnection } from "../src/ai-local-connection";

const roots: string[] = [];
function fixture(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "workflow-ai-local-")));
  roots.push(root);
  return root;
}
function write(root: string, relative: string, content: string | object): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("detectLocalAiConnection", () => {
  it("detects the selected Codex Responses provider without using other providers or config layers", () => {
    const home = fixture();
    write(
      home,
      "custom/config.toml",
      `model = "gpt-test"
model_provider = "corp.proxy"
[model_providers."corp.proxy"]
base_url = "https://api.example.test/v1/" # comment
wire_api = 'responses'
env_key = "CORP_API_KEY"
[model_providers.other]
base_url = "https://ignored.example.test"
env_key = "IGNORED_KEY"
[projects.workspace]
model = "ignored"
`,
    );
    write(home, ".codex/config.toml", 'model = "default-dir"');
    expect(
      detectLocalAiConnection("codex", {
        homeDir: home,
        env: {
          CODEX_HOME: path.join(home, "custom"),
          CORP_API_KEY: "corp-key",
          IGNORED_KEY: "wrong-key",
        },
      }),
    ).toEqual({
      agent: "codex",
      protocol: "openai-responses",
      baseUrl: "https://api.example.test/v1",
      model: "gpt-test",
      apiKey: "corp-key",
      warnings: [],
    });
  });

  function codexProxy(home: string, endpoint: string, auth: string): void {
    write(
      home,
      ".codex/config.toml",
      `model_provider = "local"
[model_providers.local]
base_url = "${endpoint}"
wire_api = "responses"
requires_openai_auth = true
${auth}`,
    );
  }

  it("imports a literal Codex bearer token without reading auth.json or borrowing OpenAI credentials", () => {
    const home = fixture();
    // If read, the malformed auth file would generate a warning.
    write(home, ".codex/auth.json", "not-json");
    const endpoint = "http://127.0.0.1:8787/v1";
    codexProxy(home, endpoint, 'experimental_bearer_token = "fixture-codex-token"');
    const detect = (env: NodeJS.ProcessEnv = {}) =>
      detectLocalAiConnection("codex", { homeDir: home, env });
    for (const env of [{}, { OPENAI_API_KEY: "ambient-key" }]) {
      const result = detect(env);
      expect(result).toMatchObject({
        baseUrl: endpoint,
        apiKey: "fixture-codex-token",
        warnings: [],
      });
      expect(result).not.toHaveProperty("credentialScheme");
    }
    codexProxy(home, endpoint, "");
    const withoutToken = detect({ OPENAI_API_KEY: "ambient-key" });
    expect(withoutToken.apiKey).toBeUndefined();
    expect(withoutToken).toMatchObject({
      baseUrl: endpoint,
      warnings: [expect.stringContaining("not carried over")],
    });
  });

  it.each([
    [
      "https://proxy.example.test/v1",
      'experimental_bearer_token = "fixture-codex-token"',
      "explicit loopback",
    ],
    [
      "http://localhost.example.test/v1",
      'experimental_bearer_token = "fixture-codex-token"',
      "explicit loopback",
    ],
    ["http://localhost/v1", 'experimental_bearer_token = "${PROXY_TOKEN}"', "literal token"],
    [
      "http://localhost/v1",
      'experimental_bearer_token = "fixture-codex-token"\nenv_key = "PROXY_TOKEN"',
      "no env_key",
    ],
    ...[
      'auth = { command = "fixture-command" }',
      'aws = { region = "fixture-region" }',
      'http_headers = { Authorization = "fixture-header" }',
      'env_http_headers = { Authorization = "PROXY_TOKEN" }',
      'query_params = { key = "fixture-query" }',
    ].map((field) => [
      "http://localhost/v1",
      `experimental_bearer_token = "fixture-codex-token"\n${field}`,
      "custom auth",
    ]),
    [
      "http://localhost/v1",
      'experimental_bearer_token = "fixture-codex-token"\nhttp_headers.Authorization = "fixture-header"',
      "Could not read or parse",
    ],
  ])("rejects unsupported Codex bearer configurations for %s", (endpoint, auth, warning) => {
    const home = fixture();
    codexProxy(home, endpoint, auth);
    const result = detectLocalAiConnection("codex", {
      homeDir: home,
      env: { OPENAI_API_KEY: "ambient-key", PROXY_TOKEN: "env-key" },
    });
    expect(result.apiKey).toBeUndefined();
    expect(result).toMatchObject({
      baseUrl: "",
      warnings: [expect.stringContaining(warning)],
    });
    expect(result.warnings.join(" ")).not.toMatch(/fixture-|ambient-key|env-key/);
  });

  it("only uses Codex OPENAI_API_KEY, preferring env, and never reuses the saved key on a proxy", () => {
    const home = fixture();
    write(home, ".codex/auth.json", {
      OPENAI_API_KEY: "file-key",
      tokens: { access_token: "access", refresh_token: "refresh" },
    });
    const detect = (env: NodeJS.ProcessEnv = {}) =>
      detectLocalAiConnection("codex", { homeDir: home, env });
    expect(detect().apiKey).toBe("file-key");
    expect(detect({ OPENAI_API_KEY: "env-key" }).apiKey).toBe("env-key");
    const proxy = "https://proxy.example.test/v1";
    expect(detect({ OPENAI_BASE_URL: proxy })).toMatchObject({ baseUrl: proxy, apiKey: undefined });
    expect(detect({ OPENAI_BASE_URL: proxy, OPENAI_API_KEY: "paired-key" }).apiKey).toBe(
      "paired-key",
    );
    write(home, ".codex/config.toml", `openai_base_url = "${proxy}"`);
    expect(detect({ OPENAI_API_KEY: "env-key" }).apiKey).toBeUndefined();
    write(
      home,
      ".codex/config.toml",
      'model_provider = "corp"\n[model_providers.corp]\nbase_url = "https://proxy.example.test"\nwire_api = "chat"',
    );
    expect(detect()).toMatchObject({
      baseUrl: "",
      warnings: [expect.stringContaining("Responses")],
    });
    write(home, ".codex/config.toml", "");
    write(home, ".codex/auth.json", {
      tokens: { access_token: "access", refresh_token: "refresh" },
    });
    expect(detect().apiKey).toBeUndefined();
  });

  it("detects Claude user settings and only pairs the API key with its configured endpoint", () => {
    const home = fixture();
    const dir = path.join(home, "alternate");
    const endpoint = "https://gateway.example.test";
    const detect = (env: NodeJS.ProcessEnv = {}) =>
      detectLocalAiConnection("claude", { homeDir: home, env: { CLAUDE_CONFIG_DIR: dir, ...env } });
    write(dir, "settings.json", {
      model: "claude-test",
      env: { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_API_KEY: "paired-key" },
      apiKeyHelper: "secret-command",
    });
    const configured = detect();
    expect(configured).toMatchObject({
      protocol: "anthropic",
      baseUrl: endpoint,
      model: "claude-test",
      apiKey: "paired-key",
    });
    expect(configured.warnings).toEqual([expect.stringContaining("helpers")]);
    expect(configured.warnings.join(" ")).not.toContain("secret-command");
    expect(configured).not.toHaveProperty("credentialScheme");
    write(dir, "settings.json", { model: "claude-test" });
    expect(detect({ ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_API_KEY: "paired-env" })).toMatchObject(
      { baseUrl: endpoint, apiKey: "paired-env" },
    );
  });

  const claudeUrl = "http://[::1]:8787";
  const claudePair = {
    ANTHROPIC_BASE_URL: claudeUrl,
    ANTHROPIC_AUTH_TOKEN: "fixture-claude-token",
  };

  it.each([
    ["settings.json env", claudePair, {}],
    ["process env", {}, claudePair],
  ])("imports a Claude bearer token from a loopback pair in %s", (_source, settingsEnv, env) => {
    const home = fixture();
    write(home, ".claude/settings.json", { env: settingsEnv });
    expect(detectLocalAiConnection("claude", { homeDir: home, env })).toMatchObject({
      baseUrl: claudeUrl,
      apiKey: claudePair.ANTHROPIC_AUTH_TOKEN,
      credentialScheme: "bearer",
      warnings: [],
    });
  });

  it.each([
    {
      name: "remote URL",
      settingsEnv: { ...claudePair, ANTHROPIC_BASE_URL: "https://proxy.example.test" },
    },
    { name: "default URL", settingsEnv: { ANTHROPIC_AUTH_TOKEN: claudePair.ANTHROPIC_AUTH_TOKEN } },
    {
      name: "settings token with process URL",
      settingsEnv: { ANTHROPIC_AUTH_TOKEN: claudePair.ANTHROPIC_AUTH_TOKEN },
      env: { ANTHROPIC_BASE_URL: claudeUrl },
    },
    {
      name: "process token with settings URL",
      settingsEnv: { ANTHROPIC_BASE_URL: claudeUrl },
      env: { ANTHROPIC_AUTH_TOKEN: claudePair.ANTHROPIC_AUTH_TOKEN },
    },
    {
      name: "invalid settings URL with process URL",
      settingsEnv: { ...claudePair, ANTHROPIC_BASE_URL: null },
      env: { ANTHROPIC_BASE_URL: claudeUrl },
    },
    {
      name: "API key in the same source",
      settingsEnv: { ...claudePair, ANTHROPIC_API_KEY: "fixture-api-key" },
    },
    {
      name: "API key in a different source",
      settingsEnv: claudePair,
      env: { ANTHROPIC_BASE_URL: claudeUrl, ANTHROPIC_API_KEY: "fixture-api-key" },
    },
    { name: "helper", settingsEnv: claudePair, apiKeyHelper: "fixture-command" },
    {
      name: "custom headers",
      settingsEnv: { ...claudePair, ANTHROPIC_CUSTOM_HEADERS: "Authorization: fixture-header" },
    },
    { name: "expression", settingsEnv: { ...claudePair, ANTHROPIC_AUTH_TOKEN: "${PROXY_TOKEN}" } },
    {
      name: "conflicting token sources",
      settingsEnv: claudePair,
      env: { ANTHROPIC_AUTH_TOKEN: "fixture-other-token" },
    },
  ])("does not import Claude credentials with $name", ({ settingsEnv, env, apiKeyHelper }) => {
    const home = fixture();
    write(home, ".claude/settings.json", { env: settingsEnv, apiKeyHelper });
    const result = detectLocalAiConnection("claude", { homeDir: home, env: env ?? {} });
    expect(result.apiKey).toBeUndefined();
    expect(result).not.toHaveProperty("credentialScheme");
    expect(result.warnings).toContainEqual(expect.stringContaining("same source"));
    expect(result.warnings.join(" ")).not.toMatch(/fixture-|PROXY_TOKEN/);
  });

  it.each([
    ["openai-completions", "openai-compatible"],
    ["openai-responses", "openai-responses"],
    ["anthropic-messages", "anthropic"],
  ])("maps Pi %s and only uses the selected provider's API key", (api, protocol) => {
    const home = fixture();
    const dir = path.join(home, "pi-override");
    write(dir, "settings.json", { defaultProvider: "custom", defaultModel: "m1" });
    write(dir, "models.json", {
      providers: {
        custom: {
          baseUrl: "https://pi.example.test/v1",
          api: "unsupported",
          models: [{ id: "m1", api }],
        },
      },
    });
    write(dir, "auth.json", {
      custom: { type: "api_key", key: "pi-key" },
      other: { type: "api_key", key: "other-key" },
    });
    expect(
      detectLocalAiConnection("pi", { homeDir: home, env: { PI_CODING_AGENT_DIR: dir } }),
    ).toMatchObject({
      protocol,
      baseUrl: "https://pi.example.test/v1",
      model: "m1",
      apiKey: "pi-key",
      warnings: [],
    });
  });

  it("does not reuse Pi built-in credentials on an override and does not resolve OAuth or commands", () => {
    const home = fixture();
    const dir = path.join(home, ".pi", "agent");
    const detect = () =>
      detectLocalAiConnection("pi", { homeDir: home, env: { OPENAI_API_KEY: "vendor-key" } });
    write(dir, "settings.json", { defaultProvider: "openai", defaultModel: "m1" });
    expect(detect().apiKey).toBe("vendor-key");
    write(dir, "auth.json", { openai: { type: "api_key", key: "saved-vendor-key" } });
    write(dir, "models.json", {
      providers: { openai: { baseUrl: "https://proxy.example.test/v1" } },
    });
    expect(detect().apiKey).toBeUndefined();
    write(dir, "settings.json", { defaultProvider: "custom", defaultModel: "m1" });
    write(dir, "models.json", {
      providers: {
        custom: {
          baseUrl: "https://proxy.example.test/v1",
          api: "openai-responses",
          apiKey: "!secret-command",
        },
      },
    });
    write(dir, "auth.json", { custom: { type: "oauth", access: "secret-token" } });
    const unsupported = detect();
    expect(unsupported.apiKey).toBeUndefined();
    expect(unsupported.warnings).toHaveLength(2);
    expect(JSON.stringify(unsupported)).not.toContain("secret-");
    write(dir, "models.json", {
      providers: { custom: { baseUrl: "https://proxy.example.test", api: "google-generative-ai" } },
    });
    expect(detect()).toMatchObject({
      baseUrl: "",
      warnings: [expect.stringContaining("supported API protocol")],
    });
  });

  it("uses Pi's explicit key environment reference without rebinding it to a model endpoint", () => {
    const home = fixture();
    const proxy = "https://proxy.example.test/v1";
    const modelEndpoint = "https://model.example.test/v1";
    const dir = path.join(home, ".pi", "agent");
    write(dir, "settings.json", { defaultProvider: "openai", defaultModel: "m1" });
    const detect = () =>
      detectLocalAiConnection("pi", {
        homeDir: home,
        env: { OPENAI_API_KEY: "vendor-key", PROXY_KEY: "explicit-key" },
      });
    const provider = { baseUrl: proxy, api: "openai-responses", apiKey: "${PROXY_KEY}" };
    write(dir, "models.json", { providers: { openai: provider } });
    expect(detect()).toMatchObject({ baseUrl: proxy, apiKey: "explicit-key" });
    write(dir, "models.json", {
      providers: { openai: { ...provider, models: [{ id: "m1", baseUrl: modelEndpoint }] } },
    });
    const result = detect();
    expect(result).toMatchObject({
      baseUrl: modelEndpoint,
      warnings: [expect.stringContaining("model-specific endpoint")],
    });
    expect(result.apiKey).toBeUndefined();
  });

  it("accepts explicitly configured Pi literal keys, but not command or unknown interpolation forms", () => {
    const home = fixture();
    const dir = path.join(home, ".pi", "agent");
    const detect = () =>
      detectLocalAiConnection("pi", {
        homeDir: home,
        env: { OPENAI_API_KEY: "ambient-vendor-key" },
      });
    const configure = (id: string, baseUrl: string, apiKey: string) => {
      write(dir, "settings.json", { defaultProvider: id, defaultModel: "m1" });
      write(dir, "models.json", {
        providers: { [id]: { baseUrl, api: "openai-completions", apiKey } },
      });
    };
    configure("ollama", "http://localhost:11434/v1", "ollama");
    expect(detect()).toMatchObject({
      protocol: "openai-compatible",
      baseUrl: "http://localhost:11434/v1",
      apiKey: "ollama",
      warnings: [],
    });
    const proxy = "https://proxy.example.test/v1";
    write(dir, "auth.json", { openai: { type: "api_key", key: "saved-vendor-key" } });
    configure("openai", proxy, "proxy-literal-key");
    expect(detect()).toMatchObject({ baseUrl: proxy, apiKey: "proxy-literal-key" });
    for (const expression of [
      "!secret-command",
      "prefix-${OPENAI_API_KEY}",
      "${UNSUPPORTED:-secret}",
    ]) {
      configure("openai", proxy, expression);
      const result = detect();
      expect(result.apiKey).toBeUndefined();
      expect(result.warnings).toContainEqual(
        expect.stringContaining("unsupported API key expressions"),
      );
      expect(JSON.stringify(result)).not.toContain(expression);
    }
  });

  it("caps reads and keeps parser errors, invalid URLs, and file contents out of warnings", () => {
    const home = fixture();
    write(home, ".codex/config.toml", "DO_NOT_LEAK_" + "x".repeat(300_000));
    const codex = detectLocalAiConnection("codex", {
      homeDir: home,
      env: { OPENAI_API_KEY: "unbound-key" },
    });
    expect(codex).toMatchObject({ baseUrl: "", warnings: [expect.stringContaining("size limit")] });
    expect(codex.apiKey).toBeUndefined();
    expect(JSON.stringify(codex)).not.toContain("DO_NOT_LEAK");
    write(home, ".claude/settings.json", '{"apiKey":"SECRET_VALUE"');
    const claude = detectLocalAiConnection("claude", { homeDir: home, env: {} });
    expect(claude.warnings).toEqual([expect.stringContaining("settings.json")]);
    expect(JSON.stringify(claude)).not.toContain("SECRET_VALUE");
    write(home, ".claude/settings.json", {
      env: { ANTHROPIC_BASE_URL: "https://example.test?token=hidden" },
    });
    expect(
      detectLocalAiConnection("claude", { homeDir: home, env: { ANTHROPIC_API_KEY: "unbound" } }),
    ).toEqual({
      agent: "claude",
      protocol: "anthropic",
      baseUrl: "",
      model: undefined,
      warnings: [expect.stringContaining("base URL")],
    });
  });

  it("rejects relative paths and linked directories instead of following project or external config", () => {
    const home = fixture();
    const other = fixture();
    write(other, "config.toml", 'model = "do-not-read"');
    fs.symlinkSync(other, path.join(home, ".codex"), "junction");
    const detect = (env: NodeJS.ProcessEnv) =>
      detectLocalAiConnection("codex", { homeDir: home, env });
    expect(detect({ CODEX_HOME: ".codex" }).warnings).toEqual([
      expect.stringContaining("absolute local path"),
    ]);
    expect(detect({})).toEqual({
      agent: "codex",
      protocol: "openai-responses",
      baseUrl: "",
      warnings: [expect.stringContaining("unlinked")],
    });
  });
});
