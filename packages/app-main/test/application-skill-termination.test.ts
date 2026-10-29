import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationSkillRuntimeService } from "../src/application-skill-runtime";
import { ApplicationSkillToolRunner } from "../src/application-skill-tool-runner";
import { applicationSkillProcessTree } from "../src/application-skill-process-tree";

const directories: string[] = [];
const processes = new Set<number>();
afterEach(() => {
  for (const pid of processes) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* Already settled. */
    }
  }
  processes.clear();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(source = "") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "skill-termination-"));
  directories.push(directory);
  const entry = path.join(directory, "scripts", "worker.js");
  fs.mkdirSync(path.dirname(entry));
  fs.writeFileSync(entry, source);
  const runtime = {
    preparedExecution: () => ({
      skillId: "root/worker",
      rootId: "root",
      backend: "trusted-local",
      runtime: "node",
      interpreter: process.execPath,
      grantedCapabilities: ["externalProcess"],
      activation: {
        activationId: "snapshot",
        tools: [
          {
            name: "worker",
            runtime: "node",
            entry: "scripts/worker.js",
            inputMode: "none",
            outputMode: "json",
            inputSchema: {},
            outputSchema: {},
            capabilities: ["externalProcess"],
          },
        ],
      },
    }),
    toolEntrypoint: () => entry,
  } as unknown as ApplicationSkillRuntimeService;
  return { directory, runtime, artifacts: path.join(directory, "artifacts") };
}
const input = { taskId: "owned-task", skillId: "root/worker", toolName: "worker", input: {} };
const authority = { agentAllowList: ["externalProcess"], taskGate: ["externalProcess"] } as const;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class StubbornChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: Array<NodeJS.Signals | undefined> = [];
  constructor(private readonly closes = true) {
    super();
    this.stdin.resume();
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (this.closes && signal === "SIGKILL") queueMicrotask(() => this.emit("close", null, signal));
    return true;
  }
}

