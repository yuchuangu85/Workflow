import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { ApplicationSkillCatalog } from "../src/application-skill-catalog";
import {
  BUILTIN_APPLICATION_SKILL_ROOT_ID,
  ensureBuiltinApplicationSkills,
  JIRA_LOG_DOWNLOADER_SKILL_MD,
} from "../src/builtin-application-skills";

function fixture(): { home: string; configFile: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "builtin-application-skills-"));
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
    ]);
  });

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
