import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeLogArtifacts, type LogArtifactDescriptor } from "@jira/task-core";
import { savedTaskLogLocation, saveTaskLogFiles } from "../src/task-log-storage";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(bytes = 16) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "task-log-storage-")));
  roots.push(root);
  const source = path.join(root, "private-source");
  const downloadRoot = path.join(root, "configured-downloads");
  fs.mkdirSync(source, { mode: 0o700 });
  fs.writeFileSync(path.join(source, "device.log"), Buffer.alloc(bytes, 97), { mode: 0o600 });
  fs.writeFileSync(path.join(source, "trace.txt"), "trace\n", { mode: 0o600 });
  const artifact = describeLogArtifacts(source);
  const options = { ticketKey: "MX-42", artifact, downloadRoot };
  return { root, source, downloadRoot, artifact, options,
    ticket: path.join(downloadRoot, options.ticketKey) };
}

function stagingIn(root: string): string | undefined {
  if (!fs.existsSync(root)) return undefined;
  const name = fs.readdirSync(root).find((entry) => entry.startsWith(".task-log-download-"));
  return name && path.join(root, name);
}

function fingerprints(artifact: LogArtifactDescriptor) {
  return artifact.files.map(({ relativePath, size, sha256 }) => ({ relativePath, size, sha256 }));
}

