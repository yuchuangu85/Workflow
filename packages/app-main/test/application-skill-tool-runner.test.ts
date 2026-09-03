import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "@mx/core-config";
import {
  ApplicationSkillRuntimeService,
  type ApplicationSkillCommandRunner,
} from "../src/application-skill-runtime";
import {
  ApplicationSkillToolRunner,
  type ApplicationSkillToolSpawn,
  type ApplicationSkillToolRunError,
} from "../src/application-skill-tool-runner";

const skillId = "workspace/log-analysis";

function writeSkill(directory: string): void {
  fs.mkdirSync(path.join(directory, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    "---\nname: log-analysis\ndescription: Analyze logs safely.\n---\n",
  );
  fs.writeFileSync(path.join(directory, "scripts", "analyze.py"), "print('not run directly')\n");
  fs.writeFileSync(path.join(directory, "scripts", "helper.py"), "print('helper')\n");
  fs.writeFileSync(
    path.join(directory, "skill.json"),
    JSON.stringify({
      schemaVersion: 1,
      tools: [
        {
          name: "analyze-log",
          description: "Analyze a log payload.",
          entry: "scripts/analyze.py",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { query: { type: "string", minLength: 1 } },
            required: ["query"],
          },
          outputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { summary: { type: "string" } },
            required: ["summary"],
          },
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(directory, "requirements.txt"),
    "example==1.0 --hash=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
  );
}

function fakePython(directory: string): string {
  const interpreter = path.join(directory, "python");
  fs.writeFileSync(interpreter, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(interpreter, 0o755);
  return interpreter;
}

function runtimeFixture(options: { grant?: boolean; prepareEnvironment?: boolean } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-tool-runner-"));
  const root = path.join(directory, "root");
  writeSkill(path.join(root, "log-analysis"));
  const interpreter = fakePython(directory);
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
            runtime: { backend: "trusted-local", python: interpreter },
          },
        ],
      },
    }),
  );
  const commandRunner: ApplicationSkillCommandRunner = (_command, args) => {
    if (args.join(" ") === "--version") return { status: 0, stdout: "Python 3.12.4\n", stderr: "" };
    if (args.join(" ") === "-m venv --help")
      return { status: 0, stdout: "venv help\n", stderr: "" };
    if (args[0] === "-m" && args[1] === "venv") {
      const environment = args.at(-1)!;
      fs.mkdirSync(path.join(environment, "bin"), { recursive: true });
      fs.writeFileSync(path.join(environment, "bin", "python"), "#!/bin/sh\nexit 0\n");
      fs.chmodSync(path.join(environment, "bin", "python"), 0o755);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args.includes("pip")) return { status: 0, stdout: "installed\n", stderr: "" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const snapshots = path.join(directory, "workspaces");
  const grants = path.join(directory, "grants.json");
  const environments = path.join(directory, "environments");
  const runtime = new ApplicationSkillRuntimeService(
    new SkillRootStore(configFile),
    snapshots,
    grants,
    environments,
    { runCommand: commandRunner },
  );
  if (options.grant !== false) runtime.grant({ skillId, capabilities: ["python"] });
  if (options.grant !== false && options.prepareEnvironment !== false)
    runtime.prepareEnvironment({ skillId });
  return { directory, runtime, artifacts: path.join(directory, "task-artifacts") };
}

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  constructor() {
    super();
    this.stdin.resume();
  }
  readonly pid = 45678;
  killed = false;

  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit("close", null, "SIGTERM"));
    return true;
  }
}

function spawnWith(
  behavior: (
    child: FakeChild,
    command: string,
    args: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv; shell?: boolean },
  ) => void,
): ApplicationSkillToolSpawn {
  return ((command, args, options) => {
    const child = new FakeChild();
    behavior(child, command, args, options);
    return child;
  }) as ApplicationSkillToolSpawn;
}

