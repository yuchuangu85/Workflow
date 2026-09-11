import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalAgentService } from "../src/local-agent-service";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-local-agent-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const project = path.join(root, "project", "nested");
  const codexHome = path.join(root, "codex");
  const claudeHome = path.join(root, "claude");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  const codex = path.join(bin, "codex");
  const claude = path.join(bin, "claude");
  fs.writeFileSync(codex, "#!/bin/sh\necho codex\n", { mode: 0o755 });
  fs.writeFileSync(claude, "#!/bin/sh\necho claude\n", { mode: 0o755 });
  const write = (file: string, content: string, mode = 0o600) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
    fs.chmodSync(file, mode);
  };
  return { root, home, bin, project, codexHome, claudeHome, codex, claude, write };
}

function service(f: ReturnType<typeof fixture>, now = "2026-09-11T00:00:00.000Z") {
  return new LocalAgentService({
    storageFile: path.join(f.root, "local-agents.json"),
    homeDir: f.home,
    cwd: f.project,
    env: {
      PATH: f.bin,
      CODEX_HOME: f.codexHome,
      CLAUDE_CONFIG_DIR: f.claudeHome,
    },
    platform: "darwin",
    homebrewDirs: [path.join(f.root, "homebrew", "bin")],
    managedConfigPath: path.join(f.root, "managed-settings.json"),
    versionResolver: (file) => (file.endsWith("codex") ? "codex-cli 0.154.0" : "Claude Code 2.1.236"),
    now: () => new Date(now),
  });
}

function codexFiles(f: ReturnType<typeof fixture>) {
  f.write(
    path.join(f.codexHome, "config.toml"),
    [
      'model = "user-model"',
      'model_provider = "user-provider"',
      'base_url = "https://api.example.test/v1?token=must-not-leak"',
      'sandbox_mode = "read-only"',
      'approval_policy = "on-request"',
      'api_key = "super-secret"',
      '[mcp_servers.user-server]',
      'command = "unsafe-mcp"',
      '[profiles.user-profile]',
      'model = "profile-model"',
    ].join("\n"),
  );
  f.write(
    path.join(f.project, "..", ".codex", "config.toml"),
    ['model = "project-model"', '[plugins.project-plugin]', 'enabled = true'].join("\n"),
  );
}

function claudeFiles(f: ReturnType<typeof fixture>) {
  f.write(
    path.join(f.root, "managed-settings.json"),
    JSON.stringify({ model: "managed-model", permissions: { allow: ["Bash(*)"] } }),
  );
  f.write(path.join(f.claudeHome, "settings.json"), JSON.stringify({ model: "user-model", provider: "user-provider" }));
  f.write(path.join(f.home, ".claude.json"), JSON.stringify({ projects: { [f.project]: { trust: "trusted" } } }));
  f.write(
    path.join(f.project, "..", ".claude", "settings.json"),
    JSON.stringify({ model: "project-model", hooks: { SessionStart: ["unsafe"] }, plugins: { project: {} } }),
  );
  f.write(
    path.join(f.project, "..", ".claude", "settings.local.json"),
    JSON.stringify({ model: "local-model", env: { ANTHROPIC_API_KEY: "must-not-leak" }, mcpServers: { local: { command: "unsafe" } } }),
  );
}

