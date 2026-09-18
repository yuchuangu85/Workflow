import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { APPLICATION_SKILL_CHANNELS } from "@jira/shared-ipc";
import { ApplicationSkillRuntimeService } from "../src/application-skill-runtime";
import { registerApplicationSkillActivationIpcHandlers } from "../src/application-skill-activation-ipc";
import { registerApplicationSkillRuntimeIpcHandlers } from "../src/application-skill-runtime-ipc";
import { registerApplicationSkillToolIpcHandlers } from "../src/application-skill-tool-ipc";
import {
  ApplicationSkillToolRunError,
  ApplicationSkillToolRunner,
} from "../src/application-skill-tool-runner";

type IpcHandler = (event: unknown, payload: unknown) => unknown | Promise<unknown>;

interface Fixture {
  directory: string;
  configFile: string;
  root: string;
  skill: string;
  snapshots: string;
  grants: string;
  environments: string;
  artifacts: string;
  python: string;
}

function configuredPython(): string | undefined {
  const names = process.platform === "win32" ? ["python.exe", "python"] : ["python3", "python"];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        const resolved = fs.realpathSync(candidate);
        if (fs.lstatSync(resolved).isFile()) {
          fs.accessSync(resolved, fs.constants.X_OK);
          return resolved;
        }
      } catch {
        // Keep searching PATH; a configured Root requires an executable, non-symlink target.
      }
    }
  }
  return undefined;
}

function writeSkill(skill: string): void {
  fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: acceptance-skill\ndescription: Exercise a declared Application Skill Tool.\n---\n\nUse the declared tools only.\n",
  );
  fs.writeFileSync(
    path.join(skill, "skill.json"),
    JSON.stringify({
      schemaVersion: 1,
      tools: [
        {
          name: "write-artifact",
          description: "Writes one declared test artifact.",
          entry: "scripts/write_artifact.py",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { query: { type: "string", minLength: 1 } },
            required: ["query"],
          },
          outputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              summary: { type: "string" },
              inheritedSecret: { type: "boolean" },
            },
            required: ["summary", "inheritedSecret"],
          },
        },
        {
          name: "wait-for-cancel",
          description: "Runs until the host cancels its owned process tree.",
          entry: "scripts/wait_for_cancel.py",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { query: { type: "string", minLength: 1 } },
            required: ["query"],
          },
          outputSchema: { type: "object" },
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(skill, "scripts", "write_artifact.py"),
    [
      "import json",
      "import os",
      "from pathlib import Path",
      "import sys",
      "envelope = json.loads(sys.stdin.read())",
      "query = envelope['input']['query']",
      "Path('artifacts').mkdir(exist_ok=True)",
      "Path('artifacts/report.json').write_text(json.dumps({'query': query}), encoding='utf-8')",
      "print(json.dumps({'ok': True, 'result': {'summary': 'processed:' + query, 'inheritedSecret': bool(os.environ.get('APPLICATION_SKILL_E2E_SECRET'))}, 'artifacts': ['report.json']}))",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(skill, "scripts", "wait_for_cancel.py"),
    [
      "import json",
      "import sys",
      "import time",
      "json.loads(sys.stdin.read())",
      "time.sleep(30)",
      "print(json.dumps({'ok': True, 'result': {}, 'artifacts': []}))",
    ].join("\n"),
  );
}

function fixture(python: string): Fixture {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mx-application-skill-e2e-"));
  const root = path.join(directory, "root");
  const skill = path.join(root, "acceptance-skill");
  writeSkill(skill);
  const configFile = path.join(directory, "config.json");
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      version: 1,
      skills: {
        roots: [
          {
            id: "workspace",
            path: root,
            scope: "workspace",
            enabled: true,
            priority: 10,
            trustLevel: "trusted-local",
            runtime: { backend: "trusted-local", python },
          },
        ],
      },
    }),
  );
  return {
    directory,
    configFile,
    root,
    skill,
    snapshots: path.join(directory, "snapshots"),
    grants: path.join(directory, "trust-grants.json"),
    environments: path.join(directory, "environments"),
    artifacts: path.join(directory, "artifacts"),
    python,
  };
}

