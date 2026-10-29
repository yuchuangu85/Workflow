import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import type { ApplicationSkillCapability, ApplicationSkillToolDto } from "@jira/shared-ipc";
import {
  ApplicationSkillRuntimeService,
  type ApplicationSkillCommandRunner,
} from "../src/application-skill-runtime";
import {
  ApplicationSkillToolRunner,
  type ApplicationSkillToolExecutionAuthority,
} from "../src/application-skill-tool-runner";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const skillId = "root/demo";
const authority: ApplicationSkillToolExecutionAuthority = {
  agentAllowList: ["externalProcess"],
  taskGate: ["externalProcess"],
};
const node = fs.realpathSync(process.execPath);
const shell = process.platform === "win32" ? undefined : fs.realpathSync("/bin/sh");

function fixture(
  options: {
    runtime?: Record<string, unknown>;
    capabilities?: ApplicationSkillCapability[];
    runCommand?: ApplicationSkillCommandRunner;
  } = {},
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "skill-multi-runtime-"));
  directories.push(directory);
  const root = path.join(directory, "root");
  const skill = path.join(root, "demo");
  fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: demo\ndescription: Multi-runtime tools.\n---\nUse only declared tools.\n",
  );
  const tools: ApplicationSkillToolDto[] = [
    {
      name: "node-envelope",
      entry: "scripts/envelope.cjs",
      runtime: "node",
      description: "Envelope and artifact.",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: { query: { type: "string" } },
      },
      outputSchema: {
        type: "object",
        required: ["query", "args", "secret"],
        properties: {
          query: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          secret: { type: "boolean" },
        },
      },
      args: ["a b", "$(touch forbidden); echo x"],
    },
    {
      name: "node-json",
      entry: "scripts/json.cjs",
      runtime: "node",
      description: "Raw JSON.",
      inputMode: "json",
      outputMode: "json",
      inputSchema: true,
      outputSchema: true,
    },
    {
      name: "shell-text",
      entry: "scripts/text.sh",
      runtime: "shell",
      description: "Literal args and empty stdin.",
      inputMode: "none",
      outputMode: "text",
      inputSchema: { type: "null" },
      outputSchema: { type: "string" },
      args: ["a b", "$(touch forbidden); echo x"],
    },
    {
      name: "shell-envelope",
      entry: "scripts/envelope.sh",
      runtime: "shell",
      description: "Shell artifact envelope.",
      inputMode: "none",
      inputSchema: true,
      outputSchema: { type: "string" },
    },
    {
      name: "wait",
      entry: "scripts/wait.cjs",
      runtime: "node",
      description: "Wait until cancelled.",
      inputMode: "none",
      outputMode: "text",
      inputSchema: true,
      outputSchema: true,
    },
  ];
  const writeTools = () =>
    fs.writeFileSync(path.join(skill, "skill.json"), JSON.stringify({ schemaVersion: 1, tools }));
  writeTools();
  fs.writeFileSync(
    path.join(skill, "scripts", "envelope.cjs"),
    [
      'const fs = require("node:fs");',
      'const envelope = JSON.parse(fs.readFileSync(0, "utf8"));',
      'fs.writeFileSync("artifacts/report.txt", envelope.input.query);',
      'console.log(JSON.stringify({ ok: true, result: { query: envelope.input.query, args: process.argv.slice(2), secret: !!process.env.SKILL_ADAPTER_TEST_SECRET }, artifacts: ["report.txt"] }));',
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(skill, "scripts", "json.cjs"),
    'const fs = require("node:fs"); console.log(JSON.stringify(JSON.parse(fs.readFileSync(0, "utf8"))));\n',
  );
  fs.writeFileSync(
    path.join(skill, "scripts", "text.sh"),
    'if IFS= read -r ignored; then exit 9; fi\nprintf \'%s|%s|%s\' "$1" "$2" "${SKILL_ADAPTER_TEST_SECRET-}"\n',
  );
  fs.writeFileSync(
    path.join(skill, "scripts", "envelope.sh"),
    'printf report > artifacts/report.txt\nprintf \'%s\' \'{"ok":true,"result":"shell","artifacts":["report.txt"]}\'\n',
  );
  fs.writeFileSync(path.join(skill, "scripts", "wait.cjs"), "setInterval(() => {}, 1000);\n");
  const store = new SkillRootStore(path.join(directory, "config.json"));
  const rootConfig = {
    id: "root",
    path: root,
    scope: "user",
    enabled: true,
    priority: 0,
    trustLevel: "trusted-local",
    runtime: options.runtime ?? { backend: "trusted-local", node, ...(shell ? { shell } : {}) },
  };
  store.save(rootConfig);
  const grants = path.join(directory, "grants.json");
  const environments = path.join(directory, "environments");
  const runtime = new ApplicationSkillRuntimeService(
    store,
    path.join(directory, "snapshots"),
    grants,
    environments,
    { runCommand: options.runCommand },
  );
  runtime.grant({ skillId, capabilities: options.capabilities ?? ["externalProcess"] });
  const artifacts = path.join(directory, "artifacts");
  const runner = new ApplicationSkillToolRunner(runtime, artifacts);
  const start = (toolName: string, input: unknown = null, selectedAuthority = authority) =>
    runner.start({ taskId: "task-1", skillId, toolName, input }, undefined, selectedAuthority);
  return {
    directory,
    skill,
    store,
    rootConfig,
    grants,
    environments,
    runtime,
    artifacts,
    runner,
    start,
    tools,
    writeTools,
  };
}

