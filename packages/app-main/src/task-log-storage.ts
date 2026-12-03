import fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { describeLogArtifacts, isLogIdentity, logIdentityFromStat, type LogArtifactDescriptor } from "@jira/task-core";
import { TypedError } from "@jira/shared-ipc";

const COPY_BUFFER_BYTES = 64 * 1024;
const syncFile = promisify(fs.fsync);
type DirectoryIdentity = Pick<LogArtifactDescriptor, "directory" | "dev" | "ino">;
type LogFile = LogArtifactDescriptor["files"][number];
type CopiedFile = { source: fs.BigIntStats; copy: fs.BigIntStats };

function invalid(message: string): never {
  throw new TypedError("E_VALIDATION", `Task log storage: ${message}`);
}

function integer(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function artifactSnapshot(value: unknown): LogArtifactDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("invalid descriptor");
  const artifact = value as Partial<LogArtifactDescriptor>;
  if (
    typeof artifact.directory !== "string" ||
    !path.isAbsolute(artifact.directory) ||
    path.resolve(artifact.directory) !== artifact.directory ||
    !isLogIdentity(artifact.dev) || !isLogIdentity(artifact.ino) || !Array.isArray(artifact.files)
  ) invalid("invalid descriptor");
  const names = new Set<string>();
  const files = artifact.files.map((file) => {
    if (
      !file || typeof file !== "object" || typeof file.relativePath !== "string" ||
      !file.relativePath || /[<>:"/\\|?*]/.test(file.relativePath) ||
      /[. ]$/.test(file.relativePath) ||
      [...file.relativePath].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(file.relativePath) ||
      Buffer.byteLength(file.relativePath) > 255 || !/\.(log|txt|gz)$/i.test(file.relativePath) ||
      !isLogIdentity(file.dev) || !isLogIdentity(file.ino) || !integer(file.size) ||
      typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(file.sha256)
    ) invalid("only flat, portable log filenames and valid file identities are supported");
    const name = file.relativePath.normalize("NFC").toLowerCase();
    if (names.has(name)) invalid("duplicate log filename");
    names.add(name);
    return { ...file };
  });
  return { directory: artifact.directory, dev: artifact.dev, ino: artifact.ino, files };
}

function sameIdentity(actual: Pick<LogArtifactDescriptor, "dev" | "ino">, expected: Pick<LogArtifactDescriptor, "dev" | "ino">): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

function inspectDirectory(directory: string, expected?: DirectoryIdentity): DirectoryIdentity {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (
    stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(directory) !== directory ||
    (expected && !sameIdentity(logIdentityFromStat(stat), expected))
  ) invalid("directory identity changed or contains a symlink");
  return { directory, ...logIdentityFromStat(stat) };
}

function inspectFile(directory: string, expected: LogFile): fs.BigIntStats {
  const filename = path.join(directory, expected.relativePath);
  const stat = fs.lstatSync(filename, { bigint: true });
  if (
    stat.isSymbolicLink() || !stat.isFile() || !sameIdentity(logIdentityFromStat(stat), expected) ||
    stat.size !== BigInt(expected.size) || fs.realpathSync(filename) !== filename
  ) invalid("log file identity does not match descriptor");
  return stat;
}

function sameVersion(actual: fs.BigIntStats, expected: fs.BigIntStats): boolean {
  return actual.isFile() && sameIdentity(logIdentityFromStat(actual), logIdentityFromStat(expected)) && actual.size === expected.size &&
    actual.mtimeNs === expected.mtimeNs && actual.ctimeNs === expected.ctimeNs;
}

async function closeCopyStream(stream: Readable | Writable | undefined, descriptor: number): Promise<void> {
  if (!stream) fs.closeSync(descriptor);
  else if (!stream.closed) {
    // pipeline destroys streams on failure, closing even externally supplied fds. Let the stream
    // finish pending I/O and close its own fd on both paths rather than closing that number twice.
    await new Promise<void>((resolve) => {
      stream.once("close", resolve);
      stream.destroy();
    });
  }
}

async function copyLogFile(
  source: LogArtifactDescriptor,
  file: LogFile,
  staging: DirectoryIdentity,
  check: () => void,
  signal?: AbortSignal,
): Promise<CopiedFile> {
  check();
  const before = inspectFile(source.directory, file);
  const from = path.join(source.directory, file.relativePath);
  const to = path.join(staging.directory, file.relativePath);
  const input = fs.openSync(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0));
  let output: number | undefined;
  let reader: fs.ReadStream | undefined;
  let writer: fs.WriteStream | undefined;
  try {
    if (!sameVersion(fs.fstatSync(input, { bigint: true }), before)) invalid("source changed while opening");
    check();
    output = fs.openSync(to, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    const target = fs.fstatSync(output, { bigint: true });
    let bytes = 0;
    const hash = createHash("sha256");
    const verifier = new Transform({
      highWaterMark: COPY_BUFFER_BYTES,
      transform(chunk: Buffer, _encoding, done) {
        try {
          check();
          bytes += chunk.length;
          if (bytes > file.size) invalid("source grew during copy");
          hash.update(chunk);
          done(null, chunk);
        } catch (error) {
          done(error as Error);
        }
      },
    });
    reader = fs.createReadStream(from, { fd: input, autoClose: false, highWaterMark: COPY_BUFFER_BYTES,
      start: 0, end: file.size });
    writer = fs.createWriteStream(to, { fd: output, autoClose: false, highWaterMark: COPY_BUFFER_BYTES });
    await pipeline(reader, verifier, writer, { signal });
    check();
    if (bytes !== file.size || hash.digest("hex") !== file.sha256.toLowerCase()) {
      invalid("source SHA-256 does not match descriptor");
    }
    if (!sameVersion(fs.fstatSync(input, { bigint: true }), before) ||
      !sameVersion(inspectFile(source.directory, file), before)) invalid("source changed during copy");
    await syncFile(output);
    check();
    const copy = inspectFile(staging.directory, { ...file, ...logIdentityFromStat(target) });
    return { source: before, copy };
  } finally {
    try {
      if (output !== undefined) await closeCopyStream(writer, output);
    } finally {
      await closeCopyStream(reader, input);
    }
  }
}

function cleanupStaging(root: DirectoryIdentity, staging: DirectoryIdentity): void {
  try {
    inspectDirectory(root.directory, root);
    inspectDirectory(staging.directory, staging);
    // Quarantine only our pinned inode before recursive removal; never remove a new path occupant.
    const tombstone = path.join(root.directory, `.task-log-cleanup-${randomUUID()}`);
    fs.renameSync(staging.directory, tombstone);
    inspectDirectory(root.directory, root);
    inspectDirectory(tombstone, staging);
    fs.rmSync(tombstone, { recursive: true, force: true });
  } catch {
    // Unknown/replaced directories are retained, including any inaccessible original staging.
  }
}

export async function saveTaskLogFiles(options: {
  ticketKey: string;
  artifact: LogArtifactDescriptor;
  downloadRoot: string;
  signal?: AbortSignal;
  authorize?: () => void;
}): Promise<LogArtifactDescriptor> {
  const { ticketKey, downloadRoot, signal, authorize } = options;
  if (!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(ticketKey) || Buffer.byteLength(ticketKey) > 255) {
    invalid("ticketKey must be canonical");
  }
  if (typeof downloadRoot !== "string" || !path.isAbsolute(downloadRoot)) {
    invalid("an explicit absolute downloadRoot is required");
  }
  const source = artifactSnapshot(options.artifact);
  const checkControl = (): void => {
    if (signal?.aborted) throw new TypedError("E_ABORTED", "Task log storage cancelled");
    authorize?.();
    if (signal?.aborted) throw new TypedError("E_ABORTED", "Task log storage cancelled");
  };
  checkControl();
  inspectDirectory(source.directory, source);
  fs.mkdirSync(downloadRoot, { recursive: true, mode: 0o700 });
  const root = inspectDirectory(fs.realpathSync(downloadRoot));
  let ticket: DirectoryIdentity | undefined;
  let staging: DirectoryIdentity | undefined;
  const check = (): void => {
    checkControl();
    if (fs.realpathSync(downloadRoot) !== root.directory) invalid("configured root changed");
    inspectDirectory(root.directory, root);
    inspectDirectory(source.directory, source);
    if (ticket) inspectDirectory(ticket.directory, ticket);
    if (staging) inspectDirectory(staging.directory, staging);
  };
  try {
    check();
    const ticketDirectory = path.join(root.directory, ticketKey);
    try {
      fs.mkdirSync(ticketDirectory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    ticket = inspectDirectory(ticketDirectory);
    check();
    // Ticket inventory/retention recursively visits even hidden children. Stage outside the ticket.
    staging = inspectDirectory(fs.mkdtempSync(path.join(root.directory, ".task-log-download-")));
    check();
    const versions: CopiedFile[] = [];
    for (const file of source.files) {
      versions.push(await copyLogFile(source, file, staging, check, signal));
      check();
    }
    const described = describeLogArtifacts(staging.directory);
    check();
    if (!sameIdentity(described, staging) || described.files.length !== source.files.length) {
      invalid("copied file inventory changed");
    }
    const copies = new Map(described.files.map((file) => [file.relativePath, file]));
    for (const [index, file] of source.files.entries()) {
      const copy = copies.get(file.relativePath);
      if (!copy || copy.size !== file.size || copy.sha256 !== file.sha256.toLowerCase()) {
        invalid("copied SHA-256 does not match descriptor");
      }
      if (!sameVersion(inspectFile(source.directory, file), versions[index].source)) {
        invalid("source changed before publication");
      }
      if (!sameVersion(inspectFile(staging.directory, copy), versions[index].copy)) {
        invalid("copied file changed before publication");
      }
    }
    let destination: string;
    for (;;) {
      destination = path.join(ticketDirectory, `logs-${randomUUID()}`);
      try {
        fs.lstatSync(destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        throw error;
      }
    }
    // No await or user callback between the final checks and atomic publication. Rename preserves
    // every identity in describeLogArtifacts, so no fallible hashing is needed after publication.
    fs.renameSync(staging.directory, destination);
    staging = undefined;
    return { ...described, directory: destination };
  } finally {
    if (staging) cleanupStaging(root, staging);
  }
}

/** Desktop-only metadata projection. It neither reads log contents nor owns their lifecycle. */
export function savedTaskLogLocation(value: unknown): { directory: string; temporary: false } | null {
  try {
    const artifact = artifactSnapshot(value);
    inspectDirectory(artifact.directory, artifact);
    for (const file of artifact.files) inspectFile(artifact.directory, file);
    inspectDirectory(artifact.directory, artifact);
    return { directory: artifact.directory, temporary: false };
  } catch {
    return null;
  }
}