function containerFixture(engine: "docker" | "podman", image: string): Fixture {
  const setup = fixture(process.execPath);
  fs.writeFileSync(
    setup.configFile,
    JSON.stringify({
      version: 1,
      skills: {
        roots: [
          {
            id: "workspace",
            path: setup.root,
            scope: "workspace",
            enabled: true,
            priority: 10,
            trustLevel: "sandboxed",
            runtime: {
              backend: "container",
              container: { engine, image, network: "none" },
            },
          },
        ],
      },
    }),
  );
  return setup;
}

function ipcHarness(setup: Fixture): {
  invoke<T>(channel: string, payload: unknown): Promise<T>;
} {
  const handlers = new Map<string, IpcHandler>();
  const ipcMain = {
    handle(channel: string, listener: IpcHandler): void {
      if (handlers.has(channel)) throw new Error(`duplicate handler: ${channel}`);
      handlers.set(channel, listener);
    },
  };
  registerApplicationSkillActivationIpcHandlers(ipcMain, setup.configFile, setup.snapshots);
  registerApplicationSkillRuntimeIpcHandlers(
    ipcMain,
    setup.configFile,
    setup.snapshots,
    setup.grants,
    setup.environments,
  );
  registerApplicationSkillToolIpcHandlers(
    ipcMain,
    setup.configFile,
    setup.snapshots,
    setup.grants,
    setup.environments,
    setup.artifacts,
  );
  return {
    async invoke<T>(channel: string, payload: unknown): Promise<T> {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`missing handler: ${channel}`);
      return (await handler({}, payload)) as T;
    },
  };
}

const python = configuredPython();
const withPython = python ? it : it.skip;
const containerEngine = process.env.APPLICATION_SKILL_CONTAINER_ENGINE;
const containerImage = process.env.APPLICATION_SKILL_CONTAINER_IMAGE;
const withContainer =
  process.platform !== "win32" &&
  (containerEngine === "docker" || containerEngine === "podman") &&
  typeof containerImage === "string" &&
  containerImage.includes("@sha256:")
    ? it
    : it.skip;

