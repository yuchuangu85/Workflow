import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import {
  ApplicationSkillRuntimeService,
  type ApplicationSkillCommandRunner,
  type ApplicationSkillRuntimeError,
} from "../src/application-skill-runtime";

function writeSkill(directory: string): void {
  fs.mkdirSync(path.join(directory, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    "---\nname: log-analysis\ndescription: Analyze logs safely.\n---\n\n# Log analysis\n",
  );
  fs.writeFileSync(path.join(directory, "scripts", "analyze.py"), "print('never execute')\n");
  fs.writeFileSync(
    path.join(directory, "requirements.txt"),
    "example==1.0 --hash=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
  );
}

function fakePython(directory: string, name = "python"): string {
  const interpreter = path.join(directory, name);
  fs.writeFileSync(interpreter, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(interpreter, 0o755);
  return interpreter;
}

interface FixtureOptions {
  failPip?: boolean;
  onCommand?: (command: string, args: string[]) => void;
}

function fixture(options: FixtureOptions = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-runtime-"));
  const root = path.join(directory, "root");
  const skill = path.join(root, "log-analysis");
  const interpreter = fakePython(directory);
  const configFile = path.join(directory, "config.json");
  writeSkill(skill);
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      version: 1,
      skills: {
        roots: [{
          id: "workspace",
          path: root,
          scope: "workspace",
          enabled: true,
          priority: 10,
          trustLevel: "trusted-local",
          runtime: { backend: "trusted-local", python: interpreter },
        }],
      },
    }),
  );
  const calls: Array<{ command: string; args: string[] }> = [];
  const runner: ApplicationSkillCommandRunner = (command, args) => {
    calls.push({ command, args: [...args] });
    options.onCommand?.(command, args);
    if (args.join(" ") === "--version") return { status: 0, stdout: "Python 3.12.4\n", stderr: "" };
    if (args.join(" ") === "-m venv --help") return { status: 0, stdout: "venv help\n", stderr: "" };
    if (args[0] === "-m" && args[1] === "venv") {
      const environment = args.at(-1)!;
      fs.mkdirSync(path.join(environment, "bin"), { recursive: true });
      fs.writeFileSync(path.join(environment, "bin", "python"), "#!/bin/sh\nexit 0\n");
      fs.chmodSync(path.join(environment, "bin", "python"), 0o755);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args.includes("pip")) {
      if (options.failPip) return { status: 1, stdout: "", stderr: "offline wheel missing" };
      expect(args).toEqual(expect.arrayContaining(["--no-index", "--require-hashes"]));
      return { status: 0, stdout: "installed offline\n", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unexpected command" };
  };
  const snapshots = path.join(directory, "workspaces");
  const grants = path.join(directory, "trust-grants.json");
  const environments = path.join(directory, "environments");
  return {
    directory,
    root,
    skill,
    interpreter,
    configFile,
    store: new SkillRootStore(configFile),
    snapshots,
    grants,
    environments,
    calls,
    service: new ApplicationSkillRuntimeService(
      new SkillRootStore(configFile),
      snapshots,
      grants,
      environments,
      { runCommand: runner },
    ),
  };
}

const skillId = "workspace/log-analysis";
const capabilities = ["python"] as const;

describe("ApplicationSkillRuntimeService", () => {
  it("invalidates the Grant and prepared environment when Python changes at the same path", () => {
    const setup = fixture();
    setup.service.grant({ skillId, capabilities });
    const environment = setup.service.prepareEnvironment({ skillId });
    const originalGrant = fs.readFileSync(setup.grants, "utf8");

    fs.writeFileSync(setup.interpreter, "#!/bin/sh\n# replaced Python, same version\nexit 0\n");

    expect(setup.service.review({ skillId, capabilities })).toMatchObject({
      trustStatus: "invalid",
      invalidReasons: expect.arrayContaining(["interpreter_changed"]),
    });
    expect(() => setup.service.preparedExecution({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
    );
    expect(() => setup.service.prepareEnvironment({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
    );
    expect(fs.readFileSync(setup.grants, "utf8")).toBe(originalGrant);
    setup.service.grant({ skillId, capabilities });
    expect(() => setup.service.preparedExecution({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_ENVIRONMENT_REQUIRED" }),
    );
    expect(setup.service.prepareEnvironment({ skillId })).toMatchObject({ cached: false });
    expect(setup.service.prepareEnvironment({ skillId }).key).not.toBe(environment.key);
  });

  it("invalidates identical-content Python replacement by stable file identity", () => {
    const setup = fixture();
    setup.service.grant({ skillId, capabilities });
    const replacement = fakePython(setup.directory, "replacement");
    fs.renameSync(replacement, setup.interpreter);
    expect(setup.service.review({ skillId, capabilities })).toMatchObject({
      trustStatus: "invalid",
      invalidReasons: expect.arrayContaining(["interpreter_changed"]),
    });
  });

  it.skipIf(process.platform === "win32")("invalidates Python path and symlink changes without renewing trust", () => {
    const setup = fixture();
    const configured = setup.store.list()[0]!;
    const original = {
      id: configured.id, path: configured.path, scope: configured.scope, enabled: configured.enabled,
      priority: configured.priority, trustLevel: configured.trustLevel, runtime: configured.runtime,
    };
    setup.service.grant({ skillId, capabilities });
    const alternate = fakePython(setup.directory, "alternate-python");
    setup.store.save({ ...original, runtime: { ...original.runtime, python: alternate } });
    expect(setup.service.review({ skillId, capabilities })).toMatchObject({
      trustStatus: "invalid",
      invalidReasons: expect.arrayContaining(["interpreter_changed"]),
    });
    setup.store.save(original);
    fs.unlinkSync(setup.interpreter);
    fs.symlinkSync(alternate, setup.interpreter);
    expect(setup.service.review({ skillId, capabilities })).toMatchObject({
      trustStatus: "invalid",
      invalidReasons: expect.arrayContaining(["interpreter_changed"]),
    });
    expect(() => setup.service.preparedExecution({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
    );
  });

  it.each(["probe", "venv", "pip"])("does not publish a ready environment if Python drifts during %s", (phase) => {
    const setup = fixture({
      onCommand: (_command, args) => {
        if ((phase === "probe" && args[0] === "--version") ||
            (phase === "venv" && args[1] === "venv" && args[2] !== "--help") ||
            (phase === "pip" && args.includes("pip"))) {
          fs.writeFileSync(setup.interpreter, `#!/bin/sh\n# drift during ${phase}\nexit 0\n`);
        }
      },
    });
    setup.service.grant({ skillId, capabilities });
    expect(() => setup.service.prepareEnvironment({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
    );
    const published = fs.existsSync(setup.environments)
      ? fs.readdirSync(setup.environments).filter((entry) => !entry.startsWith("."))
      : [];
    expect(published).toEqual([]);
    expect(setup.service.review({ skillId, capabilities }).trustStatus).toBe("invalid");
  });

  it("rechecks Python identity after execution-time probes and rejects a replaced venv interpreter", () => {
    let drift = false;
    const setup = fixture({ onCommand: (_command, args) => {
      if (drift && args[0] === "--version") {
        fs.writeFileSync(setup.interpreter, "#!/bin/sh\n# execution-time drift\nexit 0\n");
      }
    } });
    setup.service.grant({ skillId, capabilities });
    setup.service.prepareEnvironment({ skillId });
    const binding = setup.service.preparedExecution({ skillId });
    if (binding.runtime !== "python" || binding.backend !== "trusted-local") throw new Error("expected Python");
    fs.writeFileSync(binding.python, "#!/bin/sh\n# replaced environment interpreter\nexit 0\n");
    expect(() => setup.service.preparedExecution({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_ENVIRONMENT_REQUIRED" }),
    );
    setup.service.prepareEnvironment({ skillId });
    drift = true;
    expect(() => setup.service.preparedExecution({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_GRANT_INVALID" }),
    );
  });

  it("将 Grant 绑定实际 Root、Bundle、能力和 Runtime，并在关键输入变化后 fail closed", () => {
    const setup = fixture();

    expect(setup.service.review({ skillId, capabilities })).toMatchObject({
      trustLevel: "trusted-local",
      trustStatus: "missing",
      runtimeBackend: "trusted-local",
      capabilities: ["python"],
    });
    const grant = setup.service.grant({ skillId, capabilities });
    expect(grant).toMatchObject({ trustStatus: "active", capabilities: ["python"] });
    expect(grant.bundleHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(grant)).not.toContain(setup.root);
    expect(JSON.stringify(grant)).not.toContain(setup.interpreter);

    fs.writeFileSync(path.join(setup.skill, "requirements.txt"), "changed==2.0 --hash=sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n");
    expect(setup.service.review({ skillId, capabilities })).toMatchObject({
      trustStatus: "invalid",
      invalidReasons: expect.arrayContaining(["bundle_changed"]),
    });

    const renewed = setup.service.grant({ skillId, capabilities });
    expect(renewed.trustStatus).toBe("active");
    expect(setup.service.review({ skillId, capabilities: ["python", "network"] })).toMatchObject({
      trustStatus: "invalid",
      invalidReasons: expect.arrayContaining(["capabilities_changed"]),
    });

    const alternateRoot = path.join(setup.directory, "alternate-root");
    fs.cpSync(setup.root, alternateRoot, { recursive: true });
    setup.store.save({
      id: "workspace",
      path: alternateRoot,
      scope: "workspace",
      enabled: true,
      priority: 10,
      trustLevel: "sandboxed",
      runtime: {
        backend: "container",
        container: {
          engine: "podman",
          image: "registry.example/skill@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          network: "none",
        },
      },
    });
    expect(setup.service.review({ skillId, capabilities })).toMatchObject({
      trustStatus: "invalid",
      invalidReasons: expect.arrayContaining(["root_path_changed", "runtime_backend_changed", "runtime_config_changed", "interpreter_changed"]),
    });

    expect(setup.service.revoke({ skillId })).toMatchObject({ trustStatus: "revoked" });
  });

  it("显式检查 Python 并在固定 requirements 下通过单写锁原子发布离线环境缓存", () => {
    const setup = fixture();
    setup.service.grant({ skillId, capabilities });

    expect(setup.service.checkPython({ skillId })).toMatchObject({
      executable: true,
      version: "3.12.4",
      venvSupported: true,
    });
    const environment = setup.service.prepareEnvironment({ skillId });
    expect(environment).toMatchObject({ state: "ready", cached: false });
    expect(environment.progress).toEqual(expect.arrayContaining(["checking_python", "creating_venv", "installing_offline", "ready"]));
    expect(fs.existsSync(path.join(setup.environments, environment.key, "environment.json"))).toBe(true);
    expect(setup.calls.some((call) => call.args.includes("--no-index"))).toBe(true);

    expect(setup.service.prepareEnvironment({ skillId })).toMatchObject({
      state: "ready",
      cached: true,
      key: environment.key,
    });

    fs.rmSync(path.join(setup.environments, environment.key), { recursive: true });
    fs.mkdirSync(path.join(setup.environments, ".locks", `${environment.key}.lock`), { recursive: true });
    expect(() => setup.service.prepareEnvironment({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_ENVIRONMENT_BUSY" } as Partial<ApplicationSkillRuntimeError>),
    );
  });

  it("环境失败时清理 staging，且不会把半成品标成 ready", () => {
    const setup = fixture({ failPip: true });
    setup.service.grant({ skillId, capabilities });

    expect(() => setup.service.prepareEnvironment({ skillId })).toThrow(
      expect.objectContaining({ code: "E_SKILL_ENVIRONMENT_FAILED" } as Partial<ApplicationSkillRuntimeError>),
    );
    const published = fs.existsSync(setup.environments)
      ? fs.readdirSync(setup.environments).filter((entry) => !entry.startsWith("."))
      : [];
    expect(published).toEqual([]);
  });
});