describe("bounded Skill process termination", () => {
  it("uses a Windows owned-tree operation and does not report success from child close alone", () => {
    const child = new StubbornChild() as StubbornChild & { pid: number };
    child.pid = 7001;
    const killTree = vi.fn(() => true);
    const tree = applicationSkillProcessTree("win32", true, killTree);
    expect(tree.settled?.(child)).toBe(false);
    tree.terminate(child);
    tree.force?.(child);
    expect(killTree).toHaveBeenCalledExactlyOnceWith(7001);
    expect(tree.settled?.(child)).toBe(true);
    expect(child.signals).toEqual([]);
    const denied = applicationSkillProcessTree("win32", true, () => false);
    denied.terminate(child);
    expect(denied.settled?.(child)).toBe(false);
  });

  it("allows a normal Windows tool completion without claiming that taskkill was requested", async () => {
    const setup = fixture();
    const child = new StubbornChild() as StubbornChild & { pid: number };
    child.pid = 7001;
    const killTree = vi.fn(() => true);
    const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      platform: "win32",
      spawn: () => child,
      processTree: applicationSkillProcessTree("win32", true, killTree),
    });
    const execution = runner.start(input, undefined, authority);
    child.stdout.write("{}");
    child.emit("close", 0, null);
    await expect(execution.result).resolves.toMatchObject({ ok: true });
    expect(killTree).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "settles the owned container workload independently of CLI closure (confirmed=%s)",
    async (confirmed) => {
      const setup = fixture();
      const original = setup.runtime.preparedExecution.bind(setup.runtime);
      setup.runtime.preparedExecution = (() => ({
        ...original({ skillId: input.skillId }),
        backend: "container",
        runtime: "python",
        grantedCapabilities: ["python"],
        container: {
          engine: "docker",
          image: "registry.invalid/skill@sha256:" + "a".repeat(64),
          network: "none",
        },
        activation: {
          activationId: "snapshot",
          tools: [
            {
              name: "worker",
              runtime: "python",
              entry: "scripts/worker.js",
              inputSchema: {},
              outputSchema: {},
            },
          ],
        },
      })) as typeof setup.runtime.preparedExecution;
      const child = new StubbornChild();
      let settle!: () => void;
      const containerStop = vi.fn(() =>
        confirmed
          ? new Promise<void>((resolve) => {
              settle = resolve;
            })
          : Promise.reject(new Error("daemon unavailable")),
      );
      const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
        spawn: (_command, args) => {
          expect(args).toEqual(expect.arrayContaining(["--name", "--label", "--cidfile"]));
          return child;
        },
        containerProbe: () => undefined,
        containerStop,
        terminationGraceMs: 5,
        terminationWaitMs: 100,
      });
      const execution = runner.start(input);
      const result = execution.result.catch((error: unknown) => error);
      execution.cancel();
      await vi.waitFor(() => expect(containerStop).toHaveBeenCalledTimes(1));
      expect(containerStop).toHaveBeenCalledWith(
        expect.objectContaining({
          name: `workflow-skill-${execution.runId}`,
          runId: execution.runId,
        }),
      );
      if (confirmed) {
        let finished = false;
        void result.then(() => {
          finished = true;
        });
        await Promise.resolve();
        expect(finished).toBe(false);
        settle();
      }
      expect(await result).toMatchObject({
        code: confirmed ? "E_SKILL_TOOL_CANCELLED" : "E_SKILL_TOOL_TERMINATION_UNCONFIRMED",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "uses the default container controller to remove an acknowledged exact workload after killing its CLI (engine fixture)",
    async () => {
      const setup = fixture();
      const engine = path.join(setup.directory, "engine");
      const state = path.join(setup.directory, "workload.json");
      fs.writeFileSync(
        engine,
        `#!/usr/bin/env node
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const state = ${JSON.stringify(state)};
      if (args[0] === 'run') {
        const id = 'a'.repeat(64);
        const runId = args[args.indexOf('--label') + 1].split('=')[1];
        fs.writeFileSync(args[args.indexOf('--cidfile') + 1], id);
        fs.writeFileSync(state, JSON.stringify({id, runId}));
        process.on('SIGTERM', () => {});
        setInterval(()=>{}, 1000);
      } else if (args[0] === 'ps') {
        if (fs.existsSync(state)) { const workload = JSON.parse(fs.readFileSync(state, 'utf8')); console.log(workload.id + ' ' + workload.runId); }
      } else if (args[0] === 'rm') {
        const workload = JSON.parse(fs.readFileSync(state, 'utf8'));
        if (args.at(-1) !== workload.id) process.exit(2);
        fs.unlinkSync(state);
      } else process.exit(3);
    `,
        { mode: 0o755 },
      );
      const original = setup.runtime.preparedExecution.bind(setup.runtime);
      setup.runtime.preparedExecution = (() => ({
        ...original({ skillId: input.skillId }),
        backend: "container",
        runtime: "python",
        grantedCapabilities: ["python"],
        container: {
          engine,
          image: "registry.invalid/skill@sha256:" + "a".repeat(64),
          network: "none",
        },
        activation: {
          activationId: "snapshot",
          tools: [
            {
              name: "worker",
              runtime: "python",
              entry: "scripts/worker.js",
              inputSchema: {},
              outputSchema: {},
            },
          ],
        },
      })) as typeof setup.runtime.preparedExecution;
      const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
        containerProbe: () => undefined,
        timeoutMs: 5000,
        terminationGraceMs: 30,
        terminationWaitMs: 1000,
      });
      const execution = runner.start(input);
      const outcome = execution.result.catch((error: unknown) => error);
      await vi.waitFor(() => expect(fs.existsSync(state)).toBe(true));
      execution.cancel();
      expect(await outcome).toMatchObject({ code: "E_SKILL_TOOL_CANCELLED" });
      expect(fs.existsSync(state)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "kills a real TERM-ignoring process and its grandchildren, without killing another run",
    async () => {
      const setup = fixture(`
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {});
      const grandchild = spawn(process.execPath, ['--eval', "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync('grandchild-ready',String(process.pid));setInterval(()=>{},1000)"], { stdio: 'ignore' });
      fs.writeFileSync('parent-ready', String(process.pid));
      setInterval(()=>{},1000);
    `);
      const unrelated = spawn(process.execPath, ["--eval", "setInterval(()=>{},1000)"], {
        stdio: "ignore",
      });
      processes.add(unrelated.pid!);
      const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
        timeoutMs: 1000,
        terminationGraceMs: 60,
        terminationWaitMs: 1000,
      });
      const execution = runner.start(input, undefined, authority);
      const outcome = execution.result.catch((error: unknown) => error);
      const call = path.join(setup.artifacts, input.taskId, execution.runId);
      await vi.waitFor(() => expect(fs.existsSync(path.join(call, "grandchild-ready"))).toBe(true));
      const parent = Number(fs.readFileSync(path.join(call, "parent-ready"), "utf8"));
      const grandchild = Number(fs.readFileSync(path.join(call, "grandchild-ready"), "utf8"));
      processes.add(parent);
      processes.add(grandchild);
      expect(await outcome).toMatchObject({ code: "E_SKILL_TOOL_TIMEOUT" });
      await vi.waitFor(() => {
        expect(alive(parent)).toBe(false);
        expect(alive(grandchild)).toBe(false);
      });
      expect(alive(unrelated.pid!)).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "terminates an observed detached descendant by recorded PID/start identity and refuses to claim whole-tree settlement",
    async () => {
      const setup = fixture(`
      const fs = require('node:fs');
      const {spawn} = require('node:child_process');
      const child = spawn(process.execPath, ['--eval', "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync('detached-ready',String(process.pid));setInterval(()=>{},1000)"], {detached:true, stdio:'ignore'});
      child.unref();
      process.on('SIGTERM',()=>{});
      fs.writeFileSync('parent-ready',String(process.pid));
      setInterval(()=>process.stdout.write('parent-live\\n'), 15);
    `);
      const unrelated = spawn(process.execPath, ["--eval", "setInterval(()=>{},1000)"], {
        stdio: "ignore",
      });
      processes.add(unrelated.pid!);
      const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
        timeoutMs: 5000,
        terminationGraceMs: 30,
        terminationWaitMs: 150,
      });
      const execution = runner.start(input, undefined, authority);
      const outcome = execution.result.catch((error: unknown) => error);
      const ready = path.join(setup.artifacts, input.taskId, execution.runId, "detached-ready");
      await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true));
      const detached = Number(fs.readFileSync(ready, "utf8"));
      processes.add(detached);
      const parent = Number(
        fs.readFileSync(path.join(path.dirname(ready), "parent-ready"), "utf8"),
      );
      processes.add(parent);
      // Keep the parent relationship observable until the tracker captures it.
      await new Promise((resolve) => setTimeout(resolve, 60));
      execution.cancel();
      expect(await outcome).toMatchObject({ code: "E_SKILL_TOOL_TERMINATION_UNCONFIRMED" });
      await vi.waitFor(() => {
        expect(alive(detached)).toBe(false);
        expect(alive(parent)).toBe(false);
      });
      expect(alive(unrelated.pid!)).toBe(true);
    },
  );

  it.each(["cancel", "output"] as const)(
    "escalates %s to KILL and keeps the first stop reason during cancellation/timeout races",
    async (kind) => {
      const setup = fixture();
      const child = new StubbornChild();
      const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
        spawn: () => child,
        timeoutMs: 35,
        terminationGraceMs: 60,
        terminationWaitMs: 100,
        maxStdoutBytes: 2,
      });
      const execution = runner.start(input, undefined, authority);
      const outcome = execution.result.catch((error: unknown) => error);
      if (kind === "cancel") execution.cancel();
      else {
        child.stdout.write("too large");
        execution.cancel();
      }
      expect(await outcome).toMatchObject({
        code: kind === "cancel" ? "E_SKILL_TOOL_CANCELLED" : "E_SKILL_TOOL_OUTPUT_LIMIT",
      });
      expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    },
  );

  it("returns an explicit unknown termination instead of hanging or reporting cancellation success", async () => {
    const setup = fixture();
    const child = new StubbornChild(false);
    const runner = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      spawn: () => child,
      terminationGraceMs: 5,
      terminationWaitMs: 20,
    });
    const execution = runner.start(input, undefined, authority);
    execution.cancel();
    await expect(execution.result).rejects.toMatchObject({
      code: "E_SKILL_TOOL_TERMINATION_UNCONFIRMED",
    });
    const audit = fs.readFileSync(
      path.join(setup.artifacts, "application-skill-tool-audit.jsonl"),
      "utf8",
    );
    expect(audit).toContain("E_SKILL_TOOL_TERMINATION_UNCONFIRMED");
    expect(audit).not.toContain('"event":"cancelled"');
  });
});
