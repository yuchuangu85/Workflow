import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setImmediate as immediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileVault, ProviderProfileStore } from "@jira/core-config";
import { AuditWriter, openDatabase } from "@jira/core-storage";
import type {
  ApplicationSkillActivationDto,
  ApplicationSkillArtifactChunkDto,
  ApplicationSkillCatalogEntryDto,
  ApplicationSkillRootViewDto,
  ApplicationSkillProviderListDto,
  ApplicationSkillRunDto,
  ApplicationSkillRunEventDto,
  ApplicationSkillToolRunDto,
  ImportedApplicationSkillDto,
} from "@jira/shared-ipc";
import { runExternalCli } from "../src/external-cli";
import { ExternalHostClient } from "../src/external-host";
import { serveExternalMcp, type ExternalMcpTool } from "../src/external-mcp";
import { startHeadlessHost } from "../src/external-runtime";

const originalHome = process.env.MX_AGENT_HOME;
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const dispose of cleanup.splice(0).reverse()) {
    try {
      await dispose();
    } catch (error) {
      failures.push(error);
    }
  }
  if (originalHome === undefined) delete process.env.MX_AGENT_HOME;
  else process.env.MX_AGENT_HOME = originalHome;
  if (failures.length) throw new AggregateError(failures, "Cross-entry fixture cleanup failed");
});

function configuredPython(): string | undefined {
  const names = process.platform === "win32" ? ["python.exe", "python"] : ["python3", "python"];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const name of names) {
      try {
        const candidate = fs.realpathSync(path.join(directory, name));
        if (!fs.lstatSync(candidate).isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
        const probe = spawnSync(
          candidate,
          ["-I", "-c", "import sys, venv; assert sys.version_info >= (3, 8)"],
          {
            timeout: 5_000,
            encoding: "utf8",
            windowsHide: true,
          },
        );
        if (probe.status === 0) return candidate;
      } catch {
        // Like the existing runtime E2E, require a real executable rather than a symlink.
      }
    }
  }
  return undefined;
}

const python = configuredPython();
const withPython = python ? it : it.skip;
const guide = "Reference preserved byte-for-byte.\r\n";
const binary = Buffer.from([0, 255, 1, 128, 13, 10]);

function writePackage(source: string): Record<string, string | Buffer> {
  const inputSchema = {
    type: "object",
    additionalProperties: false,
    properties: { title: { type: "string", minLength: 1 } },
    required: ["title"],
  };
  const files = {
    "SKILL.md":
      "---\nname: cross-entry-skill\ndescription: Verify a complete imported Python Skill across host protocols.\n---\nRead references/guide.txt and assets/payload.bin using the declared tools.\n",
    "skill.json": JSON.stringify({
      schemaVersion: 1,
      tools: [
        {
          name: "inspect-package",
          description: "Read bundled text and binary resources.",
          entry: "scripts/inspect_package.py",
          inputSchema,
          outputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              title: { type: "string" },
              reference: { type: "string" },
              assetHex: { type: "string" },
            },
            required: ["title", "reference", "assetHex"],
          },
        },
        {
          name: "wait-for-cancel",
          description: "Write a live-process marker before waiting.",
          entry: "scripts/wait_for_cancel.py",
          inputSchema,
          outputSchema: { type: "object" },
        },
      ],
    }),
    "scripts/inspect_package.py": [
      "import json",
      "from pathlib import Path",
      "import sys",
      "envelope = json.load(sys.stdin)",
      "package = Path(__file__).resolve().parents[1]",
      "result = {'title': envelope['input']['title'], 'reference': (package / 'references/guide.txt').read_text(encoding='utf-8').strip(), 'assetHex': (package / 'assets/payload.bin').read_bytes().hex()}",
      "artifacts = Path(envelope['context']['artifactDirectory'])",
      "(artifacts / 'result.json').write_text(json.dumps(result), encoding='utf-8')",
      "(artifacts / 'payload.bin').write_bytes((package / 'assets/payload.bin').read_bytes())",
      "print(json.dumps({'ok': True, 'result': result, 'artifacts': ['result.json', 'payload.bin']}))",
    ].join("\n"),
    "scripts/wait_for_cancel.py": [
      "import json",
      "import os",
      "from pathlib import Path",
      "import sys",
      "import time",
      "envelope = json.load(sys.stdin)",
      "artifacts = Path(envelope['context']['artifactDirectory'])",
      "(artifacts / 'started.json').write_text(json.dumps({'pid': os.getpid()}), encoding='utf-8')",
      "time.sleep(30)",
      "(artifacts / 'finished.json').write_text('must not finish', encoding='utf-8')",
      "print(json.dumps({'ok': True, 'result': {}, 'artifacts': ['finished.json']}))",
    ].join("\n"),
    "references/guide.txt": guide,
    "assets/payload.bin": binary,
  };
  for (const [relative, content] of Object.entries(files)) {
    const filename = path.join(source, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, content);
  }
  return files;
}

