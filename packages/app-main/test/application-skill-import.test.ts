import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { LocalSkillCatalog, ApplicationSkillActivationService } from "@jira/skill-runtime";
import {
  APPLICATION_SKILL_IMPORT_LIMITS as limits,
  ApplicationSkillImporter,
} from "../src/application-skill-import";

const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporary.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-import-")),
  );
  temporary.push(directory);
  const source = path.join(directory, "source", "example-skill");
  const configFile = path.join(directory, "config.json");
  const managed = path.join(directory, "managed");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(
    path.join(source, "SKILL.md"),
    "---\nname: example-skill\ndescription: Import a complete package.\n---\nRead references/guide.md.\n",
  );
  const importer = new ApplicationSkillImporter(configFile, managed);
  const store = new SkillRootStore(configFile);
  return { directory, source, configFile, managed, importer, store };
}

function file(source: string, relative: string, content: string | Buffer = "data\n") {
  const target = path.join(source, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function expectUnpublished(setup: ReturnType<typeof fixture>) {
  expect(setup.store.list()).toEqual([]);
  if (fs.existsSync(setup.managed)) expect(fs.readdirSync(setup.managed)).toEqual([]);
}

describe("ApplicationSkillImporter", () => {
  it.each(["python", "node", "shell"])("describes the supported %s adapter and its limits without promising automatic execution", (runtime) => {
    const setup = fixture();
    const extension = runtime === "python" ? "py" : runtime === "node" ? "js" : "sh";
    const entry = `scripts/example.${extension}`;
    file(setup.source, entry, "# never executed\n");
    file(setup.source, "skill.json", JSON.stringify({ schemaVersion: 1, tools: [{
      name: "example", description: "Declared runtime", entry, runtime,
      inputSchema: { type: "object" }, outputSchema: { type: "object" },
    }] }));
    const result = setup.importer.import({ path: setup.source });
    expect(result.tools).toBe(1);
    const warnings = result.warnings.join(" ");
    expect(warnings).not.toContain("Only Python");
    expect(warnings).toContain("Python, Node and Shell");
    expect(warnings).toContain("Windows");
    expect(warnings).toContain("dependencies");
    expect(warnings).toContain("trusted local code");
    expect(warnings).toContain("Trust Grant");
  });

  it("preserves a complete package byte-for-byte, registers a read-only Root, and never executes scripts", () => {
    const setup = fixture();
    const marker = path.join(setup.directory, "must-not-run");
    const payloads = {
      "scripts/example.py": `from pathlib import Path\nPath(${JSON.stringify(marker)}).touch()\n`,
      "scripts/nested/helper.sh": "#!/bin/sh\nexit 1\n",
      "references/guide.md": "# Reference\nKeep line endings.\r\n",
      "assets/template.bin": Buffer.from([0, 255, 0, 128, 13, 10]),
      "assets/empty.dat": Buffer.alloc(0),
      "requirements.txt": "# no dependencies\n",
      ".metadata": "hidden files are preserved\n",
    };
    for (const [name, bytes] of Object.entries(payloads)) file(setup.source, name, bytes);
    file(
      setup.source,
      "skill.json",
      JSON.stringify({
        schemaVersion: 1,
        tools: [
          {
            name: "example",
            description: "A declared tool.",
            entry: "scripts/example.py",
            inputSchema: { type: "object" },
            outputSchema: { type: "object" },
          },
        ],
      }),
    );
    fs.mkdirSync(path.join(setup.source, "empty-directory"));

    const result = setup.importer.import({ path: setup.source });

    expect(result).toMatchObject({
      skillId: "imported-example-skill/example-skill",
      rootId: "imported-example-skill",
      name: "example-skill",
      files: 9,
      scripts: 2,
      tools: 1,
    });
    expect(result.warnings.join(" ")).toContain("Trust Grant");
    const root = setup.store.list()[0]!;
    expect(root).toMatchObject({
      path: path.join(setup.managed, "example-skill"),
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    });
    const copied = path.join(root.path, "example-skill");
    for (const [name, bytes] of Object.entries(payloads))
      expect(fs.readFileSync(path.join(copied, name))).toEqual(Buffer.from(bytes));
    expect(fs.statSync(path.join(copied, "empty-directory")).isDirectory()).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readdirSync(setup.managed)).toEqual(["example-skill"]);
    fs.rmSync(path.dirname(setup.source), { recursive: true });
    const activation = new ApplicationSkillActivationService(
      setup.store,
      path.join(setup.directory, "snapshots"),
    );
    const loaded = activation.loadSkill({ skillId: result.skillId, scopeId: "imported" });
    expect(
      activation.readSkillResource({
        activationId: loaded.activationId,
        path: "references/guide.md",
      }),
    ).toMatchObject({ kind: "text", content: payloads["references/guide.md"] });
    expect(
      activation.readSkillResource({
        activationId: loaded.activationId,
        path: "assets/template.bin",
      }),
    ).toMatchObject({ kind: "artifact" });
  });

  it("imports instruction-only packages without inventing commands or changing package identity", () => {
    const setup = fixture();
    file(setup.source, "scripts/example.sh", "echo not-a-tool\n");
    const result = setup.importer.import({ path: setup.source, name: "team-copy" });
    expect(result).toMatchObject({
      skillId: "imported-team-copy/example-skill",
      name: "example-skill",
      scripts: 1,
      tools: 0,
    });
    expect(result.warnings.join(" ")).toContain("No executable Tool");
    expect(
      fs.existsSync(path.join(setup.managed, "team-copy", "example-skill", "skill.json")),
    ).toBe(false);
  });

  it.each([
    ["legacy", "SKILL.md", "# Legacy instructions\n"],
    ["invalid", "skill.json", "{not-json"],
  ])(
    "reports %s compatibility from LocalSkillCatalog without discarding package files",
    (compatibility, relative, content) => {
      const setup = fixture();
      file(setup.source, relative, content);
      const result = setup.importer.import({ path: setup.source });
      expect(result.tools).toBe(0);
      expect(result.warnings.join(" ")).toContain(`compatibility: ${compatibility}`);
      expect(new LocalSkillCatalog(setup.store).scan().entries[0]!.compatibility).toBe(
        compatibility,
      );
    },
  );

  it.each([
    "../escape",
    "/tmp/escape",
    "a/b",
    "a\\b",
    ".",
    "..",
    "CON",
    "nul",
    "",
    "A",
    "a".repeat(65),
  ])("rejects unsafe namespace %j", (name) => {
    const setup = fixture();
    expect(() => setup.importer.import({ path: setup.source, name })).toThrow();
    expectUnpublished(setup);
  });

  it("does not overwrite a package or an existing configured Root", () => {
    const setup = fixture();
    const first = setup.importer.import({ path: setup.source });
    file(setup.source, "SKILL.md", "changed\n");
    expect(() => setup.importer.import({ path: setup.source })).toThrow(
      expect.objectContaining({ code: "E_CONFLICT" }),
    );
    expect(
      fs.readFileSync(
        path.join(setup.managed, "example-skill", "example-skill", "SKILL.md"),
        "utf8",
      ),
    ).toContain("name: example-skill");
    expect(setup.store.list()).toHaveLength(1);
    expect(first.rootId).toBe(setup.store.list()[0]!.id);
  });

  it("rejects preexisting destination directories even when empty and preserves them", () => {
    const setup = fixture();
    fs.mkdirSync(path.join(setup.managed, "example-skill"), { recursive: true });
    expect(() => setup.importer.import({ path: setup.source })).toThrow(
      expect.objectContaining({ code: "E_CONFLICT" }),
    );
    expect(fs.readdirSync(path.join(setup.managed, "example-skill"))).toEqual([]);
    expect(setup.store.list()).toEqual([]);
  });

  it("rejects a Standard identity conflict even in a different managed namespace", () => {
    const setup = fixture();
    setup.importer.import({ path: setup.source });
    expect(() => setup.importer.import({ path: setup.source, name: "second-copy" })).toThrow(
      expect.objectContaining({ code: "E_CONFLICT" }),
    );
    expect(fs.readdirSync(setup.managed)).toEqual(["example-skill"]);
    expect(setup.store.list()).toHaveLength(1);
    expect(new LocalSkillCatalog(setup.store).scan().entries[0]!.status).toBe("ready");
  });

  it("preserves an existing Root configuration even when its destination is unavailable", () => {
    const setup = fixture();
    const original = {
      id: "imported-example-skill",
      path: path.join(setup.directory, "unavailable"),
      scope: "user",
      enabled: false,
      priority: 12,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    };
    setup.store.save(original);
    expect(() => setup.importer.import({ path: setup.source })).toThrow(
      expect.objectContaining({ code: "E_CONFLICT" }),
    );
    expect(setup.store.list()).toEqual([expect.objectContaining(original)]);
    expect(fs.existsSync(setup.managed)).toBe(false);
  });

  it.each(["file", "directory", "dangling", "hidden"])(
    "rejects %s symlinks and cleans staging",
    (kind) => {
      const setup = fixture();
      const outside = file(setup.directory, "outside/secret", "must not copy");
      const link = kind === "hidden" ? ".hidden-link" : "linked";
      fs.symlinkSync(
        kind === "directory"
          ? path.dirname(outside)
          : kind === "dangling"
            ? `${outside}-missing`
            : outside,
        path.join(setup.source, link),
        kind === "directory" ? "dir" : "file",
      );
      expect(() => setup.importer.import({ path: setup.source })).toThrow(/symlink/);
      expectUnpublished(setup);
      expect(fs.readFileSync(outside, "utf8")).toBe("must not copy");
    },
  );

  it("rejects a symlink source or managed root", () => {
    const setup = fixture();
    const linked = path.join(setup.directory, "linked-source");
    fs.symlinkSync(setup.source, linked, "dir");
    expect(() => setup.importer.import({ path: linked })).toThrow(/symlink/);
    fs.mkdirSync(path.join(setup.directory, "outside"));
    fs.symlinkSync(path.join(setup.directory, "outside"), setup.managed, "dir");
    expect(() => setup.importer.import({ path: setup.source })).toThrow(/symlink/);
    expect(setup.store.list()).toEqual([]);
    expect(fs.readdirSync(path.join(setup.directory, "outside"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "rejects FIFOs without opening/blocking and rejects hardlinks",
    () => {
      const setup = fixture();
      const fifo = path.join(setup.source, "fifo");
      execFileSync("mkfifo", [fifo]);
      expect(() => setup.importer.import({ path: setup.source })).toThrow(/special files/);
      fs.unlinkSync(fifo);
      fs.linkSync(file(setup.directory, "outside-secret"), path.join(setup.source, "hardlink"));
      expect(() => setup.importer.import({ path: setup.source })).toThrow(/hardlinks/);
      expectUnpublished(setup);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects cross-platform path escapes and case collisions",
    () => {
      const setup = fixture();
      const unsafe = file(setup.source, "..\\escape", "bad");
      expect(() => setup.importer.import({ path: setup.source })).toThrow(/unsafe path/);
      fs.unlinkSync(unsafe);
      file(setup.source, "a");
      file(setup.source, "A");
      // Some host filesystems fold case already; portable collisions cannot coexist there.
      if (
        fs.readdirSync(setup.source).includes("A") &&
        fs.readdirSync(setup.source).includes("a")
      ) {
        expect(() => setup.importer.import({ path: setup.source })).toThrow(/colliding/);
        expectUnpublished(setup);
      }
    },
  );

  it.each(["file", "metadata", "count", "directories", "depth"])(
    "enforces the %s limit before publishing",
    (kind) => {
      const setup = fixture();
      if (kind === "file" || kind === "metadata") {
        const target =
          kind === "metadata"
            ? path.join(setup.source, "SKILL.md")
            : file(setup.source, "large.bin", "");
        fs.truncateSync(
          target,
          (kind === "metadata" ? limits.metadataBytes : limits.fileBytes) + 1,
        );
      } else if (kind === "count") {
        for (let i = 0; i < limits.files; i++) file(setup.source, `file-${i}`, "");
      } else if (kind === "directories") {
        for (let i = 0; i < limits.directories; i++)
          fs.mkdirSync(path.join(setup.source, `dir-${i}`));
      } else {
        fs.mkdirSync(
          path.join(setup.source, ...Array.from({ length: limits.depth + 1 }, () => "d")),
          { recursive: true },
        );
      }
      expect(() => setup.importer.import({ path: setup.source })).toThrow(/limit exceeded/);
      expectUnpublished(setup);
    },
  );

  it("rolls back an unpublished copy when configuration registration fails", () => {
    const setup = fixture();
    vi.spyOn(SkillRootStore.prototype, "save").mockImplementation(() => {
      throw new Error("configuration write failed");
    });
    expect(() => setup.importer.import({ path: setup.source })).toThrow(
      "configuration write failed",
    );
    expectUnpublished(setup);
  });

  it("keeps a complete package if config committed before a secondary persistence failure", () => {
    const setup = fixture();
    const save = SkillRootStore.prototype.save;
    vi.spyOn(SkillRootStore.prototype, "save").mockImplementation(function (
      this: SkillRootStore,
      value,
    ) {
      save.call(this, value);
      throw new Error("backup persistence failed");
    });
    expect(() => setup.importer.import({ path: setup.source })).toThrow(
      "backup persistence failed",
    );
    expect(new LocalSkillCatalog(setup.store).loadable()).toHaveLength(1);
    expect(fs.readdirSync(setup.managed)).toEqual(["example-skill"]);
  });

  it("enforces the aggregate byte limit using bounded reads", () => {
    const setup = fixture();
    for (let index = 0; index < 5; index++) {
      fs.truncateSync(file(setup.source, `large-${index}.bin`, ""), limits.fileBytes);
    }
    expect(() => setup.importer.import({ path: setup.source })).toThrow(
      /package size limit exceeded/,
    );
    expectUnpublished(setup);
  });

  it("never exposes a partial package in the configured Root and does not clobber a raced-in destination", () => {
    const setup = fixture();
    const originalSave = SkillRootStore.prototype.save;
    const check = vi.spyOn(SkillRootStore.prototype, "save").mockImplementation(function (
      this: SkillRootStore,
      value,
    ) {
      expect(
        fs.readFileSync(
          path.join(setup.managed, "example-skill", "example-skill", "SKILL.md"),
          "utf8",
        ),
      ).toContain("name: example-skill");
      return originalSave.call(this, value);
    });
    setup.importer.import({ path: setup.source });
    expect(check).toHaveBeenCalledOnce();
    check.mockRestore();

    const raced = fixture();
    const originalScan = LocalSkillCatalog.prototype.scan;
    vi.spyOn(LocalSkillCatalog.prototype, "scan").mockImplementation(function (
      this: LocalSkillCatalog,
    ) {
      fs.mkdirSync(path.join(raced.managed, "example-skill"));
      return originalScan.call(this);
    });
    expect(() => raced.importer.import({ path: raced.source })).toThrow(
      expect.objectContaining({ code: "E_CONFLICT" }),
    );
    expect(fs.readdirSync(raced.managed)).toEqual(["example-skill"]);
    expect(fs.readdirSync(path.join(raced.managed, "example-skill"))).toEqual([]);
    expect(raced.store.list()).toEqual([]);
  });

  it("detects a source file replaced after its initial inspection", () => {
    const setup = fixture();
    const target = file(setup.source, "script.py", "print('original')\n");
    const open = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === target) {
        fs.unlinkSync(target);
        fs.symlinkSync(path.join(setup.source, "SKILL.md"), target);
      }
      return open(...args);
    });
    expect(() => setup.importer.import({ path: setup.source })).toThrow();
    expectUnpublished(setup);
  });

  it("fails closed on corrupt config without overwriting it", () => {
    const setup = fixture();
    fs.writeFileSync(setup.configFile, "{broken");
    expect(() => setup.importer.import({ path: setup.source })).toThrow(
      /configuration must be valid/,
    );
    expect(fs.readFileSync(setup.configFile, "utf8")).toBe("{broken");
    expect(fs.existsSync(setup.managed)).toBe(false);
  });

  it("rejects source/destination overlap and non-directory input", () => {
    const setup = fixture();
    const overlap = new ApplicationSkillImporter(
      setup.configFile,
      path.join(setup.source, "managed"),
    );
    expect(() => overlap.import({ path: setup.source })).toThrow(/overlap/);
    expect(fs.existsSync(path.join(setup.source, "managed"))).toBe(false);
    expect(() => setup.importer.import({ path: path.join(setup.source, "SKILL.md") })).toThrow(
      /source must be a directory/,
    );
    expect(() => setup.importer.import({ path: "relative-path" })).toThrow(/absolute/);
    expect(setup.store.list()).toEqual([]);
  });
});