describe("Application Skill Runtime Electron-main acceptance", () => {
  withPython(
    "uses the real trusted-local Python provider through Electron IPC and records redacted evidence",
    async () => {
      const setup = fixture(python!);
      const ipc = ipcHarness(setup);
      const skillId = "workspace/acceptance-skill";
      const secret = "application-skill-e2e-secret";
      const originalSecret = process.env.APPLICATION_SKILL_E2E_SECRET;
      process.env.APPLICATION_SKILL_E2E_SECRET = secret;
      try {
        const catalog = await ipc.invoke<Array<{ id: string; tools: Array<{ name: string }> }>>(
          APPLICATION_SKILL_CHANNELS.list,
          {},
        );
        expect(catalog).toEqual([
          expect.objectContaining({
            id: skillId,
            tools: expect.arrayContaining([expect.objectContaining({ name: "write-artifact" })]),
          }),
        ]);

        const activation = await ipc.invoke<{
          activationId: string;
          bundleHash: string;
          snapshotStatus: string;
        }>(APPLICATION_SKILL_CHANNELS.load, { skillId, scopeId: "electron-main-acceptance" });
        expect(activation).toMatchObject({
          snapshotStatus: "ready",
          bundleHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        });

        await expect(
          ipc.invoke(APPLICATION_SKILL_CHANNELS.grantTrust, { skillId, capabilities: ["python"] }),
        ).resolves.toMatchObject({ trustStatus: "active", runtimeBackend: "trusted-local" });
        await expect(
          ipc.invoke(APPLICATION_SKILL_CHANNELS.prepareEnvironment, { skillId }),
        ).resolves.toMatchObject({
          state: "ready",
        });

        const run = await ipc.invoke<{
          backend: string;
          result: { summary: string; inheritedSecret: boolean };
          artifacts: Array<{ handle: string; path: string; bytes: number }>;
        }>(APPLICATION_SKILL_CHANNELS.testTool, {
          taskId: "acceptance-task",
          skillId,
          toolName: "write-artifact",
          input: { query: "real-provider" },
        });
        expect(run).toMatchObject({
          backend: "trusted-local",
          result: { summary: "processed:real-provider", inheritedSecret: false },
          artifacts: [
            {
              handle: expect.stringMatching(/^application-skill-artifact:/),
              path: "report.json",
              bytes: expect.any(Number),
            },
          ],
        });

        const audit = ["activation-audit.jsonl", "application-skill-runtime-audit.jsonl"]
          .map((file) => fs.readFileSync(path.join(setup.snapshots, file), "utf8"))
          .join("\n")
          .concat(
            fs.readFileSync(
              path.join(setup.artifacts, "application-skill-tool-audit.jsonl"),
              "utf8",
            ),
          );
        expect(audit).toContain('"skillId":"workspace/acceptance-skill"');
        expect(audit).toContain('"toolName":"write-artifact"');
        expect(audit).not.toContain(setup.directory);
        expect(audit).not.toContain(secret);
        expect(audit).not.toContain("real-provider");

        fs.appendFileSync(path.join(setup.skill, "SKILL.md"), "\nchanged after grant\n");
        await expect(
          ipc.invoke(APPLICATION_SKILL_CHANNELS.testTool, {
            taskId: "invalidated-task",
            skillId,
            toolName: "write-artifact",
            input: { query: "must-not-run" },
          }),
        ).rejects.toMatchObject({ code: "E_SKILL_GRANT_INVALID" });
      } finally {
        if (originalSecret === undefined) delete process.env.APPLICATION_SKILL_E2E_SECRET;
        else process.env.APPLICATION_SKILL_E2E_SECRET = originalSecret;
        fs.rmSync(setup.directory, { recursive: true, force: true });
      }
    },
    30_000,
  );

  withContainer(
    "executes the declared Tool in the configured immutable Docker or Podman backend",
    async () => {
      const setup = containerFixture(containerEngine!, containerImage!);
      const skillId = "workspace/acceptance-skill";
      const originalSecret = process.env.APPLICATION_SKILL_E2E_SECRET;
      process.env.APPLICATION_SKILL_E2E_SECRET = "container-secret";
      try {
        const runtime = new ApplicationSkillRuntimeService(
          new SkillRootStore(setup.configFile),
          setup.snapshots,
          setup.grants,
          setup.environments,
        );
        runtime.grant({ skillId, capabilities: ["python"] });
        const run = await new ApplicationSkillToolRunner(runtime, setup.artifacts).run({
          taskId: "container-acceptance",
          skillId,
          toolName: "write-artifact",
          input: { query: "container-provider" },
        });
        expect(run).toMatchObject({
          backend: "container",
          result: { summary: "processed:container-provider", inheritedSecret: false },
          artifacts: [{ path: "report.json", bytes: expect.any(Number) }],
        });
        const audit = fs.readFileSync(
          path.join(setup.artifacts, "application-skill-tool-audit.jsonl"),
          "utf8",
        );
        expect(audit).toContain('"backend":"container"');
        expect(audit).not.toContain(setup.directory);
        expect(audit).not.toContain("container-secret");
        expect(audit).not.toContain("container-provider");
      } finally {
        if (originalSecret === undefined) delete process.env.APPLICATION_SKILL_E2E_SECRET;
        else process.env.APPLICATION_SKILL_E2E_SECRET = originalSecret;
        fs.rmSync(setup.directory, { recursive: true, force: true });
      }
    },
  );

  withPython(
    "cancels only the owned real Python process and permits a fresh invocation",
    async () => {
      const setup = fixture(python!);
      const skillId = "workspace/acceptance-skill";
      try {
        const runtime = new ApplicationSkillRuntimeService(
          // The service is intentionally reconstructed exactly as Electron's three IPC handlers do.
          new SkillRootStore(setup.configFile),
          setup.snapshots,
          setup.grants,
          setup.environments,
        );
        runtime.grant({ skillId, capabilities: ["python"] });
        runtime.prepareEnvironment({ skillId });
        const runner = new ApplicationSkillToolRunner(runtime, setup.artifacts);
        const execution = runner.start({
          taskId: "cancelled-real-tool",
          skillId,
          toolName: "wait-for-cancel",
          input: { query: "cancel" },
        });
        execution.cancel();
        await expect(execution.result).rejects.toBeInstanceOf(ApplicationSkillToolRunError);
        await expect(execution.result).rejects.toMatchObject({ code: "E_SKILL_TOOL_CANCELLED" });

        await expect(
          runner.run({
            taskId: "recovered-real-tool",
            skillId,
            toolName: "write-artifact",
            input: { query: "recovered" },
          }),
        ).resolves.toMatchObject({ ok: true, result: { summary: "processed:recovered" } });
      } finally {
        fs.rmSync(setup.directory, { recursive: true, force: true });
      }
    },
  );
});