describe("ApplicationSkillToolRunner", () => {
  it("仅执行已授权 Standard Skill 的声明入口，以 argv/空环境启动，并返回受限 Artifact Handle", async () => {
    const setup = runtimeFixture();
    let received = "";
    const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      spawn: spawnWith((child, _command, args, options) => {
        expect(args[0]).toBe("-I");
        expect(args[1]).toMatch(/\/scripts\/analyze\.py$/);
        expect(options.shell).toBe(false);
        expect(options.env).toEqual({});
        expect(options.cwd).toBeTruthy();
        child.stdin.on("data", (chunk) => {
          received += chunk.toString();
        });
        child.stdin.on("end", () => {
          fs.mkdirSync(path.join(options.cwd!, "artifacts"), { recursive: true });
          fs.writeFileSync(path.join(options.cwd!, "artifacts", "report.json"), "{}\n");
          child.stderr.end("diagnostic\n");
          child.stdout.end(
            JSON.stringify({ ok: true, result: { summary: "done" }, artifacts: ["report.json"] }),
          );
          child.emit("close", 0, null);
        });
      }),
    });

    const result = await runner.run({
      taskId: "task-7",
      skillId,
      toolName: "analyze-log",
      input: { query: "ANR" },
    });

    expect(JSON.parse(received)).toMatchObject({ tool: "analyze-log", input: { query: "ANR" } });
    expect(result).toMatchObject({ ok: true, result: { summary: "done" }, stderr: "diagnostic\n" });
    expect(result.artifacts).toEqual([
      expect.objectContaining({
        handle: expect.stringMatching(/^application-skill-artifact:\/\//),
      }),
    ]);
    expect(
      fs.existsSync(path.join(setup.artifacts, "task-7", result.runId, "artifacts", "report.json")),
    ).toBe(true);
    const audit = fs.readFileSync(
      path.join(setup.artifacts, "application-skill-tool-audit.jsonl"),
      "utf8",
    );
    expect(audit).toContain('"event":"started"');
    expect(audit).toContain('"event":"completed"');
    expect(audit).toContain(result.artifacts[0]!.handle);
    expect(audit).not.toContain(setup.directory);
    expect(
      fs.readFileSync(path.join(setup.artifacts, "task-7", result.runId, "stderr.log"), "utf8"),
    ).toBe("diagnostic\n");
  });

  it("拒绝 helper、未授权/未准备环境、非法 input/output 与路径逃逸", async () => {
    const grantRequired = runtimeFixture({ grant: false });
    const ungranted = new ApplicationSkillToolRunner(
      grantRequired.runtime,
      grantRequired.artifacts,
    );
    await expect(
      ungranted.run({ taskId: "task-7", skillId, toolName: "analyze-log", input: { query: "x" } }),
    ).rejects.toMatchObject({
      code: "E_SKILL_GRANT_REQUIRED",
    });
    const environmentRequired = runtimeFixture({ prepareEnvironment: false });
    const noEnvironment = new ApplicationSkillToolRunner(
      environmentRequired.runtime,
      environmentRequired.artifacts,
    );
    await expect(
      noEnvironment.run({
        taskId: "task-7",
        skillId,
        toolName: "analyze-log",
        input: { query: "x" },
      }),
    ).rejects.toMatchObject({
      code: "E_SKILL_ENVIRONMENT_REQUIRED",
    });

    const setup = runtimeFixture();
    const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      spawn: spawnWith((child) => {
        child.stdin.on("end", () => {
          child.stdout.end(
            JSON.stringify({ ok: true, result: { summary: "done" }, artifacts: ["../escape.txt"] }),
          );
          child.emit("close", 0, null);
        });
      }),
    });

    await expect(
      runner.run({ taskId: "task-7", skillId, toolName: "helper", input: { query: "x" } }),
    ).rejects.toMatchObject({
      code: "E_SKILL_TOOL_NOT_DECLARED",
    } satisfies Partial<ApplicationSkillToolRunError>);
    await expect(
      runner.run({ taskId: "task-7", skillId, toolName: "analyze-log", input: {} }),
    ).rejects.toMatchObject({
      code: "E_SKILL_TOOL_INPUT_INVALID",
    } satisfies Partial<ApplicationSkillToolRunError>);
    await expect(
      runner.run({ taskId: "task-7", skillId, toolName: "analyze-log", input: { query: "x" } }),
    ).rejects.toMatchObject({
      code: "E_SKILL_TOOL_ARTIFACT_INVALID",
    } satisfies Partial<ApplicationSkillToolRunError>);
  });

  it("将超时、取消、非零退出和超限 stdout 映射为稳定错误", async () => {
    const setup = runtimeFixture();
    const neverExit = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      timeoutMs: 5,
      spawn: spawnWith(() => undefined),
    });
    await expect(
      neverExit.run({ taskId: "task-7", skillId, toolName: "analyze-log", input: { query: "x" } }),
    ).rejects.toMatchObject({
      code: "E_SKILL_TOOL_TIMEOUT",
    } satisfies Partial<ApplicationSkillToolRunError>);

    let terminated = false;
    const cancellable = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      spawn: spawnWith(() => undefined),
      processTree: {
        terminate: (child) => {
          terminated = true;
          child.kill("SIGTERM");
        },
      },
    });
    const execution = cancellable.start({
      taskId: "task-8",
      skillId,
      toolName: "analyze-log",
      input: { query: "x" },
    });
    execution.cancel();
    await expect(execution.result).rejects.toMatchObject({
      code: "E_SKILL_TOOL_CANCELLED",
    } satisfies Partial<ApplicationSkillToolRunError>);
    expect(terminated).toBe(true);

    const nonzero = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      spawn: spawnWith((child) => queueMicrotask(() => child.emit("close", 2, null))),
    });
    await expect(
      nonzero.run({ taskId: "task-9", skillId, toolName: "analyze-log", input: { query: "x" } }),
    ).rejects.toMatchObject({
      code: "E_SKILL_TOOL_EXIT_NONZERO",
    } satisfies Partial<ApplicationSkillToolRunError>);

    const oversized = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      maxStdoutBytes: 16,
      spawn: spawnWith((child) => {
        queueMicrotask(() => {
          child.stdout.end("x".repeat(17));
          child.emit("close", 0, null);
        });
      }),
    });
    await expect(
      oversized.run({ taskId: "task-10", skillId, toolName: "analyze-log", input: { query: "x" } }),
    ).rejects.toMatchObject({
      code: "E_SKILL_TOOL_OUTPUT_LIMIT",
    } satisfies Partial<ApplicationSkillToolRunError>);
  });

  it("拒绝损坏的 JSON Envelope 与不符合输出 Schema 的结果", async () => {
    const setup = runtimeFixture();
    const malformed = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      spawn: spawnWith((child) =>
        queueMicrotask(() => {
          child.stdout.end('{"ok":true} trailing');
          child.emit("close", 0, null);
        }),
      ),
    });
    await expect(
      malformed.run({ taskId: "task-11", skillId, toolName: "analyze-log", input: { query: "x" } }),
    ).rejects.toMatchObject({
      code: "E_SKILL_TOOL_PROTOCOL_INVALID",
    } satisfies Partial<ApplicationSkillToolRunError>);

    const wrongOutput = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      spawn: spawnWith((child) =>
        queueMicrotask(() => {
          child.stdout.end(
            JSON.stringify({ ok: true, result: { unexpected: true }, artifacts: [] }),
          );
          child.emit("close", 0, null);
        }),
      ),
    });
    await expect(
      wrongOutput.run({
        taskId: "task-12",
        skillId,
        toolName: "analyze-log",
        input: { query: "x" },
      }),
    ).rejects.toMatchObject({
      code: "E_SKILL_TOOL_OUTPUT_INVALID",
    } satisfies Partial<ApplicationSkillToolRunError>);
  });
});

describe("ApplicationSkillToolRunner process ownership", () => {
  it("terminates only the process tree proven by the current task/run/call token", async () => {
    const setup = runtimeFixture();
    let terminated = 0;
    const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      spawn: spawnWith(() => undefined),
      processTree: {
        terminate: (child) => {
          terminated += 1;
          child.kill("SIGTERM");
        },
      },
    });
    const ownership = { taskId: "task-owned", runId: "loop-1", callId: "call-1", token: "token-1" };
    const execution = runner.start(
      { taskId: "task-owned", skillId, toolName: "analyze-log", input: { query: "x" } },
      ownership,
    );
    expect(runner.cancelOwned({ ...ownership, token: "wrong-token" })).toBe(false);
    expect(terminated).toBe(0);
    expect(runner.cancelOwned({ ...ownership, callId: "unknown-call" })).toBe(false);
    expect(terminated).toBe(0);
    expect(runner.cancelOwned(ownership)).toBe(true);
    await expect(execution.result).rejects.toMatchObject({ code: "E_SKILL_TOOL_CANCELLED" });
    expect(terminated).toBe(1);
    // Completion removes ownership, so a stale cleanup request cannot adopt a later/orphan process.
    expect(runner.cancelOwned(ownership)).toBe(false);
  });
});