async function hostFixture(options: { allowFileVault?: boolean } = {}) {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-cross-entry-")),
  );
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  fs.mkdirSync(home);
  process.env.MX_AGENT_HOME = home;
  const start = async () => {
    const host = await startHeadlessHost({
      allowFileVault: options.allowFileVault,
      grants: {
        desktop: ["read", "control", "configure"],
        cli: ["read", "control", "configure"],
        mcp: ["read", "control"],
      },
    });
    cleanup.push(() => host.close());
    return host;
  };
  const host = await start();
  return {
    directory,
    home,
    host,
    start,
    desktop: new ExternalHostClient(home, "desktop"),
    cli: new ExternalHostClient(home, "cli", ["read", "control"]),
    cliRead: new ExternalHostClient(home, "cli", ["read"]),
    mcp: new ExternalHostClient(home, "mcp", ["read", "control"]),
    mcpRead: new ExternalHostClient(home, "mcp", ["read"]),
  };
}

async function cliJson<T>(home: string, args: string[], client?: ExternalHostClient): Promise<T> {
  const output: string[] = [];
  expect(
    await runExternalCli(["application-skill", ...args], {
      home,
      client,
      print: (text) => output.push(text),
    }),
  ).toBe(true);
  expect(output).toHaveLength(1);
  return JSON.parse(output[0]) as T;
}

interface RpcResponse {
  id: number;
  error?: { code: number; message: string };
  result?: {
    tools?: ExternalMcpTool[];
    structuredContent?: unknown;
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
  };
}

async function mcpSession(client: ExternalHostClient) {
  const input = new PassThrough();
  const messages = new Map<number, RpcResponse>();
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const response = JSON.parse(chunk.toString("utf8")) as RpcResponse;
      messages.set(response.id, response);
      callback();
    },
  });
  const done = serveExternalMcp(client, { input, output });
  void done.catch(() => undefined);
  const close = async () => {
    input.end();
    await done;
    output.destroy();
  };
  cleanup.push(close);
  let sequence = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const id = ++sequence;
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    await vi.waitFor(() => expect(messages.has(id)).toBe(true), { timeout: 10_000, interval: 5 });
    return messages.get(id)!;
  };
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "cross-entry-test", version: "1" },
  });
  expect(initialized.error).toBeUndefined();
  input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  await immediate();
  return {
    rpc,
    close,
    async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
      const response = await rpc("tools/call", { name, arguments: args });
      expect(response.error).toBeUndefined();
      expect(response.result?.isError, JSON.stringify(response.result)).not.toBe(true);
      return (response.result?.structuredContent ??
        JSON.parse(response.result!.content![0].text)) as T;
    },
  };
}

async function authorizePython(
  setup: Awaited<ReturnType<typeof hostFixture>>,
  rootId: string,
  skillId: string,
) {
  const roots = (await setup.desktop.call("skillRoot.list", {})) as ApplicationSkillRootViewDto[];
  const root = roots.find((candidate) => candidate.id === rootId)!;
  expect(root).toBeDefined();
  await setup.desktop.call("skillRoot.save", {
    root: {
      id: root.id,
      path: root.path,
      scope: root.scope,
      enabled: true,
      priority: root.priority,
      trustLevel: "trusted-local",
      runtime: { backend: "trusted-local", python: python! },
    },
  });
  await expect(
    setup.desktop.call("applicationSkill.checkPython", { skillId }),
  ).resolves.toMatchObject({
    configured: true,
    executable: true,
    venvSupported: true,
  });
  await expect(
    setup.desktop.call("applicationSkill.grantTrust", { skillId, capabilities: ["python"] }),
  ).resolves.toMatchObject({ trustStatus: "active", capabilities: ["python"] });
  await expect(
    setup.desktop.call("applicationSkill.prepareEnvironment", { skillId }),
  ).resolves.toMatchObject({ state: "ready" });
  return root;
}