describe("saveTaskLogFiles", () => {
  it("publishes only declared logs under the configured root and preserves the private source", async () => {
    const { options, source, ticket, artifact } = fixture(256 * 1024);
    fs.writeFileSync(path.join(source, "undeclared.log"), "not in the descriptor");
    fs.writeFileSync(path.join(source, "secret.json"), "not a log");
    const saved = await saveTaskLogFiles(options);

    expect(path.dirname(saved.directory)).toBe(ticket);
    expect(path.basename(saved.directory)).toMatch(/^logs-/);
    expect(saved).toEqual(describeLogArtifacts(saved.directory));
    expect(fingerprints(saved)).toEqual(fingerprints(artifact));
    expect(fs.readdirSync(saved.directory).sort()).toEqual(["device.log", "trace.txt"]);
    expect(fs.statSync(saved.directory).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(saved.directory, "device.log")).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(ticket)).toEqual([path.basename(saved.directory)]);
    expect(fs.readFileSync(path.join(source, "device.log"))).toEqual(Buffer.alloc(256 * 1024, 97));
    expect(describeLogArtifacts(source).files.slice(0, 2)).toEqual(artifact.files);
    fs.rmSync(source, { recursive: true });
    expect(savedTaskLogLocation(saved)).toEqual({ directory: saved.directory, temporary: false });
  });

  it("keeps repeated and concurrent saves for the same ticket distinct", async () => {
    const { options, ticket } = fixture();
    const [first, second] = await Promise.all([saveTaskLogFiles(options), saveTaskLogFiles(options)]);
    expect(first.directory).not.toBe(second.directory);
    expect(fs.readdirSync(ticket).sort()).toEqual([
      path.basename(first.directory), path.basename(second.directory),
    ].sort());
    expect(describeLogArtifacts(first.directory)).toEqual(first);
    expect(describeLogArtifacts(second.directory)).toEqual(second);
  });

  it("preserves empty files and compressed bytes without decoding them", async () => {
    const { options, source } = fixture(0);
    fs.writeFileSync(path.join(source, "compressed.gz"), Buffer.from([0x1f, 0x8b, 0, 0xff]));
    options.artifact = describeLogArtifacts(source);
    const saved = await saveTaskLogFiles(options);
    expect(fingerprints(saved)).toEqual(fingerprints(options.artifact));
    expect(fs.readFileSync(path.join(saved.directory, "device.log"))).toHaveLength(0);
    expect(fs.readFileSync(path.join(saved.directory, "compressed.gz"))).toEqual(Buffer.from([0x1f, 0x8b, 0, 0xff]));
  });

  it("canonicalizes an explicitly selected symlink root", async () => {
    const { options, root, downloadRoot, ticket } = fixture();
    fs.mkdirSync(downloadRoot);
    const alias = path.join(root, "selected-root");
    fs.symlinkSync(downloadRoot, alias, "dir");
    const saved = await saveTaskLogFiles({ ...options, downloadRoot: alias });
    expect(path.dirname(saved.directory)).toBe(ticket);
  });

  it.each(["", "relative/downloads"])("rejects invalid configured roots without a fallback: %s", async (downloadRoot) => {
    const { options, root } = fixture();
    await expect(saveTaskLogFiles({ ...options, downloadRoot })).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(fs.readdirSync(root)).toEqual(["private-source"]);
  });

  it.each(["mx-42", "MX-01", "MX-0", "../MX-42", "MX-42/other", "MX-42 "])("rejects noncanonical ticket keys: %s", async (ticketKey) => {
    const { options, downloadRoot } = fixture();
    await expect(saveTaskLogFiles({ ...options, ticketKey })).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(fs.existsSync(downloadRoot)).toBe(false);
  });

  it.each(["nested/device.log", "../device.log", "nested\\device.log", "NUL.log", "bad?.log", "bad\0.log", "bad.log "])("rejects unsafe or nested filenames: %s", async (relativePath) => {
    const { options, artifact } = fixture();
    artifact.files[0].relativePath = relativePath;
    await expect(saveTaskLogFiles(options)).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("rejects a symlink ticket directory without touching its external target", async () => {
    const { options, root, ticket, downloadRoot } = fixture();
    const external = path.join(root, "external");
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, "keep.txt"), "keep");
    fs.mkdirSync(downloadRoot);
    fs.symlinkSync(external, ticket, "dir");
    await expect(saveTaskLogFiles(options)).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(fs.lstatSync(ticket).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(external)).toEqual(["keep.txt"]);
  });

  it.each(["abort", "authorization"] as const)("cleans only staging on %s during streaming", async (failure) => {
    const { options, ticket, source, root, downloadRoot } = fixture(1024 * 1024);
    const external = path.join(root, "external");
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, "keep.txt"), "keep");
    const controller = new AbortController();
    let interrupted = false;
    const authorize = () => {
      const staging = stagingIn(downloadRoot);
      if (!staging || !fs.existsSync(path.join(staging, "device.log"))) return;
      expect(fs.statSync(staging).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(ticket)).toEqual([]);
      interrupted = true;
      if (failure === "abort") controller.abort();
      else throw new Error("authorization revoked");
    };
    await expect(saveTaskLogFiles({ ...options, signal: controller.signal, authorize })).rejects.toThrow();
    expect(interrupted).toBe(true);
    expect(fs.readdirSync(ticket)).toEqual([]);
    expect(fs.readdirSync(downloadRoot)).toEqual([options.ticketKey]);
    expect(fs.readdirSync(external)).toEqual(["keep.txt"]);
    expect(fs.readFileSync(path.join(source, "device.log")).length).toBe(1024 * 1024);
  });

  it("rejects an already aborted operation without creating a configured root", async () => {
    const { options, downloadRoot } = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(saveTaskLogFiles({ ...options, signal: controller.signal })).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(fs.existsSync(downloadRoot)).toBe(false);
  });

  it("rejects missing authorization before creating any destination directories", async () => {
    const { options, downloadRoot } = fixture();
    await expect(saveTaskLogFiles({ ...options, authorize: () => { throw new Error("not authorized"); } }))
      .rejects.toThrow("not authorized");
    expect(fs.existsSync(downloadRoot)).toBe(false);
  });

  it.each(["abort", "authorization"] as const)("rejects %s after all bytes have copied", async (failure) => {
    const { options, ticket, downloadRoot, artifact } = fixture();
    const controller = new AbortController();
    let boundary = false;
    const authorize = () => {
      const stage = stagingIn(downloadRoot);
      if (!stage || !artifact.files.every((file) =>
        fs.existsSync(path.join(stage, file.relativePath)) &&
        fs.statSync(path.join(stage, file.relativePath)).size === file.size)) return;
      boundary = true;
      if (failure === "abort") controller.abort();
      else throw new Error("authorization revoked before publication");
    };
    await expect(saveTaskLogFiles({ ...options, signal: controller.signal, authorize })).rejects.toThrow();
    expect(boundary).toBe(true);
    expect(fs.readdirSync(ticket)).toEqual([]);
    expect(fs.readdirSync(downloadRoot)).toEqual([options.ticketKey]);
  });

  it.each(["identity", "hash", "symlink"] as const)("rejects mismatching source %s", async (change) => {
    const { options, artifact, source, ticket, root } = fixture();
    const filename = path.join(source, "device.log");
    if (change === "identity") artifact.files[0].ino += 1;
    else if (change === "hash") fs.writeFileSync(filename, Buffer.alloc(16, 98));
    else {
      const outside = path.join(root, "outside.log");
      fs.renameSync(filename, outside);
      fs.symlinkSync(outside, filename);
    }
    await expect(saveTaskLogFiles(options)).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(fs.readdirSync(ticket)).toEqual([]);
    expect(fs.existsSync(filename)).toBe(true);
  });

  it.each(["root", "ticket", "staging"] as const)("does not follow or delete a %s directory replaced at a stream boundary", async (target) => {
    const { options, root, ticket, downloadRoot } = fixture(256 * 1024);
    const external = path.join(root, "external");
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, "keep.txt"), "keep");
    let swapped = false;
    const authorize = () => {
      const stage = stagingIn(downloadRoot);
      if (swapped || !stage || !fs.existsSync(path.join(stage, "device.log"))) return;
      swapped = true;
      const directory = target === "root" ? downloadRoot : target === "ticket" ? ticket : stage;
      fs.renameSync(directory, `${directory}-original`);
      fs.symlinkSync(external, directory, "dir");
    };
    await expect(saveTaskLogFiles({ ...options, authorize })).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(swapped).toBe(true);
    expect(fs.readdirSync(external)).toEqual(["keep.txt"]);
    if (target === "staging") expect(fs.readdirSync(ticket).every((name) => !name.startsWith("logs-"))).toBe(true);
  });

  it.each(["root", "ticket", "staging"] as const)("preserves a different ordinary %s directory placed at the pinned path", async (target) => {
    const { options, ticket, downloadRoot } = fixture(256 * 1024);
    let replacement: string | undefined;
    const authorize = () => {
      const stage = stagingIn(downloadRoot);
      if (replacement || !stage || !fs.existsSync(path.join(stage, "device.log"))) return;
      replacement = target === "root" ? downloadRoot : target === "ticket" ? ticket : stage;
      fs.renameSync(replacement, `${replacement}-original`);
      fs.mkdirSync(replacement);
      fs.writeFileSync(path.join(replacement, "user-file.txt"), "preserve me");
    };
    await expect(saveTaskLogFiles({ ...options, authorize })).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(replacement).toBeDefined();
    expect(fs.readdirSync(replacement!)).toEqual(["user-file.txt"]);
  });

  it("rejects source replacement while streaming and retains both source objects", async () => {
    const { options, source, ticket, downloadRoot } = fixture(256 * 1024);
    const filename = path.join(source, "device.log");
    let swapped = false;
    const authorize = () => {
      const stage = stagingIn(downloadRoot);
      if (swapped || !stage || !fs.existsSync(path.join(stage, "device.log"))) return;
      swapped = true;
      fs.renameSync(filename, `${filename}.original`);
      fs.writeFileSync(filename, Buffer.alloc(256 * 1024, 97));
    };
    await expect(saveTaskLogFiles({ ...options, authorize })).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(swapped).toBe(true);
    expect(fs.readdirSync(ticket)).toEqual([]);
    expect(fs.existsSync(filename)).toBe(true);
    expect(fs.existsSync(`${filename}.original`)).toBe(true);
  });

  it("detects retargeting of the configured root alias after an await", async () => {
    const { options, root, downloadRoot, ticket } = fixture(256 * 1024);
    fs.mkdirSync(downloadRoot);
    const external = path.join(root, "external");
    fs.mkdirSync(external);
    const alias = path.join(root, "selected-root");
    fs.symlinkSync(downloadRoot, alias, "dir");
    let retargeted = false;
    const authorize = () => {
      const stage = stagingIn(downloadRoot);
      if (retargeted || !stage || !fs.existsSync(path.join(stage, "device.log"))) return;
      retargeted = true;
      fs.unlinkSync(alias);
      fs.symlinkSync(external, alias, "dir");
    };
    await expect(saveTaskLogFiles({ ...options, downloadRoot: alias, authorize })).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(retargeted).toBe(true);
    expect(fs.readdirSync(external)).toEqual([]);
    expect(fs.readdirSync(ticket)).toEqual([]);
  });
});

