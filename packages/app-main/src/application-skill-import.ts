import fs from "node:fs";
import * as path from "node:path";
import { ConfigStore, SkillRootStore, type SkillRootConfig } from "@jira/core-config";
import { LocalSkillCatalog } from "@jira/skill-runtime";
import {
  TypedError,
  type ImportApplicationSkillDto,
  type ImportedApplicationSkillDto,
} from "@jira/shared-ipc";

export const APPLICATION_SKILL_IMPORT_LIMITS = Object.freeze({
  files: 2048,
  directories: 256,
  depth: 16,
  fileBytes: 50 * 1024 * 1024,
  totalBytes: 200 * 1024 * 1024,
  metadataBytes: 512 * 1024,
});

const NAMESPACE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

function invalid(message: string): never {
  throw new TypedError("E_VALIDATION", `Application Skill import: ${message}`);
}

function portableComponent(name: string): void {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    /[<>:"/\\|?*]/.test(name) ||
    /[. ]$/.test(name) ||
    [...name].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    DEVICE_NAME.test(name) ||
    Buffer.byteLength(name) > 255
  )
    invalid(`unsafe path component: ${JSON.stringify(name)}`);
}

function managedDestination(directory: string): string {
  const suffix: string[] = [];
  let ancestor = path.resolve(directory);
  while (!fs.existsSync(ancestor)) {
    // existsSync is false for a dangling symlink as well as a missing path.
    try {
      if (fs.lstatSync(ancestor).isSymbolicLink())
        invalid("managedRoot must not contain dangling symlinks");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    suffix.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  if (suffix.length === 0 && fs.lstatSync(ancestor).isSymbolicLink())
    invalid("managedRoot must not be a symlink");
  return path.join(fs.realpathSync(ancestor), ...suffix);
}

function contains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
}

function sameFile(before: fs.Stats, after: fs.Stats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

/** Bounded, byte-preserving copy. No package code, hooks, or dependency installer runs. */
function copyPackage(source: string, destination: string): { files: number; scripts: number } {
  let files = 0;
  let scripts = 0;
  let directories = 0;
  let bytes = 0;
  const buffer = Buffer.alloc(64 * 1024);

  const visit = (directory: string, target: string, depth: number): void => {
    if (depth > APPLICATION_SKILL_IMPORT_LIMITS.depth) invalid("directory depth limit exceeded");
    if (++directories > APPLICATION_SKILL_IMPORT_LIMITS.directories)
      invalid("directory count limit exceeded");
    const before = fs.lstatSync(directory);
    if (
      before.isSymbolicLink() ||
      !before.isDirectory() ||
      fs.realpathSync(directory) !== directory
    ) {
      invalid("directory changed or is a symlink");
    }
    fs.mkdirSync(target, { mode: 0o700 });
    const names = new Set<string>();
    // opendir keeps even an adversarially large source directory bounded in memory.
    const handle = fs.opendirSync(directory);
    try {
      let item: fs.Dirent | null;
      while ((item = handle.readSync()) !== null) {
        portableComponent(item.name);
        const folded = item.name.normalize("NFC").toLowerCase();
        if (names.has(folded)) invalid("case/Unicode-colliding package paths");
        names.add(folded);
        const from = path.join(directory, item.name);
        const to = path.join(target, item.name);
        if (!contains(source, from) || !contains(destination, to)) invalid("path escape");
        const stat = fs.lstatSync(from);
        if (stat.isSymbolicLink()) invalid("symlinks are not allowed");
        if (stat.isDirectory()) {
          visit(from, to, depth + 1);
          continue;
        }
        if (!stat.isFile() || stat.nlink !== 1)
          invalid("special files and hardlinks are not allowed");
        if (++files > APPLICATION_SKILL_IMPORT_LIMITS.files) invalid("file count limit exceeded");
        if (stat.size > APPLICATION_SKILL_IMPORT_LIMITS.fileBytes)
          invalid("file size limit exceeded");
        bytes += stat.size;
        if (bytes > APPLICATION_SKILL_IMPORT_LIMITS.totalBytes)
          invalid("package size limit exceeded");
        const relative = path.relative(source, from);
        if (
          (relative === "SKILL.md" || relative === "skill.json") &&
          stat.size > APPLICATION_SKILL_IMPORT_LIMITS.metadataBytes
        ) {
          invalid("metadata size limit exceeded");
        }
        if (relative.startsWith(`scripts${path.sep}`)) scripts++;
        // O_NONBLOCK prevents a raced-in FIFO from blocking before fstat can reject it.
        const input = fs.openSync(
          from,
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
        );
        try {
          const opened = fs.fstatSync(input);
          if (
            !opened.isFile() ||
            opened.nlink !== 1 ||
            !sameFile(stat, opened) ||
            fs.realpathSync(from) !== from
          ) {
            invalid("source file changed during import");
          }
          const output = fs.openSync(to, "wx", 0o600);
          try {
            let offset = 0;
            while (offset < stat.size) {
              const count = fs.readSync(
                input,
                buffer,
                0,
                Math.min(buffer.length, stat.size - offset),
                offset,
              );
              if (count === 0) invalid("source file truncated during import");
              let written = 0;
              while (written < count)
                written += fs.writeSync(output, buffer, written, count - written);
              offset += count;
            }
            if (!sameFile(stat, fs.fstatSync(input)) || !sameFile(stat, fs.lstatSync(from))) {
              invalid("source file changed during import");
            }
          } finally {
            fs.closeSync(output);
          }
        } finally {
          fs.closeSync(input);
        }
      }
    } finally {
      handle.closeSync();
    }
    if (!sameFile(before, fs.lstatSync(directory)) || fs.realpathSync(directory) !== directory) {
      invalid("source directory changed during import");
    }
  };

  visit(source, destination, 0);
  return { files, scripts };
}

/** Directory-only installer. Archive extraction is deliberately outside this boundary. */
export class ApplicationSkillImporter {
  constructor(
    private readonly configFile: string,
    private readonly managedRoot: string,
  ) {}

  import(input: ImportApplicationSkillDto): ImportedApplicationSkillDto {
    if (
      !input ||
      typeof input.path !== "string" ||
      !path.isAbsolute(input.path) ||
      input.path.includes("\0")
    ) {
      invalid("path must be an absolute directory path");
    }
    if (!path.isAbsolute(this.managedRoot)) invalid("managedRoot must be absolute");
    const requested = path.resolve(input.path);
    const stat = fs.lstatSync(requested);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      invalid("source must be a directory, not a symlink or archive");
    const source = fs.realpathSync(requested);
    const packageName = path.basename(source);
    portableComponent(packageName);
    const name = input.name ?? packageName;
    if (typeof name !== "string" || !NAMESPACE.test(name) || DEVICE_NAME.test(name))
      invalid("name must be a portable lowercase package namespace (1-64 characters)");
    const skillFile = fs.lstatSync(path.join(source, "SKILL.md"));
    if (!skillFile.isFile() || skillFile.isSymbolicLink())
      invalid("SKILL.md must be a regular file");

    const config = new ConfigStore({ userFile: this.configFile, defaults: { version: 1 } }).load();
    if (config.source === "fallback" || config.warnings.length)
      invalid("configuration must be valid before importing");
    const store = new SkillRootStore(this.configFile);
    const rootId = `imported-${name}`;
    const conflict = (): never => {
      throw new TypedError("E_CONFLICT", `Application Skill namespace already exists: ${name}`);
    };
    if (store.list().some((root) => root.id.toLowerCase() === rootId)) conflict();

    const managed = managedDestination(this.managedRoot);
    if (contains(source, managed) || contains(managed, source))
      invalid("source and managedRoot must not overlap");
    fs.mkdirSync(managed, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(managed).isSymbolicLink() || fs.realpathSync(managed) !== managed)
      invalid("managedRoot changed during import");
    const destination = path.join(managed, name);
    const lock = path.join(managed, `.${name}.import-lock`);
    let lockHandle: number;
    try {
      lockHandle = fs.openSync(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") conflict();
      throw error;
    }
    let staging: string | undefined;
    let reserved = false;
    try {
      if (fs.readdirSync(managed).some((entry) => entry.normalize("NFC").toLowerCase() === name))
        conflict();
      staging = fs.mkdtempSync(path.join(managed, ".import-"));
      const counts = copyPackage(source, path.join(staging, packageName));
      const root: SkillRootConfig = {
        id: rootId,
        path: staging,
        scope: "user",
        enabled: true,
        priority: 0,
        trustLevel: "read-only",
        runtime: { backend: "trusted-local" },
      };
      const scan = new LocalSkillCatalog({
        list: () => [...store.list(), { ...root, status: "available" }],
      }).scan();
      const entry = scan.entries.find(
        (candidate) => candidate.rootId === rootId && candidate.relativePath === packageName,
      );
      if (!entry) invalid("copied package could not be inspected by LocalSkillCatalog");
      if (entry.status === "conflict") {
        throw new TypedError(
          "E_CONFLICT",
          `Application Skill identity conflicts with an existing package: ${entry.skillId}`,
        );
      }
      const warnings = [...entry.reasons];
      if (entry.compatibility !== "standard")
        warnings.unshift(
          `Package compatibility: ${entry.compatibility}; executable tools are unavailable.`,
        );
      if (entry.tools.length === 0)
        warnings.push(
          "No executable Tool is available; skill.json must explicitly declare compatible tools. No commands were generated.",
        );
      if (entry.tools.length > 0)
        warnings.push(
          "Python, Node and Shell adapters require explicitly declared tools, configured interpreters and prepared environments. Python dependencies use offline pinned requirements; Node tools with external dependencies are unsupported. Shell and container execution are unavailable on Windows; containers currently support Python only. Trusted-local execution runs trusted local code without OS-enforced file or network isolation. Adapter availability does not establish account, installer or cross-platform acceptance.",
        );
      if (fs.existsSync(path.join(staging, packageName, "requirements.txt")))
        warnings.push(
          "Dependencies require explicit environment preparation; import does not install them.",
        );
      warnings.push(
        "Imported read-only. Script execution requires an explicit runtime configuration and Trust Grant.",
      );
      // Reserve exclusively, then publish one complete package; rename alone can replace an empty directory.
      try {
        fs.mkdirSync(destination, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") conflict();
        throw error;
      }
      reserved = true;
      fs.renameSync(path.join(staging, packageName), path.join(destination, packageName));
      // Registration follows publication: discovery never sees a half-copied package.
      store.save({ ...root, path: destination });
      return {
        skillId: entry.id,
        rootId,
        name: entry.name,
        ...counts,
        tools: entry.tools.length,
        warnings,
      };
    } catch (error) {
      if (reserved) {
        // ConfigStore may fail writing its backup after committing the primary config.
        // Retain the complete package if registration committed or cannot be disproved.
        let registered = true;
        try {
          registered = store.list().some((root) => root.id === rootId && root.path === destination);
        } catch {
          // A configuration I/O failure must not leave a configured Root dangling.
        }
        if (!registered) fs.rmSync(destination, { recursive: true, force: true });
      }
      throw error;
    } finally {
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
      fs.closeSync(lockHandle);
      fs.unlinkSync(lock);
    }
  }
}
