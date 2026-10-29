import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { ApplicationSkillActivationService } from "@jira/skill-runtime";
import { ApplicationSkillCatalog } from "../src/application-skill-catalog";
import { ApplicationSkillRuntimeService } from "../src/application-skill-runtime";
import { ApplicationSkillToolRunner } from "../src/application-skill-tool-runner";
import {
  BUILTIN_APPLICATION_SKILL_ROOT_ID,
  ensureBuiltinApplicationSkills,
  JIRA_LOG_DOWNLOADER_SKILL_MD,
  OFFLINE_REPORT_SKILL_NAME,
  builtinApplicationSkillResourcesDirectory,
} from "../src/builtin-application-skills";

const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporary.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(): { home: string; configFile: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "builtin-application-skills-"));
  temporary.push(home);
  return { home, configFile: path.join(home, "config.json") };
}

describe("builtin Application Skills", () => {
  it("materializes jira-log-downloader and advertises one read-only built-in root", () => {
    const setup = fixture();

    const result = ensureBuiltinApplicationSkills(setup.home, setup.configFile);

    expect(result).toMatchObject({ skillUpdated: true, rootAdded: true });
    expect(fs.readFileSync(result.skillFile, "utf8")).toBe(JIRA_LOG_DOWNLOADER_SKILL_MD);
    expect(fs.existsSync(path.join(result.skillDirectory, "scripts"))).toBe(false);
    expect(new SkillRootStore(setup.configFile).list()).toEqual([
      expect.objectContaining({
        id: BUILTIN_APPLICATION_SKILL_ROOT_ID,
        path: result.rootDirectory,
        scope: "user",
        enabled: true,
        priority: -100,
        trustLevel: "read-only",
        runtime: { backend: "trusted-local" },
        status: "available",
      }),
    ]);

    const catalog = new ApplicationSkillCatalog(new SkillRootStore(setup.configFile)).scan();
    expect(catalog.entries).toEqual([
      expect.objectContaining({
        rootId: BUILTIN_APPLICATION_SKILL_ROOT_ID,
        name: "jira-log-downloader",
        compatibility: "standard",
        status: "ready",
      }),
      expect.objectContaining({
        rootId: BUILTIN_APPLICATION_SKILL_ROOT_ID,
        name: OFFLINE_REPORT_SKILL_NAME,
        compatibility: "standard",
        status: "ready",
        tools: [
          expect.objectContaining({ name: "build-report", entry: "scripts/build_report.py" }),
        ],
        resources: expect.objectContaining({ scripts: 1, references: 1, assets: 1 }),
      }),
    ]);
  });

  it("loads bundled references and assets from an immutable activation without granting execution trust", async () => {
    const setup = fixture();
    ensureBuiltinApplicationSkills(setup.home, setup.configFile);
    const store = new SkillRootStore(setup.configFile);
    const skillId = `${BUILTIN_APPLICATION_SKILL_ROOT_ID}/${OFFLINE_REPORT_SKILL_NAME}`;
    const activations = new ApplicationSkillActivationService(
      store,
      path.join(setup.home, "snapshots"),
    );
    const activation = activations.loadSkill({ skillId, scopeId: "offline-read" });
    expect(
      activations.readSkillResource({
        activationId: activation.activationId,
        path: "references/report-guide.txt",
      }),
    ).toMatchObject({ kind: "text", content: expect.stringContaining("Separate observations") });
    expect(
      activations.readSkillResource({
        activationId: activation.activationId,
        path: "assets/report-template.md",
      }),
    ).toMatchObject({ kind: "text", content: expect.stringContaining("{{title}}") });
    const grants = path.join(setup.home, "grants.json");
    const runtime = new ApplicationSkillRuntimeService(
      store,
      path.join(setup.home, "runtime-snapshots"),
      grants,
      path.join(setup.home, "environments"),
    );
    await expect(
      new ApplicationSkillToolRunner(runtime, path.join(setup.home, "artifacts")).run({
        taskId: "denied",
        skillId,
        toolName: "build-report",
        input: { title: "Denied" },
      }),
    ).rejects.toMatchObject({ code: "E_SKILL_GRANT_REQUIRED" });
    expect(fs.existsSync(grants)).toBe(false);
  });

  it("restores bundled script/resource updates while leaving runtime configuration user-owned", () => {
    const setup = fixture();
    const first = ensureBuiltinApplicationSkills(setup.home, setup.configFile);
    const script = path.join(
      first.rootDirectory,
      OFFLINE_REPORT_SKILL_NAME,
      "scripts/build_report.py",
    );
    const bundled = fs.readFileSync(script);
    fs.writeFileSync(script, "stale script\n");
    expect(ensureBuiltinApplicationSkills(setup.home, setup.configFile).skillUpdated).toBe(true);
    expect(fs.readFileSync(script)).toEqual(bundled);
    expect(ensureBuiltinApplicationSkills(setup.home, setup.configFile).skillUpdated).toBe(false);
  });

  it("resolves the packaged Electron resource layout and fails if resources are missing", () => {
    const setup = fixture();
    const original = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    const resourcesPath = path.join(setup.home, "Resources");
    fs.mkdirSync(resourcesPath);
    fs.cpSync(
      builtinApplicationSkillResourcesDirectory(),
      path.join(resourcesPath, "builtin-skills"),
      { recursive: true },
    );
    try {
      Object.defineProperty(process, "resourcesPath", { value: resourcesPath, configurable: true });
      expect(builtinApplicationSkillResourcesDirectory()).toBe(
        path.join(resourcesPath, "builtin-skills"),
      );
      expect(ensureBuiltinApplicationSkills(setup.home, setup.configFile).rootAdded).toBe(true);
      fs.rmSync(path.join(resourcesPath, "builtin-skills"), { recursive: true });
      expect(() => ensureBuiltinApplicationSkills(setup.home, setup.configFile)).toThrow();
    } finally {
      if (original) Object.defineProperty(process, "resourcesPath", original);
      else delete (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    }
  });

  it("uses package resources for an unpackaged Electron development executable", () => {
    const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    const defaultApp = Object.getOwnPropertyDescriptor(process, "defaultApp");
    try {
      Object.defineProperty(process, "resourcesPath", { value: "/unpackaged/electron/Resources", configurable: true });
      Object.defineProperty(process, "defaultApp", { value: true, configurable: true });
      expect(fs.existsSync(path.join(builtinApplicationSkillResourcesDirectory(), "offline-report", "SKILL.md"))).toBe(true);
      expect(builtinApplicationSkillResourcesDirectory()).not.toContain("/unpackaged/electron/");
    } finally {
      if (resources) Object.defineProperty(process, "resourcesPath", resources);
      else delete (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
      if (defaultApp) Object.defineProperty(process, "defaultApp", defaultApp);
      else delete (process as NodeJS.Process & { defaultApp?: boolean }).defaultApp;
    }
  });

  it("keeps Electron and independent CLI bundle packaging declarations in sync with bundled resources", () => {
    const packageRoot = path.resolve(__dirname, "..");
    const builder = fs.readFileSync(path.join(packageRoot, "electron-builder.yml"), "utf8");
    const packCli = fs.readFileSync(path.join(packageRoot, "../../scripts/pack-cli.sh"), "utf8");
    expect(builder).toMatch(/from: resources\/builtin-skills\s+to: builtin-skills/);
    expect(packCli).toContain('json.files.push("resources/builtin-skills")');
    expect(packCli).toContain("packed bundle omits or changes builtin Skill resource");
    expect(packCli).toContain("NODE_VERIFY_BUILTIN_SKILLS");
    for (const relative of [
      "SKILL.md",
      "skill.json",
      "scripts/build_report.py",
      "references/report-guide.txt",
      "assets/report-template.md",
      "requirements.txt",
    ]) {
      expect(
        fs
          .statSync(
            path.join(
              builtinApplicationSkillResourcesDirectory(),
              OFFLINE_REPORT_SKILL_NAME,
              relative,
            ),
          )
          .isFile(),
      ).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32")(
    "stages and npm-packs complete resources using the real CLI staging program",
    () => {
      const setup = fixture();
      const packageRoot = path.resolve(__dirname, "..");
      const packCli = fs.readFileSync(path.join(packageRoot, "../../scripts/pack-cli.sh"), "utf8");
      const stagingProgram = packCli.match(/node <<'NODE_STAGE'\n([\s\S]*?)\nNODE_STAGE/)?.[1];
      expect(stagingProgram).toBeTruthy();
      const root = path.join(setup.home, "fixture-repo");
      const source = path.join(root, "packages", "app-main");
      fs.mkdirSync(path.join(source, "dist"), { recursive: true });
      fs.writeFileSync(path.join(source, "dist", "cli.js"), "module.exports = {};\n");
      fs.writeFileSync(
        path.join(source, "package.json"),
        JSON.stringify({ name: "@jira/app-main", version: "0.1.0", files: ["dist"] }),
      );
      fs.cpSync(
        builtinApplicationSkillResourcesDirectory(),
        path.join(source, "resources", "builtin-skills"),
        { recursive: true },
      );
      const stage = path.join(setup.home, "stage");
      execFileSync(process.execPath, ["-e", stagingProgram!], {
        env: { ...process.env, ROOT: root, STAGE: stage },
      });
      const staged = path.join(stage, "app-main");
      const packagingEnvironment = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^(npm_|pnpm_)/i.test(key)),
      );
      const packResult = JSON.parse(
        execFileSync(
          "npm",
          [
            "pack",
            "--offline",
            "--ignore-scripts",
            "--json",
            "--cache",
            path.join(setup.home, "npm-cache"),
          ],
          {
            cwd: staged,
            encoding: "utf8",
            env: {
              ...packagingEnvironment,
              HOME: setup.home,
              INIT_CWD: staged,
              NPM_CONFIG_USERCONFIG: path.join(setup.home, "isolated-npmrc"),
              NPM_CONFIG_UPDATE_NOTIFIER: "false",
            },
          },
        ),
      ) as Array<{ filename: string }> | Record<string, { filename: string }>;
      const packed = Array.isArray(packResult) ? packResult : Object.values(packResult);
      expect(packed).toEqual([expect.objectContaining({ filename: expect.any(String) })]);
      const relocated = path.join(setup.home, "relocated");
      fs.mkdirSync(relocated);
      execFileSync("tar", ["-xzf", path.join(staged, packed[0]!.filename), "-C", relocated]);
      fs.rmSync(root, { recursive: true });
      fs.rmSync(stage, { recursive: true });
      const extractedResources = path.join(relocated, "package", "resources", "builtin-skills");
      for (const relative of fs.readdirSync(builtinApplicationSkillResourcesDirectory(), {
        recursive: true,
        encoding: "utf8",
      })) {
        const original = path.join(builtinApplicationSkillResourcesDirectory(), relative);
        if (fs.statSync(original).isFile())
          expect(fs.readFileSync(path.join(extractedResources, relative))).toEqual(
            fs.readFileSync(original),
          );
      }
      expect(
        ensureBuiltinApplicationSkills(setup.home, setup.configFile, extractedResources).rootAdded,
      ).toBe(true);
      expect(
        new ApplicationSkillCatalog(new SkillRootStore(setup.configFile))
          .scan()
          .entries.map((entry) => entry.name),
      ).toEqual(["jira-log-downloader", "offline-report"]);
    },
  );

  const python = (process.env.PATH ?? "").split(path.delimiter).flatMap((directory) => {
    for (const name of process.platform === "win32" ? ["python.exe"] : ["python3", "python"]) {
      try {
        const resolved = fs.realpathSync(path.join(directory, name));
        fs.accessSync(resolved, fs.constants.X_OK);
        if (fs.lstatSync(resolved).isFile()) return [resolved];
      } catch {
        /* Try the next interpreter candidate. */
      }
    }
    return [];
  })[0];

  it.skipIf(!python)(
    "executes the offline Python Tool with the real Runtime after explicit grant and environment preparation",
    async () => {
      const setup = fixture();
      const builtin = ensureBuiltinApplicationSkills(setup.home, setup.configFile);
      const store = new SkillRootStore(setup.configFile);
      const { status, ...root } = store.list()[0]!;
      expect(status).toBe("available");
      store.save({
        ...root,
        trustLevel: "trusted-local",
        runtime: { backend: "trusted-local", python },
      });
      const skillId = `${BUILTIN_APPLICATION_SKILL_ROOT_ID}/${OFFLINE_REPORT_SKILL_NAME}`;
      const runtime = new ApplicationSkillRuntimeService(
        store,
        path.join(setup.home, "snapshots"),
        path.join(setup.home, "grants.json"),
        path.join(setup.home, "environments"),
      );
      runtime.grant({ skillId, capabilities: ["python"] });
      runtime.prepareEnvironment({ skillId });
      const artifactRoot = path.join(setup.home, "artifacts");
      const result = await new ApplicationSkillToolRunner(runtime, artifactRoot).run({
        taskId: "offline",
        skillId,
        toolName: "build-report",
        input: { title: "Offline acceptance" },
      });
      expect(result).toMatchObject({
        ok: true,
        result: {
          title: "Offline acceptance",
          guidance: expect.stringContaining("Separate observations"),
        },
        artifacts: [{ path: "report.md" }],
      });
      const reports = fs
        .readdirSync(path.join(artifactRoot, "offline"), { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(`${path.sep}report.md`));
      expect(reports).toHaveLength(1);
      const report = fs.readFileSync(path.join(artifactRoot, "offline", reports[0]!), "utf8");
      expect(report).toContain("# Offline acceptance");
      expect(report).toContain(
        fs
          .readFileSync(
            path.join(
              builtin.rootDirectory,
              OFFLINE_REPORT_SKILL_NAME,
              "references/report-guide.txt",
            ),
            "utf8",
          )
          .trim(),
      );
      expect(report).not.toContain("{{");
    },
    30_000,
  );

  it("is idempotent and safely updates the host-owned SKILL.md", () => {
    const setup = fixture();
    const first = ensureBuiltinApplicationSkills(setup.home, setup.configFile);
    fs.writeFileSync(first.skillFile, "stale bundled instructions\n");

    const second = ensureBuiltinApplicationSkills(setup.home, setup.configFile);
    const third = ensureBuiltinApplicationSkills(setup.home, setup.configFile);

    expect(second).toMatchObject({ skillUpdated: true, rootAdded: false });
    expect(third).toMatchObject({ skillUpdated: false, rootAdded: false });
    expect(fs.readFileSync(first.skillFile, "utf8")).toBe(JIRA_LOG_DOWNLOADER_SKILL_MD);
    expect(new SkillRootStore(setup.configFile).list()).toHaveLength(1);
  });

  it("preserves user changes to an existing built-in root, including disabled state", () => {
    const setup = fixture();
    const customRoot = path.join(setup.home, "custom-disabled-root");
    fs.mkdirSync(customRoot);
    const store = new SkillRootStore(setup.configFile);
    store.save({
      id: BUILTIN_APPLICATION_SKILL_ROOT_ID,
      path: customRoot,
      scope: "workspace",
      enabled: false,
      priority: 77,
      trustLevel: "sandboxed",
      runtime: { backend: "trusted-local", python: process.execPath },
    });

    const result = ensureBuiltinApplicationSkills(setup.home, setup.configFile);

    expect(result.rootAdded).toBe(false);
    expect(store.list()).toEqual([
      expect.objectContaining({
        id: BUILTIN_APPLICATION_SKILL_ROOT_ID,
        path: customRoot,
        scope: "workspace",
        enabled: false,
        priority: 77,
        trustLevel: "sandboxed",
        runtime: { backend: "trusted-local", python: process.execPath },
      }),
    ]);
    expect(fs.readFileSync(result.skillFile, "utf8")).toBe(JIRA_LOG_DOWNLOADER_SKILL_MD);
  });
});