describe("savedTaskLogLocation", () => {
  it("returns read-only permanent metadata without hashing or cleanup", async () => {
    const { options } = fixture();
    const saved = await saveTaskLogFiles(options);
    const open = vi.spyOn(fs, "openSync");
    const read = vi.spyOn(fs, "readFileSync");
    const remove = vi.spyOn(fs, "rmSync");
    expect(savedTaskLogLocation(saved)).toEqual({ directory: saved.directory, temporary: false });
    expect(open).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each(["missing", "identity", "size", "symlink"] as const)("returns null for %s files", async (change) => {
    const { options, root } = fixture();
    const saved = await saveTaskLogFiles(options);
    const filename = path.join(saved.directory, "device.log");
    if (change === "missing") fs.unlinkSync(filename);
    else if (change === "identity") saved.files[0].ino += 1;
    else if (change === "size") fs.appendFileSync(filename, "changed");
    else {
      const external = path.join(root, "external.log");
      fs.renameSync(filename, external);
      fs.symlinkSync(external, filename);
    }
    expect(savedTaskLogLocation(saved)).toBeNull();
    expect(fs.existsSync(saved.directory)).toBe(true);
  });

  it.each(["directory", "symlink"] as const)("returns null for a replaced %s without deleting it", async (replacement) => {
    const { options } = fixture();
    const saved = await saveTaskLogFiles(options);
    const moved = `${saved.directory}-original`;
    fs.renameSync(saved.directory, moved);
    if (replacement === "directory") fs.mkdirSync(saved.directory);
    else fs.symlinkSync(moved, saved.directory, "dir");
    expect(savedTaskLogLocation(saved)).toBeNull();
    expect(fs.existsSync(saved.directory)).toBe(true);
    expect(fs.existsSync(path.join(moved, "device.log"))).toBe(true);
  });

  it("rejects malformed descriptors and noncanonical absolute paths", () => {
    const { artifact, source } = fixture();
    const invalid = [null, {}, [], { ...artifact, files: [null] },
      { ...artifact, directory: `${source}/../private-source` },
      { ...artifact, directory: "relative" }, { ...artifact, dev: -1 },
      { ...artifact, files: [{ ...artifact.files[0], sha256: "invalid" }] },
      { ...artifact, files: [artifact.files[0], artifact.files[0]] }];
    for (const value of invalid) expect(savedTaskLogLocation(value)).toBeNull();
  });
});