describe("LocalAgentService", () => {
  it("discovers PATH executables and parses Codex precedence into safe metadata", () => {
    const f = fixture();
    codexFiles(f);
    const result = service(f).discover({ kind: "codex" });
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0]!;
    expect(candidate.executable).toMatchObject({ path: f.codex, source: "path" });
    expect(candidate.configFiles.filter((file) => file.parseStatus === "valid").map((file) => file.scope)).toEqual([
      "codex-user",
      "codex-project",
    ]);
    const preview = service(f).previewImport({ candidateId: candidate.id });
    expect(preview.effective.fields).toMatchObject({
      model: "project-model",
      provider: "user-provider",
      baseUrl: "https://api.example.test/v1",
      sandbox: "read-only",
      approvalPolicy: "on-request",
    });
    expect(preview.effective.fields.mcpNames).toContain("user-server");
    expect(preview.effective.fields.pluginNames).toContain("project-plugin");
    expect(preview.effective.fields.profileName).toBe("user-profile");
    expect(preview.effective.credentialStatus).toBe("present-redacted");
    expect(preview.effective.blockedFields.map((field) => field.field)).toEqual(
      expect.arrayContaining(["credentials", "mcp", "plugins"]),
    );
    expect(JSON.stringify(preview)).not.toContain("super-secret");
    expect(JSON.stringify(preview)).not.toContain("must-not-leak");
  });

  it("merges Claude managed, user, project and local settings with local precedence", () => {
    const f = fixture();
    claudeFiles(f);
    const result = service(f).discover({ kind: "claude" });
    const candidate = result.candidates[0]!;
    expect(candidate.executable).toMatchObject({ path: f.claude, source: "path" });
    const preview = service(f).previewImport({ candidateId: candidate.id });
    expect(preview.effective.precedence).toEqual([
      "claude-managed",
      "claude-user",
      "claude-user-state",
      "claude-project",
      "claude-local",
    ]);
    expect(preview.effective.fields.model).toBe("local-model");
    expect(preview.effective.fields.provider).toBe("user-provider");
    expect(preview.effective.fields.pluginNames).toContain("project");
    expect(preview.effective.fields.mcpNames).toContain("local");
    expect(preview.effective.blockedFields.map((field) => field.field)).toEqual(
      expect.arrayContaining(["dangerous-permissions", "hooks", "plugins", "environment", "mcp", "project-trust"]),
    );
    expect(preview.canImport).toBe(true);
  });

  it("requires confirmation, stores only selected safe fields, and keeps a task snapshot", () => {
    const f = fixture();
    codexFiles(f);
    const first = service(f);
    const candidate = first.discover({ kind: "codex" }).candidates[0]!;
    const preview = first.previewImport({ candidateId: candidate.id });
    expect(() =>
      first.import({
        candidateId: candidate.id,
        mode: "task-snapshot",
        confirmationToken: preview.confirmationToken.value,
        confirmation: { accepted: false, fields: [] },
      }),
    ).toThrow("用户确认");
    const record = first.import({
      candidateId: candidate.id,
      mode: "task-snapshot",
      confirmationToken: preview.confirmationToken.value,
      confirmation: {
        accepted: true,
        fields: ["safe.model", "safe.baseUrl"],
      },
    });
    expect(record).toMatchObject({
      kind: "codex",
      mode: "task-snapshot",
      taskSnapshotId: expect.stringContaining("task-snapshot:"),
      credentialStatus: "present-redacted",
    });
    expect(record.safeFields).toMatchObject({ model: "project-model", baseUrl: "https://api.example.test/v1" });
    expect(record.safeFields.provider).toBeUndefined();
    expect(record.sourceFiles.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(f.root, "local-agents.json"), "utf8")).not.toContain("super-secret");
    expect(preview.confirmationRequired).toContain("blocked.credentials");
  });

  it("detects source changes and unsafe file conditions without changing the running snapshot", () => {
    const f = fixture();
    codexFiles(f);
    const first = service(f);
    const candidate = first.discover({ kind: "codex" }).candidates[0]!;
    const record = first.import({
      candidateId: candidate.id,
      mode: "reference",
      confirmationToken: first.previewImport({ candidateId: candidate.id, mode: "reference" }).confirmationToken.value,
      confirmation: { accepted: true, fields: ["safe.model"] },
    });
    f.write(path.join(f.codexHome, "config.toml"), 'model = "changed-model"\n', 0o600);
    const changed = first.refresh(record.id);
    expect(changed).toMatchObject({ sourceStatus: "changed", changed: true, refreshRequired: true });
    expect(record.safeFields.model).toBeUndefined();

    const unsafe = fixture();
    unsafe.write(path.join(unsafe.codexHome, "config.toml"), 'model = "unsafe"\n', 0o644);
    const unsafeResult = service(unsafe).discover({ kind: "codex" });
    const unsafePreview = service(unsafe).previewImport({ candidateId: unsafeResult.candidates[0]!.id });
    expect(unsafePreview.sourceIntegrity.permissionsTooOpen).toBe(true);
    expect(unsafePreview.canImport).toBe(false);
  });

  it("skips a non-executable PATH entry and finds the next executable", () => {
    const f = fixture();
    const firstBin = path.join(f.root, "first-bin");
    fs.mkdirSync(firstBin);
    fs.writeFileSync(path.join(firstBin, "codex"), "not executable", { mode: 0o644 });
    const local = new LocalAgentService({
      storageFile: path.join(f.root, "fallback.json"),
      homeDir: f.home,
      cwd: f.project,
      env: { PATH: `${firstBin}${path.delimiter}${f.bin}`, CODEX_HOME: f.codexHome },
      platform: "darwin",
      homebrewDirs: [],
    });
    expect(local.discover({ kind: "codex" }).candidates[0]?.executable).toMatchObject({ path: f.codex, executable: true });
  });

  it("does not execute discovered binaries and only runs a strict version probe on explicit test", () => {
    const f = fixture();
    codexFiles(f);
    const local = service(f);
    const candidate = local.discover({ kind: "codex" }).candidates[0]!;
    expect(candidate.executable.version).toBeUndefined();
    expect(local.test({ candidateId: candidate.id })).toMatchObject({
      ok: true,
      executable: { version: "codex-cli 0.154.0" },
    });

    const unsafe = new LocalAgentService({
      storageFile: path.join(f.root, "unsafe.json"),
      homeDir: f.home,
      cwd: f.project,
      env: { PATH: f.bin, CODEX_HOME: f.codexHome },
      platform: "darwin",
      versionResolver: () => "stdout contains https://evil.test/?token=secret",
    });
    expect(unsafe.test({ candidateId: unsafe.discover({ kind: "codex" }).candidates[0]!.id }).executable?.version).toBeUndefined();
  });

  it("keeps reference, safe-field import and task snapshot modes distinct", () => {
    const f = fixture();
    codexFiles(f);
    const local = service(f);
    const candidate = local.discover({ kind: "codex" }).candidates[0]!;
    const referencePreview = local.previewImport({ candidateId: candidate.id, mode: "reference" });
    const reference = local.import({ candidateId: candidate.id, mode: "reference", confirmationToken: referencePreview.confirmationToken.value, confirmation: { accepted: true, fields: ["safe.model"] } });
    expect(reference.safeFields.model).toBeUndefined();
    expect(reference.taskSnapshot).toBeUndefined();

    const safePreview = local.previewImport({ candidateId: candidate.id, mode: "import-safe-fields" });
    const safe = local.import({ candidateId: candidate.id, mode: "import-safe-fields", confirmationToken: safePreview.confirmationToken.value, confirmation: { accepted: true, fields: ["safe.model"] } });
    expect(safe.safeFields.model).toBe("project-model");
    expect(safe.taskSnapshot).toBeUndefined();

    const snapshotPreview = local.previewImport({ candidateId: candidate.id, mode: "task-snapshot" });
    const snapshot = local.import({ candidateId: candidate.id, mode: "task-snapshot", confirmationToken: snapshotPreview.confirmationToken.value, confirmation: { accepted: true, fields: ["safe.model"] } });
    expect(snapshot.taskSnapshot).toMatchObject({ snapshotId: snapshot.taskSnapshotId, safeFields: { model: "project-model" } });
    expect(local.list()).toHaveLength(3);
  });

  it("rejects nested blocked values and unknown confirmation fields", () => {
    const f = fixture();
    f.write(path.join(f.codexHome, "config.toml"), [
      '[env]',
      'model = "secret-model"',
      '[mcpServers.remote]',
      'baseUrl = "https://secret.example/?token=leak"',
      '[plugins.remote]',
      'enabled = true',
      '[plugins.remote.env]',
      'TOKEN = "leak"',
      '[permissions]',
      'allow = ["Bash(*)"]',
    ].join("\n"));
    const local = service(f);
    const candidate = local.discover({ kind: "codex" }).candidates[0]!;
    const preview = local.previewImport({ candidateId: candidate.id, mode: "task-snapshot" });
    expect(preview.effective.fields.model).toBeUndefined();
    expect(JSON.stringify(preview)).not.toContain("secret-model");
    expect(JSON.stringify(preview)).not.toContain("secret.example");
    expect(() => local.import({ candidateId: candidate.id, mode: "task-snapshot", confirmationToken: preview.confirmationToken.value, confirmation: { accepted: true, fields: ["safe.not-allowed"] } })).toThrow("不可导入");
  });

  it("detects malformed and symlinked configuration as unsafe", () => {
    const malformed = fixture();
    malformed.write(path.join(malformed.claudeHome, "settings.json"), "{ malformed", 0o600);
    fs.writeFileSync(path.join(malformed.bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const malformedResult = service(malformed).discover({ kind: "claude" });
    const malformedPreview = service(malformed).previewImport({ candidateId: malformedResult.candidates[0]!.id });
    expect(malformedPreview.sourceIntegrity.corruptedFiles).toContain(path.join(malformed.claudeHome, "settings.json"));
    expect(malformedPreview.canImport).toBe(false);

    const linked = fixture();
    const target = path.join(linked.root, "real-config.toml");
    linked.write(target, 'model = "linked"\n', 0o600);
    fs.symlinkSync(target, path.join(linked.codexHome, "config.toml"));
    const linkedResult = service(linked).discover({ kind: "codex" });
    const linkedPreview = service(linked).previewImport({ candidateId: linkedResult.candidates[0]!.id });
    expect(linkedPreview.sourceIntegrity.symlinkDetected).toBe(true);
    expect(linkedPreview.canImport).toBe(false);
  });

  it("removes only Workflow records and test never executes a remote/network call", () => {
    const f = fixture();
    codexFiles(f);
    const local = service(f);
    const candidate = local.discover({ kind: "codex" }).candidates[0]!;
    const preview = local.previewImport({ candidateId: candidate.id, mode: "reference" });
    const record = local.import({
      candidateId: candidate.id,
      mode: "reference",
      confirmationToken: preview.confirmationToken.value,
      confirmation: { accepted: true, fields: [] },
    });
    expect(local.test({ id: record.id })).toMatchObject({ ok: true, id: record.id });
    expect(local.remove(record.id)).toEqual({ ok: true });
    expect(fs.existsSync(path.join(f.codexHome, "config.toml"))).toBe(true);
    expect(local.list()).toEqual([]);
  });
});