async function importPackage(setup: Awaited<ReturnType<typeof hostFixture>>) {
  const source = path.join(setup.directory, "source", "cross-entry-skill");
  const files = writePackage(source);
  const imported = await cliJson<ImportedApplicationSkillDto>(setup.home, [
    "import",
    source,
    "--name",
    "cross-entry",
  ]);
  expect(imported).toMatchObject({ files: 6, scripts: 2, tools: 2 });
  const roots = (await setup.desktop.call("skillRoot.list", {})) as ApplicationSkillRootViewDto[];
  const root = roots.find((candidate) => candidate.id === imported.rootId)!;
  expect(root).toMatchObject({ trustLevel: "read-only", runtime: { backend: "trusted-local" } });
  for (const [relative, content] of Object.entries(files)) {
    expect(fs.readFileSync(path.join(root.path, "cross-entry-skill", relative))).toEqual(
      Buffer.from(content),
    );
  }
  expect(
    fs.existsSync(path.join(setup.home, "task-artifacts", "application-skill-tool-audit.jsonl")),
  ).toBe(false);
  fs.rmSync(path.dirname(source), { recursive: true });
  await authorizePython(setup, imported.rootId, imported.skillId);
  return imported;
}

async function completed(mcp: Awaited<ReturnType<typeof mcpSession>>, id: string) {
  let run!: ApplicationSkillRunDto;
  await vi.waitFor(
    async () => {
      run = await mcp.call<ApplicationSkillRunDto>("applicationSkill.getRun", { id });
      expect(["completed", "failed", "cancelled", "interrupted"]).toContain(run.status);
    },
    { timeout: 10_000, interval: 10 },
  );
  expect(run.status, JSON.stringify(run.error)).toBe("completed");
  return run;
}

function toolResult(run: ApplicationSkillRunDto): ApplicationSkillToolRunDto {
  expect(run.result).toHaveProperty("runId");
  expect(run.result).toHaveProperty("ok", true);
  return run.result as ApplicationSkillToolRunDto;
}