describe("Application Skill multi-runtime adapters", () => {
  it("requires explicit Node prepare and intersects grant, Agent and task capabilities", () => {
    const probes: string[][] = [];
    const setup = fixture({
      runCommand: (_command, args) => {
        probes.push(args);
        return { status: 0, stdout: "v22.0.0\n", stderr: "" };
      },
    });
    expect(() => setup.runtime.preparedExecution({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
    );
    expect(() => setup.start("node-envelope", { query: "x" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_ENVIRONMENT_REQUIRED" }),
    );
    expect(probes).toEqual([]);
    expect(setup.runtime.prepareEnvironment({ skillId, toolName: "node-envelope" })).toMatchObject({
      state: "ready",
      cached: false,
      progress: ["checking_node", "ready"],
    });
    expect(setup.runtime.prepareEnvironment({ skillId, runtime: "node" })).toMatchObject({
      cached: true,
    });
    expect(probes).toEqual([["--version"], ["--version"]]);
    for (const selectedAuthority of [
      {},
      { agentAllowList: ["externalProcess"], taskGate: [] },
      { agentAllowList: [], taskGate: ["externalProcess"] },
    ] as ApplicationSkillToolExecutionAuthority[]) {
      expect(() => setup.start("node-envelope", { query: "x" }, selectedAuthority)).toThrow(
        expect.objectContaining({ code: "E_SKILL_TOOL_RUNTIME_UNAVAILABLE" }),
      );
    }
    expect(() => setup.start("node-envelope", {})).toThrow(
      expect.objectContaining({ code: "E_SKILL_TOOL_INPUT_INVALID" }),
    );
    expect(() =>
      setup.runtime.prepareEnvironment({ skillId, toolName: "node-envelope", runtime: "python" }),
    ).toThrow(expect.objectContaining({ code: "E_SKILL_RUNTIME_UNAVAILABLE" }));
    expect(() => setup.runtime.preparedExecution({ skillId, toolName: "missing" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_TOOL_NOT_DECLARED" }),
    );
    setup.runtime.grant({ skillId, capabilities: ["python"] });
    expect(() => setup.runtime.preparedExecution({ skillId, toolName: "node-envelope" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
    );
    expect(probes).toHaveLength(2);
  });

  it("executes real Node with literal args, a verified snapshot, envelope I/O and bounded artifacts", async () => {
    const setup = fixture();
    setup.runtime.prepareEnvironment({ skillId, runtime: "node" });
    const previous = process.env.SKILL_ADAPTER_TEST_SECRET;
    process.env.SKILL_ADAPTER_TEST_SECRET = "must-not-leak";
    try {
      const execution = setup.start("node-envelope", { query: "real-node" });
      // The live source is not the executing entrypoint.
      fs.writeFileSync(path.join(setup.skill, "scripts", "envelope.cjs"), "process.exit(99);\n");
      const result = await execution.result;
      expect(result).toMatchObject({
        ok: true,
        result: { query: "real-node", args: ["a b", "$(touch forbidden); echo x"], secret: false },
        artifacts: [{ path: "report.txt" }],
      });
      expect(
        fs.readFileSync(
          path.join(setup.artifacts, "task-1", result.runId, "artifacts", "report.txt"),
          "utf8",
        ),
      ).toBe("real-node");
      expect(fs.existsSync(path.join(setup.artifacts, "task-1", result.runId, "forbidden"))).toBe(
        false,
      );
      expect(() => setup.start("node-envelope", { query: "x" })).toThrow(
        expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
      );
      const audit = fs.readFileSync(
        path.join(setup.artifacts, "application-skill-tool-audit.jsonl"),
        "utf8",
      );
      expect(audit).toContain('"capabilities":["externalProcess"]');
      expect(audit).not.toContain(setup.directory);
      expect(audit).not.toContain("must-not-leak");
    } finally {
      if (previous === undefined) delete process.env.SKILL_ADAPTER_TEST_SECRET;
      else process.env.SKILL_ADAPTER_TEST_SECRET = previous;
    }
  });

  it.each([
    null,
    false,
    42,
    "string",
    { ok: true, result: "not-an-envelope", artifacts: ["../not-a-handle"] },
  ])("roundtrips raw JSON %j without promoting its fields to artifact handles", async (value) => {
    const setup = fixture();
    setup.runtime.prepareEnvironment({ skillId, toolName: "node-json" });
    expect(await setup.start("node-json", value).result).toMatchObject({
      result: value,
      artifacts: [],
    });
  });

  it.skipIf(!shell)(
    "executes real Shell with literal args, no stdin, text output and envelope artifacts",
    async () => {
      const setup = fixture();
      setup.runtime.prepareEnvironment({ skillId, runtime: "node" });
      expect(() => setup.start("shell-text")).toThrow(
        expect.objectContaining({ code: "E_SKILL_ENVIRONMENT_REQUIRED" }),
      );
      setup.runtime.prepareEnvironment({ skillId, toolName: "shell-text" });
      const text = await setup.start("shell-text").result;
      expect(text).toMatchObject({ result: "a b|$(touch forbidden); echo x|", artifacts: [] });
      expect(fs.existsSync(path.join(setup.artifacts, "task-1", text.runId, "forbidden"))).toBe(
        false,
      );
      expect(await setup.start("shell-envelope").result).toMatchObject({
        result: "shell",
        artifacts: [{ path: "report.txt" }],
      });
    },
  );

  it.skipIf(!shell)("passes raw JSON to real Shell without an envelope", async () => {
    const setup = fixture();
    Object.assign(setup.tools[2]!, {
      inputMode: "json",
      outputMode: "json",
      inputSchema: true,
      outputSchema: true,
    });
    setup.writeTools();
    fs.writeFileSync(
      path.join(setup.skill, "scripts", "text.sh"),
      "IFS= read -r payload || :\nprintf '%s' \"$payload\"\n",
    );
    setup.runtime.grant({ skillId, capabilities: ["externalProcess"] });
    setup.runtime.prepareEnvironment({ skillId, runtime: "shell" });
    const input = { message: "literal ; $(touch forbidden)", value: false };
    expect(await setup.start("shell-text", input).result).toMatchObject({
      result: input,
      artifacts: [],
    });
  });

  it("cancels and times out real Node using the existing owned process-tree path", async () => {
    const setup = fixture();
    setup.runtime.prepareEnvironment({ skillId, runtime: "node" });
    const ownership = { taskId: "task-1", runId: "parent-run", callId: "call-1", token: "token-1" };
    const execution = setup.runner.start(
      { taskId: "task-1", skillId, toolName: "wait", input: null },
      ownership,
      authority,
    );
    expect(setup.runner.cancelOwned({ ...ownership, token: "wrong" })).toBe(false);
    expect(setup.runner.cancelOwned(ownership)).toBe(true);
    await expect(execution.result).rejects.toMatchObject({ code: "E_SKILL_TOOL_CANCELLED" });
    expect(setup.runner.cancelOwned(ownership)).toBe(false);
    const timed = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, { timeoutMs: 50 });
    await expect(
      timed.start(
        { taskId: "task-1", skillId, toolName: "wait", input: null },
        undefined,
        authority,
      ).result,
    ).rejects.toMatchObject({ code: "E_SKILL_TOOL_TIMEOUT" });
  });

  it.each(["node", "shell"] as const)("fails closed for missing %s interpreter", (runtime) => {
    const setup = fixture({ runtime: { backend: "trusted-local" } });
    expect(() => setup.runtime.prepareEnvironment({ skillId, runtime })).toThrow(
      expect.objectContaining({
        code:
          runtime === "node"
            ? "E_SKILL_NODE_NOT_CONFIGURED"
            : process.platform === "win32"
              ? "E_SKILL_RUNTIME_UNAVAILABLE"
              : "E_SKILL_SHELL_NOT_CONFIGURED",
      }),
    );
  });

  it.each(["node", "shell"] as const)(
    "binds %s interpreter bytes and path to the grant",
    (runtime) => {
      const setup = fixture();
      const fake = path.join(setup.directory, runtime);
      fs.writeFileSync(fake, "interpreter-v1");
      setup.store.save({
        ...setup.rootConfig,
        runtime: { backend: "trusted-local", [runtime]: fake },
      });
      setup.runtime.grant({ skillId, capabilities: ["externalProcess"] });
      expect(setup.runtime.review({ skillId, capabilities: ["externalProcess"] })).toMatchObject({
        trustStatus: "active",
      });
      fs.writeFileSync(fake, "interpreter-v2");
      expect(setup.runtime.review({ skillId, capabilities: ["externalProcess"] })).toMatchObject({
        trustStatus: "invalid",
        invalidReasons: expect.arrayContaining(["interpreter_changed"]),
      });
      expect(() => setup.runtime.preparedExecution({ skillId, toolName: "node-envelope" })).toThrow(
        expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
      );
      setup.runtime.grant({ skillId, capabilities: ["externalProcess"] });
      const alternate = path.join(setup.directory, `${runtime}-alternate`);
      fs.copyFileSync(fake, alternate);
      setup.store.save({
        ...setup.rootConfig,
        runtime: { backend: "trusted-local", [runtime]: alternate },
      });
      expect(setup.runtime.review({ skillId, capabilities: ["externalProcess"] })).toMatchObject({
        trustStatus: "invalid",
        invalidReasons: expect.arrayContaining(["interpreter_changed", "runtime_config_changed"]),
      });
    },
  );

  it.each(["node", "shell"] as const)(
    "rejects an invalid %s interpreter before publishing an environment",
    (runtime) => {
      const setup = fixture();
      setup.store.save({
        ...setup.rootConfig,
        runtime: {
          backend: "trusted-local",
          [runtime]: path.join(setup.directory, "missing-executable"),
        },
      });
      setup.runtime.grant({ skillId, capabilities: ["externalProcess"] });
      expect(() => setup.runtime.prepareEnvironment({ skillId, runtime })).toThrow(
        expect.objectContaining({
          code:
            runtime === "node"
              ? "E_SKILL_NODE_INVALID"
              : process.platform === "win32"
                ? "E_SKILL_RUNTIME_UNAVAILABLE"
                : "E_SKILL_SHELL_INVALID",
        }),
      );
      expect(fs.existsSync(setup.environments)).toBe(false);
    },
  );

  it("requires a ready per-runtime environment marker and honors the existing single-writer lock", () => {
    const setup = fixture();
    const environment = setup.runtime.prepareEnvironment({ skillId, runtime: "node" });
    const directory = path.join(setup.environments, environment.key);
    fs.writeFileSync(path.join(directory, "environment.json"), "{}");
    expect(() => setup.start("node-json", null)).toThrow(
      expect.objectContaining({ code: "E_SKILL_ENVIRONMENT_REQUIRED" }),
    );
    const lock = path.join(setup.environments, ".locks", `${environment.key}.lock`);
    fs.mkdirSync(lock, { recursive: true });
    expect(() => setup.runtime.prepareEnvironment({ skillId, runtime: "node" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_ENVIRONMENT_BUSY" }),
    );
    fs.rmSync(lock, { recursive: true });
    expect(setup.runtime.prepareEnvironment({ skillId, runtime: "node" })).toMatchObject({
      cached: false,
    });
  });

  it.each([
    {
      code: "E_SKILL_TOOL_PROTOCOL_INVALID",
      script: 'process.stdout.write("not-json");',
      outputSchema: true,
    },
    {
      code: "E_SKILL_TOOL_PROTOCOL_INVALID",
      script: "process.stdout.write(Buffer.from([255]));",
      outputSchema: true,
    },
    {
      code: "E_SKILL_TOOL_OUTPUT_INVALID",
      script: 'console.log(JSON.stringify("wrong-type"));',
      outputSchema: { type: "number" },
    },
    { code: "E_SKILL_TOOL_EXIT_NONZERO", script: "process.exit(5);", outputSchema: true },
  ])("preserves stable failures for real Node: $code", async ({ code, script, outputSchema }) => {
    const setup = fixture();
    setup.tools[1]!.outputSchema = outputSchema;
    setup.writeTools();
    fs.writeFileSync(path.join(setup.skill, "scripts", "json.cjs"), script);
    setup.runtime.grant({ skillId, capabilities: ["externalProcess"] });
    setup.runtime.prepareEnvironment({ skillId, runtime: "node" });
    await expect(setup.start("node-json", null).result).rejects.toMatchObject({ code });
  });

  it("does not promote escaping Node artifact paths and bounds real process output", async () => {
    const setup = fixture();
    fs.writeFileSync(
      path.join(setup.skill, "scripts", "envelope.cjs"),
      'console.log(JSON.stringify({ok:true,result:{query:"x",args:[],secret:false},artifacts:["../escape.txt"]}));',
    );
    setup.runtime.grant({ skillId, capabilities: ["externalProcess"] });
    setup.runtime.prepareEnvironment({ skillId, runtime: "node" });
    await expect(setup.start("node-envelope", { query: "x" }).result).rejects.toMatchObject({
      code: "E_SKILL_TOOL_ARTIFACT_INVALID",
    });
    const bounded = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
      maxStdoutBytes: 16,
    });
    await expect(
      bounded.start(
        { taskId: "task-1", skillId, toolName: "node-envelope", input: { query: "x" } },
        undefined,
        authority,
      ).result,
    ).rejects.toMatchObject({ code: "E_SKILL_TOOL_OUTPUT_LIMIT" });
  });

  it.skipIf(!shell)(
    "rejects Windows Shell even when a host-side Shell environment was prepared",
    () => {
      const setup = fixture();
      setup.runtime.prepareEnvironment({ skillId, runtime: "shell" });
      const windows = new ApplicationSkillToolRunner(setup.runtime, setup.artifacts, {
        platform: "win32",
      });
      expect(() =>
        windows.start(
          { taskId: "task-1", skillId, toolName: "shell-text", input: null },
          undefined,
          authority,
        ),
      ).toThrow(expect.objectContaining({ code: "E_SKILL_TOOL_RUNTIME_UNAVAILABLE" }));
    },
  );

  it("rejects Node dependencies during explicit prepare without installing anything", () => {
    const setup = fixture();
    fs.writeFileSync(
      path.join(setup.skill, "package.json"),
      JSON.stringify({ dependencies: { missing: "1.0.0" } }),
    );
    setup.runtime.grant({ skillId, capabilities: ["externalProcess"] });
    expect(() => setup.runtime.prepareEnvironment({ skillId, runtime: "node" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_DEPENDENCIES_UNAVAILABLE" }),
    );
    expect(fs.existsSync(setup.environments)).toBe(false);
  });

  it("does not downgrade unsupported container tools or Windows Shell to a local interpreter", () => {
    const setup = fixture();
    setup.runtime.prepareEnvironment({ skillId, runtime: "node" });
    setup.store.save({
      ...setup.rootConfig,
      trustLevel: "sandboxed",
      runtime: {
        backend: "container",
        container: {
          engine: "docker",
          image: `example/skill@sha256:${"a".repeat(64)}`,
          network: "none",
        },
      },
    });
    setup.runtime.grant({ skillId, capabilities: ["externalProcess"] });
    expect(() => setup.runtime.preparedExecution({ skillId, toolName: "node-envelope" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_RUNTIME_UNAVAILABLE" }),
    );
    expect(() => setup.runtime.preparedExecution({ skillId, toolName: "shell-text" })).toThrow(
      expect.objectContaining({ code: "E_SKILL_RUNTIME_UNAVAILABLE" }),
    );
  });
});