function auditFile(home: string): string {
  return path.join(home, "task-artifacts", "application-skill-tool-audit.jsonl");
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Real owner host, authenticated local clients, stdio MCP and Python; no Electron GUI is launched.
describe(
  python
    ? "Application Skill cross-entry protocol integration"
    : "Application Skill cross-entry protocol integration (Python tests SKIP: no executable Python with venv on PATH)",
  () => {
    withPython(
      "imports a complete CLI package, executes Python, shares identity and artifacts, and restores without replay",
      async () => {
        const setup = await hostFixture();
        const imported = await importPackage(setup);
        const read = await mcpSession(setup.mcpRead);
        const control = await mcpSession(setup.mcp);
        const activation = (await setup.desktop.call("applicationSkill.load", {
          skillId: imported.skillId,
          scopeId: "cross-entry-resources",
        })) as ApplicationSkillActivationDto;
        await expect(
          read.call("applicationSkill.readResource", {
            activationId: activation.activationId,
            path: "references/guide.txt",
          }),
        ).resolves.toMatchObject({ kind: "text", content: guide });
        await expect(
          read.call("applicationSkill.readResource", {
            activationId: activation.activationId,
            path: "assets/payload.bin",
          }),
        ).resolves.toMatchObject({ kind: "artifact", bytes: binary.length });
        const commandId = randomUUID();
        const input = { title: "Imported report" };
        const accepted = await cliJson<ApplicationSkillRunDto>(
          setup.home,
          [
            "run-tool",
            imported.skillId,
            "inspect-package",
            "--params",
            JSON.stringify(input),
            "--command-id",
            commandId,
          ],
          setup.cli,
        );
        const run = await completed(read, accepted.id);
        const result = toolResult(run);
        expect(result).toMatchObject({
          backend: "trusted-local",
          result: { title: input.title, reference: guide.trim(), assetHex: binary.toString("hex") },
        });
        const events = await read.call<{ events: ApplicationSkillRunEventDto[] }>(
          "applicationSkill.runEvents",
          { id: run.id },
        );
        expect(events.events.map((event) => event.type)).toEqual([
          "queued",
          "running",
          "completed",
        ]);
        expect(events.events.map((event) => event.sequence)).toEqual([1, 2, 3]);
        await expect(
          read.call("applicationSkill.runEvents", { id: run.id, afterSequence: 1 }),
        ).resolves.toEqual({ events: events.events.slice(1) });
        const payload = {
          skillId: imported.skillId,
          toolName: "inspect-package",
          input,
          commandId,
        };
        await expect(control.call("applicationSkill.runTool", payload)).resolves.toEqual(run);
        await expect(setup.desktop.call("applicationSkill.runTool", payload)).resolves.toEqual(run);
        await expect(
          setup.desktop.call("applicationSkill.runTool", {
            ...payload,
            input: { title: "Different" },
          }),
        ).rejects.toMatchObject({ code: "E_CONFLICT" });
        const artifact = result.artifacts.find((item) => item.path === "payload.bin")!;
        const other = await cliJson<ApplicationSkillRunDto>(
          setup.home,
          [
            "run-tool",
            imported.skillId,
            "inspect-package",
            "--params",
            JSON.stringify(input),
            "--command-id",
            randomUUID(),
          ],
          setup.cli,
        );
        await completed(read, other.id);
        await expect(
          setup.mcpRead.call("applicationSkill.readArtifact", {
            id: other.id,
            handle: artifact.handle,
          }),
        ).rejects.toMatchObject({ code: "E_NOT_FOUND" });
        const denied = await read.rpc("tools/call", {
          name: "applicationSkill.readArtifact",
          arguments: { id: other.id, handle: artifact.handle },
        });
        expect(denied.result).toMatchObject({ isError: true });
        const auditBefore = fs.readFileSync(auditFile(setup.home), "utf8");
        expect(
          auditBefore
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .filter((event) => event.event === "started"),
        ).toHaveLength(2);
        const instance = setup.host.status().instance;
        await setup.host.close();
        const restarted = await setup.start();
        expect(restarted.status().instance).not.toBe(instance);
        await expect(read.call("applicationSkill.getRun", { id: run.id })).resolves.toEqual(run);
        await expect(control.call("applicationSkill.runTool", payload)).resolves.toEqual(run);
        await expect(read.call("applicationSkill.runEvents", { id: run.id })).resolves.toEqual(
          events,
        );
        expect(fs.readFileSync(auditFile(setup.home), "utf8")).toBe(auditBefore);
        const first = await cliJson<ApplicationSkillArtifactChunkDto>(
          setup.home,
          ["artifact", run.id, artifact.handle, "--offset", "0", "--length", "2"],
          setup.cliRead,
        );
        expect(first).toMatchObject({
          path: "payload.bin",
          offset: 0,
          bytes: 2,
          totalBytes: binary.length,
          encoding: "base64",
          eof: false,
        });
        const rest = await read.call<ApplicationSkillArtifactChunkDto>(
          "applicationSkill.readArtifact",
          { id: run.id, handle: artifact.handle, offset: 2, length: 4 },
        );
        expect(rest).toMatchObject({
          offset: 2,
          bytes: 4,
          totalBytes: binary.length,
          encoding: "base64",
          eof: true,
        });
        expect(
          Buffer.concat([
            Buffer.from(first.content, "base64"),
            Buffer.from(rest.content, "base64"),
          ]),
        ).toEqual(binary);
        await expect(
          read.call("applicationSkill.readArtifact", { id: run.id, handle: artifact.handle }),
        ).resolves.toMatchObject({ content: binary.toString("base64"), eof: true });
        expect(fs.readFileSync(auditFile(setup.home), "utf8")).toBe(auditBefore);
      },
      60_000,
    );

    withPython(
      "cancels an already-running real Python process across entries and persists cancellation",
      async () => {
        const setup = await hostFixture();
        const imported = await importPackage(setup);
        const mcp = await mcpSession(setup.mcp);
        const commandId = randomUUID();
        const input = { title: "Cancel this live process" };
        const run = await cliJson<ApplicationSkillRunDto>(
          setup.home,
          [
            "run-tool",
            imported.skillId,
            "wait-for-cancel",
            "--params",
            JSON.stringify(input),
            "--command-id",
            commandId,
          ],
          setup.cli,
        );
        const directory = path.join(setup.home, "task-artifacts", run.id);
        let marker!: string;
        await vi.waitFor(
          () => {
            const callDirectories = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
            expect(callDirectories).toHaveLength(1);
            marker = path.join(directory, callDirectories[0], "artifacts", "started.json");
            expect(fs.existsSync(marker)).toBe(true);
          },
          { timeout: 10_000, interval: 10 },
        );
        const { pid } = JSON.parse(fs.readFileSync(marker, "utf8")) as { pid: number };
        expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
        expect(processExists(pid)).toBe(true);
        await expect(mcp.call("applicationSkill.getRun", { id: run.id })).resolves.toMatchObject({
          status: "running",
        });
        const cancelled = await mcp.call<ApplicationSkillRunDto>("applicationSkill.cancelRun", {
          id: run.id,
        });
        expect(cancelled).toMatchObject({ id: run.id, commandId, status: "cancelled" });
        await vi.waitFor(() => expect(processExists(pid)).toBe(false), {
          timeout: 5_000,
          interval: 10,
        });
        expect(fs.existsSync(path.join(path.dirname(marker), "finished.json"))).toBe(false);
        await expect(cliJson(setup.home, ["get", run.id], setup.cliRead)).resolves.toEqual(
          cancelled,
        );
        const events = await mcp.call<{ events: ApplicationSkillRunEventDto[] }>(
          "applicationSkill.runEvents",
          { id: run.id },
        );
        expect(events.events.map((event) => event.type)).toEqual([
          "queued",
          "running",
          "cancelled",
        ]);
        const auditBefore = fs.readFileSync(auditFile(setup.home), "utf8");
        await setup.host.close();
        await setup.start();
        await expect(mcp.call("applicationSkill.getRun", { id: run.id })).resolves.toEqual(
          cancelled,
        );
        await expect(
          setup.desktop.call("applicationSkill.runTool", {
            skillId: imported.skillId,
            toolName: "wait-for-cancel",
            input,
            commandId,
          }),
        ).resolves.toEqual(cancelled);
        expect(fs.readFileSync(auditFile(setup.home), "utf8")).toBe(auditBefore);
        expect(processExists(pid)).toBe(false);
      },
      60_000,
    );

    withPython(
      "executes the shipped offline-report/build-report with real Python and reads its report via MCP",
      async () => {
        const setup = await hostFixture();
        const catalog = await cliJson<ApplicationSkillCatalogEntryDto[]>(
          setup.home,
          ["list"],
          setup.cliRead,
        );
        const skill = catalog.find((entry) => entry.relativePath === "offline-report")!;
        expect(skill).toMatchObject({
          tools: expect.arrayContaining([expect.objectContaining({ name: "build-report" })]),
        });
        await authorizePython(setup, skill.rootId, skill.id);
        const read = await mcpSession(setup.mcpRead);
        const title = "Built-in cross-entry report";
        const accepted = await cliJson<ApplicationSkillRunDto>(
          setup.home,
          [
            "run-tool",
            skill.id,
            "build-report",
            "--params",
            JSON.stringify({ title }),
            "--command-id",
            randomUUID(),
          ],
          setup.cli,
        );
        const run = await completed(read, accepted.id);
        const result = toolResult(run);
        expect(result).toMatchObject({
          backend: "trusted-local",
          result: { title, guidance: expect.any(String) },
          artifacts: [expect.objectContaining({ path: "report.md", bytes: expect.any(Number) })],
        });
        const artifact = await read.call<ApplicationSkillArtifactChunkDto>(
          "applicationSkill.readArtifact",
          { id: run.id, handle: result.artifacts[0].handle },
        );
        expect(artifact).toMatchObject({ path: "report.md", encoding: "base64", eof: true });
        const report = Buffer.from(artifact.content, "base64").toString("utf8");
        expect(report).toContain(title);
        expect(report).toContain((result.result as { guidance: string }).guidance);
      },
      60_000,
    );

    it("saves a real SDK profile through CLI stdin, keeps the key only in Vault, and shares metadata across entries and restart", async () => {
      const setup = await hostFixture({ allowFileVault: true });
      const metadata = {
        id: "sdk-cli-cross-entry",
        name: "SDK cross-entry",
        runtime: "codex-sdk",
        enabled: true,
      };
      const secret = "cross-entry-fixture-secret-never-echoed";
      const request = {
        ...metadata,
        model: "fixture-model",
        endpoint: "https://api.example.invalid/v1",
        apiKey: secret,
      };
      const output: string[] = [];
      expect(
        await runExternalCli(["application-skill", "provider-save", "--input", "-"], {
          home: setup.home,
          readInput: (file) => {
            expect(file).toBe("-");
            return JSON.stringify(request);
          },
          print: (text) => output.push(text),
        }),
      ).toBe(true);
      expect(output).toEqual([JSON.stringify(metadata)]);
      expect(output.join("")).not.toContain(secret);
      const read = await mcpSession(setup.mcpRead);
      const providers = await cliJson<ApplicationSkillProviderListDto>(
        setup.home,
        ["providers"],
        setup.cliRead,
      );
      expect(providers.providers).toContainEqual(metadata);
      await expect(read.call("applicationSkill.listProviders", {})).resolves.toEqual(providers);
      await expect(setup.desktop.call("applicationSkill.listProviders", {})).resolves.toEqual(
        providers,
      );
      expect(JSON.stringify(providers)).not.toContain(secret);
      expect(JSON.stringify(providers)).not.toContain("credentialRef");
      const profileFile = path.join(setup.home, "provider-profiles.json");
      const stored = new ProviderProfileStore(profileFile).get(metadata.id)!;
      expect(stored.credentialRef).toMatch(/^vault:\/\//);
      expect(fs.readFileSync(profileFile, "utf8")).not.toContain(secret);
      expect(fs.readFileSync(path.join(setup.home, "config.json"), "utf8")).not.toContain(secret);
      const vault = new FileVault(path.join(setup.home, "vault"));
      await expect(vault.get(stored.credentialRef!.slice("vault://".length))).resolves.toBe(secret);
      const entries = await vault.list();
      for (const file of fs.readdirSync(path.join(setup.home, "vault"))) {
        expect(
          fs.readFileSync(path.join(setup.home, "vault", file)).includes(Buffer.from(secret)),
        ).toBe(false);
      }
      await expect(
        new ExternalHostClient(setup.home, "cli", ["configure"]).call(
          "applicationSkill.saveProvider",
          {
            ...request,
            credentialRef: stored.credentialRef,
          },
        ),
      ).rejects.toMatchObject({ code: "E_VALIDATION" });
      await expect(setup.cli.call("applicationSkill.saveProvider", request)).rejects.toMatchObject({
        code: "E_PERMISSION",
      });
      await expect(setup.mcp.call("applicationSkill.saveProvider", request)).rejects.toMatchObject({
        code: "E_PERMISSION",
      });
      await expect(vault.list()).resolves.toEqual(entries);
      const db = openDatabase(path.join(setup.home, "storage.db"));
      try {
        expect(JSON.stringify(new AuditWriter(db).query({}))).not.toContain(secret);
      } finally {
        db.close();
      }
      await setup.host.close();
      await setup.start();
      await expect(read.call("applicationSkill.listProviders", {})).resolves.toEqual(providers);
      expect(new ProviderProfileStore(profileFile).get(metadata.id)?.credentialRef).toBe(
        stored.credentialRef,
      );
    });

    it("keeps MCP read-only and enforces artifact schemas at the real host boundary without Python", async () => {
      const setup = await hostFixture();
      const read = await mcpSession(setup.mcpRead);
      const catalog = await read.rpc("tools/list");
      const names = catalog.result!.tools!.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "applicationSkill.list",
          "applicationSkill.listProviders",
          "applicationSkill.getRun",
          "applicationSkill.runEvents",
          "applicationSkill.readArtifact",
        ]),
      );
      const providers = await read.call<{
        defaultId?: string;
        providers: Array<{ id: string; name: string; runtime: string; enabled: boolean }>;
      }>("applicationSkill.listProviders", {});
      expect(providers).toMatchObject({ providers: expect.any(Array) });
      await expect(setup.desktop.call("applicationSkill.listProviders", {})).resolves.toEqual(
        providers,
      );
      for (const provider of providers.providers) {
        expect(provider).toEqual({
          id: expect.any(String),
          name: expect.any(String),
          runtime: expect.any(String),
          enabled: expect.any(Boolean),
        });
      }
      await expect(
        setup.mcpRead.call("applicationSkill.listProviders", { profileId: "caller-profile" }),
      ).rejects.toMatchObject({ code: "E_VALIDATION" });
      const id = `skill-run-${randomUUID()}`;
      const skillId = "builtin-application-skills/offline-report";
      for (const [name, args] of [
        [
          "applicationSkill.runTool",
          {
            skillId,
            toolName: "build-report",
            input: { title: "denied" },
            commandId: randomUUID(),
          },
        ],
        ["applicationSkill.invoke", { skillId, input: {}, commandId: randomUUID() }],
        ["applicationSkill.cancelRun", { id }],
        ["applicationSkill.grantTrust", { skillId, capabilities: ["python"] }],
        ["applicationSkill.prepareEnvironment", { skillId }],
        ["applicationSkill.import", { path: setup.directory }],
        [
          "applicationSkill.saveProvider",
          { id: "denied-sdk", name: "Denied SDK", runtime: "codex-sdk", enabled: false },
        ],
      ] as Array<[string, Record<string, unknown>]>) {
        expect(names).not.toContain(name);
        expect(await read.rpc("tools/call", { name, arguments: args })).toMatchObject({
          error: { code: -32602 },
        });
        await expect(setup.mcpRead.call(name, args)).rejects.toMatchObject({
          code: "E_PERMISSION",
        });
      }
      await expect(
        setup.mcp.call("applicationSkill.grantTrust", { skillId, capabilities: ["python"] }),
      ).rejects.toMatchObject({ code: "E_PERMISSION" });
      await expect(
        new ExternalHostClient(setup.home, "mcp", ["configure"]).call(
          "applicationSkill.grantTrust",
          { skillId, capabilities: ["python"] },
        ),
      ).rejects.toMatchObject({ code: "E_PERMISSION" });
      await expect(read.call("applicationSkill.listRuns", {})).resolves.toEqual({ runs: [] });
      expect(fs.existsSync(path.join(setup.home, "application-skill-trust-grants.json"))).toBe(
        false,
      );
      const artifact = catalog.result!.tools!.find(
        (tool) => tool.name === "applicationSkill.readArtifact",
      )!;
      expect(artifact).toMatchObject({
        annotations: { readOnlyHint: true },
        inputSchema: { required: ["id", "handle"], additionalProperties: false },
      });
      for (const invalid of [
        { offset: -1 },
        { offset: Number.MAX_SAFE_INTEGER + 1 },
        { length: 0 },
        { length: 1024 * 1024 + 1 },
        { length: "1" },
        { grants: ["control"] },
        { path: "/etc/passwd" },
      ]) {
        await expect(
          setup.mcpRead.call("applicationSkill.readArtifact", {
            id,
            handle: "artifact",
            ...invalid,
          }),
        ).rejects.toMatchObject({ code: "E_VALIDATION" });
      }
    });
  },
);

describe("application Skill artifact CLI argument boundary", () => {
  it.each<[string[], string]>([
    [["artifact"], "Expected application-skill artifact"],
    [["artifact", "run", "handle", "--offset", "-1"], "integer between 0"],
    [["artifact", "run", "handle", "--length", "0"], "integer between 1"],
    [["artifact", "run", "handle", "--length", "1048577"], "integer between 1"],
    [["artifact", "run", "handle", "--offset", "9007199254740992"], "integer between 0"],
    [["artifact", "run", "handle", "--grants", "configure"], "Unknown option"],
  ])(
    "rejects invalid pagination or injected authority before contacting a host: %j",
    async (args, error) => {
      const print = vi.fn();
      await expect(
        runExternalCli(["application-skill", ...args], { home: "/no-host-needed", print }),
      ).rejects.toThrow(error);
      expect(print).not.toHaveBeenCalled();
    },
  );
});
