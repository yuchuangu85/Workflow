// Owner-only M3 Git port. No credential, remote URL, argv or path comes from public IPC.
// The user's repository is only queried for immutable objects. All repairs and commits
// live in a separate, shallow local repository and a sparse, disposable verification tree.
import { execFile, execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  validateRepairProposal,
  generateRepairDiff,
  inspectRepairDiff,
} from "@workflow/independent-jira-agent/managed";
import { TypedError } from "@jira/shared-ipc";

export interface FixGitOptions {
  repository: string;
  workRoot: string;
  allowedFiles: string[];
  verification: { command: string; args: string[]; timeoutMs?: number }[];
  author: { name: string; email: string };
}
export interface FixGitReviewInput {
  taskId: string;
  ticketKey: string;
  rootCause: string;
  expectedBase: string;
  patch?: string;
  replacements?: { path: string; before: string; after: string }[];
}
export interface FixGitReview {
  taskId: string;
  ticketKey: string;
  rootCause: string;
  patch: string;
  baseHead: string;
  patchSha256: string;
  files: string[];
  repositoryId: string;
  binding: string;
}
export interface FixGitVerified {
  operationId: string;
  binding: string;
  workspaceId: string;
  baseHead: string;
  patchSha256: string;
  tree: string;
  verification: { index: number; commandSha256: string; passed: true }[];
}
export interface FixGitCommit {
  commitSha: string;
  parent: string;
  tree: string;
  operationId: string;
}
export class FixGitVerificationError extends Error {
  readonly code = "E_FIX_VERIFICATION";
  constructor(readonly checks?: { index: number; passed: boolean }[]) {
    super("修复未通过受控验证；未提交。已准备的隔离工作区仅供检查。");
    this.name = "FixGitVerificationError";
  }
}
async function verifyOnly<T>(p: Promise<T>) {
  try {
    return await p;
  } catch {
    throw new FixGitVerificationError();
  }
}
function must(condition: unknown, message: string): asserts condition {
  if (!condition) throw new TypedError("E_VALIDATION", message);
}
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const oid = (value: string) => /^[0-9a-f]{40}$/.test(value);
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
function canonical(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object")
    return (
      "{" +
      Object.entries(v)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => JSON.stringify(k) + ":" + canonical(x))
        .join(",") +
      "}"
    );
  return JSON.stringify(v);
}
const ident = (s: string) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/.test(s);
const under = (root: string, file: string) => file === root || file.startsWith(root + path.sep);
function dir(value: string, create = false) {
  must(
    typeof value === "string" && path.isAbsolute(value) && path.resolve(value) === value,
    "Expected canonical absolute directory",
  );
  let at = path.parse(value).root;
  for (const part of path.relative(at, value).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    if (!fs.lstatSync(at, { throwIfNoEntry: false }) && create) fs.mkdirSync(at, { mode: 0o700 });
    const st = fs.lstatSync(at);
    must(st.isDirectory() && !st.isSymbolicLink(), "Directory identity changed");
  }
  return value;
}
function readFile(file: string, max = 1024 * 1024) {
  dir(path.dirname(file));
  const st = fs.lstatSync(file);
  must(
    st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size <= max,
    "Invalid private file",
  );
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const held = fs.fstatSync(fd);
    must(held.dev === st.dev && held.ino === st.ino, "Private file replaced");
    const data = Buffer.alloc(held.size + 1);
    let n = 0;
    while (n < data.length) {
      const got = fs.readSync(fd, data, n, data.length - n, null);
      if (!got) break;
      n += got;
    }
    const end = fs.fstatSync(fd);
    must(
      n === held.size &&
        held.size === end.size &&
        held.ctimeMs === end.ctimeMs &&
        end.mtimeMs === held.mtimeMs,
      "Private file changed during read",
    );
    return data.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}
function rel(value: string) {
  must(
    typeof value === "string" &&
      value.length <= 240 &&
      /^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/.test(value) &&
      value
        .split("/")
        .every(
          (p) =>
            !p.endsWith(".") &&
            !/^(?:git|hooks|node_modules|scripts|build|bin|con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(
              p,
            ),
        ) &&
      !/(?:\.config\.|^package\.json$)/i.test(path.posix.basename(value)) &&
      /\.(?:c?js|mjs|java)$/.test(value),
    "Only allowlisted regular JS/Java source files are supported",
  );
  return value;
}
function utf8(buf: Buffer) {
  const txt = buf.toString("utf8");
  must(
    !txt.includes("\0") &&
      !txt.includes("\r") &&
      txt.endsWith("\n") &&
      Buffer.from(txt).equals(buf) &&
      buf.length <= 256 * 1024,
    "Requires bounded UTF-8 LF text",
  );
  return txt;
}
// Node's Unix mode/uid emulation cannot attest a Windows private directory. Create it
// with an explicit DACL before writing anything; never alter an existing directory ACL.
export function windowsPrivate(target: string, create = false): void {
  const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = `
$ErrorActionPreference = 'Stop'
$target = $env:WORKFLOW_ACL_PATH
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
if ($env:WORKFLOW_ACL_CREATE -eq '1' -and -not [IO.Directory]::Exists($target)) {
  $security = New-Object Security.AccessControl.DirectorySecurity
  $security.SetOwner($sid)
  $security.SetAccessRuleProtection($true, $false)
  foreach ($s in $allowed) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $security.AddAccessRule($rule)
  }
  [void][IO.Directory]::CreateDirectory($target, $security)
}
$acl = Get-Acl -LiteralPath $target
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { exit 2 }
$ownerRule = $false
foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($rule.AccessControlType -eq 'Allow') {
    if ($allowed -notcontains $rule.IdentityReference.Value) { exit 3 }
    if ($rule.IdentityReference.Value -eq $sid.Value) { $ownerRule = $true }
  }
}
if (-not $ownerRule) { exit 4 }
`;
  try {
    execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
      { env: { SystemRoot: process.env.SystemRoot, WORKFLOW_ACL_PATH: target, WORKFLOW_ACL_CREATE: create ? "1" : "0" },
        timeout: 10_000, windowsHide: true, stdio: "ignore" });
  } catch { throw new TypedError("E_PERMISSION", "隔离目录或验证密钥的 Windows ACL 未通过所有者检查"); }
}

const gitExe = () =>
  process.platform === "win32"
    ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd", "git.exe")
    : "/usr/bin/git";
const config = "[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tlogallrefupdates = false\n";
const gitFlags = [
  "--no-optional-locks",
  "--no-replace-objects",
  "-c",
  "core.hooksPath=" + "/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=" + "/dev/null",
  "-c",
  "core.autocrlf=false",
  "-c",
  "maintenance.auto=false",
  "-c",
  "gc.auto=0",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "protocol.allow=never",
];
function execute(
  exe: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input?: string,
  timeout = 30000,
) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      exe,
      args,
      {
        cwd,
        env,
        shell: false,
        encoding: "buffer",
        maxBuffer: 4 * 1024 * 1024,
        timeout,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (err, stdout) =>
        err
          ? reject(
              new TypedError("E_VALIDATION", "受控 Git 或验证命令失败；未公开可能含秘密的输出"),
            )
          : resolve(stdout),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}
function safeEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH:
      process.platform === "win32"
        ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")
        : "/usr/bin:/bin",
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    LC_ALL: "C",
  };
}

export function checkFixGitAuthor(author: FixGitOptions["author"]) {
  must(
    typeof author?.name === "string" &&
      author.name.length <= 80 &&
      !!author.name.trim() &&
      [...author.name].every(
        (c) => c !== ">" && c !== "<" && c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127,
      ) &&
      /^[\w.+-]+@[\w.-]+$/.test(author.email),
    "Invalid fixed commit author",
  );
}

export function createJiraFixGit(options: FixGitOptions) {
  const o = structuredClone(options);
  const repository = dir(o.repository),
    workRoot = o.workRoot,
    metadata = dir(path.join(repository, ".git"));
  must(
    path.isAbsolute(workRoot) &&
      path.resolve(workRoot) === workRoot &&
      !under(repository, workRoot) &&
      !under(workRoot, repository),
    "Private root overlaps repository",
  );
  const repoStat = fs.statSync(metadata);
  const repositoryId = sha(JSON.stringify([metadata, repoStat.dev, repoStat.ino]));
  const allow = new Set(o.allowedFiles.map(rel));
  must(
    allow.size > 0 && allow.size === o.allowedFiles.length && allow.size <= 128,
    "Invalid source allowlist",
  );
  checkFixGitAuthor(o.author);
  must(
    Array.isArray(o.verification) && o.verification.length > 0 && o.verification.length <= 32,
    "Trusted validators required",
  );
  const validators = o.verification.map((v) => {
    must(path.isAbsolute(v.command), "Absolute verifier executable required");
    const exe = fs.realpathSync(v.command);
    must(
      !under(repository, exe) && !under(workRoot, exe) && fs.statSync(exe).isFile(),
      "Verifier may not originate in a project",
    );
    const name = path
      .basename(exe)
      .toLowerCase()
      .replace(/\.exe$/, "");
    const node =
      name === "node" && !(process.versions.electron && exe === fs.realpathSync(process.execPath));
    const kind = node ? "js" : "java";
    must(
      !(process.platform === "darwin" && exe === "/usr/bin/javac"),
      "Pin the physical JDK bin/javac, not the macOS launcher",
    );
    must(
      node || name === "javac",
      "Only native Node syntax checks or constrained javac are supported",
    );
    const magic = Buffer.alloc(4),
      fd = fs.openSync(exe, "r");
    try {
      fs.readSync(fd, magic, 0, 4, 0);
    } finally {
      fs.closeSync(fd);
    }
    must(
      ["7f454c46", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"].includes(
        magic.toString("hex"),
      ) || magic.subarray(0, 2).toString() === "MZ",
      "Native verifier executable required",
    );
    const args = v.args;
    must(
      Array.isArray(args) && args.length >= 1 && args.length <= 32,
      "Invalid verifier arguments",
    );
    const files = node ? args.slice(1) : args;
    must(
      (!node || (args.length === 2 && args[0] === "--check")) &&
        files.length &&
        files.every((f) => allow.has(rel(f)) && (node ? /\.(js|cjs|mjs)$/ : /\.java$/).test(f)),
      "Verifier cannot execute source, plugins, arbitrary argv or scripts",
    );
    const timeout = v.timeoutMs ?? 30000;
    must(
      Number.isSafeInteger(timeout) && timeout >= 1 && timeout <= 120000,
      "Invalid verifier timeout",
    );
    const stat = fs.statSync(exe);
    return {
      exe,
      kind,
      files,
      timeout,
      identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs],
      hash: sha(
        canonical([
          kind,
          exe,
          files,
          timeout,
          stat.dev,
          stat.ino,
          stat.size,
          stat.mtimeMs,
          stat.ctimeMs,
        ]),
      ),
    };
  });
  const git = fs.realpathSync(gitExe()),
    detachedHome = path.join(workRoot, "isolated-home");
  const g = (
    gitdir: string,
    args: string[],
    input?: string,
    local = false,
    env: NodeJS.ProcessEnv = {},
  ) =>
    execute(
      git,
      [
        ...gitFlags,
        "--git-dir=" + gitdir,
        ...(local ? ["-c", "protocol.file.allow=always"] : []),
        ...args,
      ],
      path.dirname(gitdir),
      { ...safeEnv(detachedHome), ...(local ? { GIT_ALLOW_PROTOCOL: "file" } : {}), ...env },
      input,
    );
  const out = async (gitdir: string, args: string[]) =>
    (await g(gitdir, args)).toString("utf8").trimEnd();
  const sourceHead = async () => {
    const st = fs.statSync(dir(metadata));
    must(st.dev === repoStat.dev && st.ino === repoStat.ino, "Repository identity changed");
    return out(metadata, ["rev-parse", "--verify", "HEAD^{commit}"]);
  };
  async function readBaseBlob(base: string, f: string) {
    must(allow.has(rel(f)), "Path is outside reviewed scope");
    const entry = await out(metadata, ["ls-tree", base, "--", f]);
    must(/^100644 blob [0-9a-f]{40}\t/.test(entry) && entry.split("\t")[1] === f,
      "Base path is not a regular non-executable tracked file");
    return utf8(await g(metadata, ["cat-file", "blob", base + ":" + f]));
  }
  async function captureBase() {
    const baseHead = await sourceHead();
    const files: Array<{ path: string; text: string }> = [];
    let total = 0;
    for (const f of allow) {
      const text = await readBaseBlob(baseHead, f);
      total += Buffer.byteLength(text);
      must(total <= 96 * 1024, "Selected source exceeds the repair proposal budget");
      files.push({ path: f, text });
    }
    must((await sourceHead()) === baseHead, "Source HEAD changed while capturing review input");
    return { baseHead, files, repositoryId, validatorHash: sha(canonical(validators.map(v => v.hash))) };
  }
  async function analyze(input: FixGitReviewInput, checkHead = true) {
    const { taskId, ticketKey, rootCause, expectedBase } = input;
    must(
      ident(taskId) &&
        /^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(ticketKey) &&
        ticketKey.length <= 120 &&
        oid(expectedBase),
      "Invalid proposal identity",
    );
    must(
      (input.patch === undefined) !== (input.replacements === undefined),
      "Select exactly one proposal source",
    );
    if (checkHead) must((await sourceHead()) === expectedBase, "Source HEAD changed");
    const blob = (f: string) => readBaseBlob(expectedBase, f);
    let patch = input.patch;
    if (input.replacements) {
      must(
        Array.isArray(input.replacements) &&
          input.replacements.length > 0 &&
          input.replacements.length <= 32,
        "Invalid replacements",
      );
      patch = "";
      for (const x of input.replacements) {
        must(
          allow.has(rel(x.path)) &&
            typeof x.before === "string" &&
            !!x.before &&
            typeof x.after === "string" &&
            x.before !== x.after &&
            Buffer.byteLength(x.before) + Buffer.byteLength(x.after) <= 256 * 1024,
          "Invalid exact replacement",
        );
        const raw = await blob(x.path),
          index = raw.indexOf(x.before);
        must(
          index >= 0 && raw.indexOf(x.before, index + 1) < 0,
          "Replacement is absent or ambiguous",
        );
        const updated = raw.slice(0, index) + x.after + raw.slice(index + x.before.length);
        utf8(Buffer.from(updated));
        patch += await generateRepairDiff(x.path, raw, updated);
      }
    }
    must(typeof patch === "string", "Missing proposal");
    must(
      typeof rootCause === "string" && !!rootCause.trim() && Buffer.byteLength(rootCause) <= 8192,
      "Missing bounded confirmed root cause",
    );
    await validateRepairProposal({ rootCause, patch });
    const outputs = await inspectRepairDiff(patch, allow, blob),
      files = [...outputs.keys()].sort();
    // The complete policy plan is mandatory, including checks for unchanged inputs.
    // Extra validator sources come only from this immutable base, never a dirty checkout.
    const validationSources = new Map(outputs);
    for (const f of new Set(validators.flatMap((v) => v.files))) {
      if (!validationSources.has(f)) validationSources.set(f, await blob(f));
    }
    must(
      files.every((f) => validators.some((v) => v.files.includes(f))),
      "Missing safe validation for changed source",
    );
    const patchSha256 = sha(patch),
      binding = sha(
        canonical({
          taskId,
          ticketKey,
          rootCause,
          expectedBase,
          patchSha256,
          files,
          repositoryId,
          author: o.author,
          validators: validators.map((v) => v.hash),
        }),
      );
    const review: FixGitReview = {
      taskId,
      ticketKey,
      rootCause,
      patch,
      baseHead: expectedBase,
      patchSha256,
      files,
      repositoryId,
      binding,
    };
    return { review, validationSources };
  }
  const review = async (input: FixGitReviewInput) => (await analyze(input)).review;
  async function trusted(r: FixGitReview, checkHead = true) {
    const a = await analyze(
      {
        taskId: r.taskId,
        ticketKey: r.ticketKey,
        rootCause: r.rootCause,
        expectedBase: r.baseHead,
        patch: r.patch,
      },
      checkHead,
    );
    must(equal(r, a.review), "Reviewed proposal or verifier plan changed");
    return a;
  }
  function locations(r: Pick<FixGitReview, "binding">) {
    must(/^[a-f0-9]{64}$/.test(r.binding), "Invalid binding");
    const workspaceId = "fix-" + r.binding,
      root = path.join(workRoot, workspaceId);
    return {
      workspaceId,
      root,
      repo: path.join(root, "repo.git"),
      checkout: path.join(root, "checkout"),
      proof: path.join(root, "verified.json"),
    };
  }
  function privateRoot(create = false) {
    if (process.platform === "win32") {
      if (create) dir(path.dirname(workRoot), true);
      if (fs.lstatSync(workRoot, { throwIfNoEntry: false })) dir(workRoot);
      windowsPrivate(workRoot, create);
      dir(workRoot);
      return;
    }
    const root = fs.statSync(dir(workRoot, create));
    must(
      process.getuid && root.uid === process.getuid() && (root.mode & 0o077) === 0,
      "Private repair root must be owner-only",
    );
  }
  function signed(v: { binding: string }, create = false) {
    privateRoot();
    const l = locations(v);
    const keyPath = path.join(workRoot, "verification.key");
    if (create && !fs.lstatSync(keyPath, { throwIfNoEntry: false })) {
      try {
        fs.writeFileSync(keyPath, randomBytes(32), { flag: "wx", mode: 0o600 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    const st = fs.lstatSync(keyPath),
      key = readFile(keyPath, 32);
    must(key.length === 32, "Invalid owner verification key");
    if (process.platform === "win32") windowsPrivate(keyPath);
    else must(st.uid === process.getuid?.() && (st.mode & 0o077) === 0, "Invalid owner verification key");
    const locationsId = [l.root, l.repo, l.checkout].map((p) => {
      const d = fs.statSync(dir(p));
      return [d.dev, d.ino];
    });
    return createHmac("sha256", key)
      .update(canonical([locationsId, v]))
      .digest("hex");
  }
  function exactRepo(repo: string) {
    dir(repo);
    must(
      readFile(path.join(repo, "config"), 8192).toString() === config,
      "Isolated Git configuration changed",
    );
    for (const relative of [
      "config.worktree",
      "commondir",
      "objects/info/alternates",
      "info/grafts",
      "info/attributes",
      "refs/replace",
      "packed-refs",
      "logs/HEAD",
    ]) {
      must(
        !fs.lstatSync(path.join(repo, relative), { throwIfNoEntry: false }),
        "Unsupported private Git override",
      );
    }
    for (const d of ["objects", "objects/info", "objects/pack", "refs", "refs/heads"])
      dir(path.join(repo, d));
    // This store comes from a shallow, host-created file transport. No shared objects,
    // linked metadata or executable project hooks are valid. Reject redirected fanouts,
    // hardlinked blobs and reflog paths before Git can write through them.
    const pending = [repo];
    let entries = 0;
    while (pending.length) {
      const at = pending.pop()!;
      for (const name of fs.readdirSync(at)) {
        must(++entries <= 100000, "Oversized private metadata");
        const f = path.join(at, name),
          st = fs.lstatSync(f);
        must(
          !st.isSymbolicLink() && (st.isDirectory() || (st.isFile() && st.nlink === 1)),
          "Unsafe Git metadata identity",
        );
        if (st.isDirectory()) pending.push(f);
      }
    }
  }
  async function verifyContents(
    r: FixGitReview,
    tree: string,
    sources: ReadonlyMap<string, string>,
  ) {
    const { repo, checkout } = locations(r);
    exactRepo(repo);
    dir(checkout);
    must(oid(tree), "Invalid verified tree");
    // Read-only check of shallow object storage, including hashes of unchanged blobs.
    // A tree id alone cannot prove nobody replaced a file under .git/objects.
    await g(repo, ["fsck", "--strict", "--no-reflogs", "--no-dangling", r.baseHead, tree]);
    const changed = (
      await g(repo, [
        "diff-tree",
        "--no-ext-diff",
        "--no-renames",
        "--no-commit-id",
        "--name-only",
        "-r",
        "-z",
        r.baseHead,
        tree,
      ])
    )
      .toString()
      .split("\0")
      .filter(Boolean)
      .sort();
    must(equal(changed, r.files), "Verified tree includes extra files");
    must(
      !(
        await g(repo, [
          "diff-index",
          "--cached",
          "--no-ext-diff",
          "--no-renames",
          "--name-only",
          "-z",
          tree,
        ])
      ).length,
      "Isolated Git index no longer matches validation",
    );
    const verificationFiles = [...sources.keys()].sort();
    const seen = new Set<string>();
    function walk(at: string) {
      for (const e of fs.readdirSync(at, { withFileTypes: true })) {
        const p = path.join(at, e.name),
          f = path.relative(checkout, p).split(path.sep).join("/");
        if (e.isDirectory()) {
          must(
            verificationFiles.some((x) => x.startsWith(f + "/")),
            "Unexpected verification directory",
          );
          walk(dir(p));
        } else {
          must(
            sources.has(f) &&
              (fs.lstatSync(p).mode & 0o111) === 0 &&
              readFile(p, 256 * 1024).equals(Buffer.from(sources.get(f)!)),
            "Verified workspace changed",
          );
          seen.add(f);
        }
      }
    }
    walk(checkout);
    must(equal([...seen].sort(), verificationFiles), "Missing verified files");
    for (const f of verificationFiles) {
      const entry = await out(repo, ["ls-tree", tree, "--", f]);
      must(
        entry ===
          `100644 blob ${createHash("sha1")
            .update(`blob ${Buffer.byteLength(sources.get(f)!)}\0`)
            .update(sources.get(f)!)
            .digest("hex")}\t${f}`,
        "Verified object/mode mismatch",
      );
    }
  }
  const checkAuthorization = (authorize: () => void) => {
    must(typeof authorize === "function", "Missing owner authorization");
    must(authorize() === undefined, "Authorization must be synchronous");
  };
  async function applyAndVerify(
    r: FixGitReview,
    authorize: () => void,
    operationId: string,
    checkpoint?: () => void,
    onProgress?: (stage: "preparePatch" | "applyPatch" | "validatePatch") => void,
  ): Promise<FixGitVerified> {
    must(ident(operationId), "Invalid repair operation identity");
    const { validationSources } = await trusted(r),
      l = locations(r);
    checkAuthorization(authorize);
    onProgress?.("preparePatch");
    privateRoot(true);
    fs.mkdirSync(l.root, { mode: 0o700 }); // exclusive: never reuse a partial run
    fs.mkdirSync(l.checkout, { mode: 0o700 });
    await execute(
      git,
      [...gitFlags, "init", "--bare", "--template=", "--quiet", l.repo],
      l.root,
      safeEnv(detachedHome),
    );
    fs.writeFileSync(path.join(l.repo, "config"), config, { mode: 0o600 });
    // file:// is enabled for this one host-selected source only. Do not store a remote,
    // copy hooks/settings, hardlink objects, write into the source, or fetch submodules/tags.
    await g(
      l.repo,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--depth=1",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        pathToFileURL(repository).href,
        r.baseHead,
      ],
      undefined,
      true,
    );
    exactRepo(l.repo);
    checkpoint?.();
    onProgress?.("applyPatch");
    await g(l.repo, ["update-ref", "--no-deref", "HEAD", r.baseHead]);
    await g(l.repo, ["read-tree", r.baseHead]);
    await verifyOnly(
      g(
        l.repo,
        ["apply", "--check", "--cached", "--unidiff-zero", "--whitespace=error-all", "-"],
        r.patch,
      ),
    );
    await g(
      l.repo,
      ["apply", "--cached", "--unidiff-zero", "--whitespace=error-all", "-"],
      r.patch,
    );
    const tree = await out(l.repo, ["write-tree"]);
    await verifyOnly(g(l.repo, ["diff-tree", "--no-ext-diff", "--check", r.baseHead, tree]));
    for (const f of validationSources.keys()) {
      const file = path.join(l.checkout, ...f.split("/"));
      dir(path.dirname(file), true);
      fs.writeFileSync(file, await g(l.repo, ["cat-file", "blob", tree + ":" + f]), {
        flag: "wx",
        mode: 0o600,
      });
    }
    await verifyContents(r, tree, validationSources);
    onProgress?.("validatePatch");
    const verification: FixGitVerified["verification"] = [];
    for (const [index, v] of validators.entries()) {
      checkpoint?.();
      const st = fs.statSync(v.exe);
      must(
        equal([st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs], v.identity),
        "Verification executable changed",
      );
      const temp = fs.mkdtempSync(path.join(l.root, "validator-"));
      try {
        const empty = dir(path.join(temp, "empty"), true),
          cls = dir(path.join(temp, "classes"), true);
        const args =
          v.kind === "js"
            ? ["--check", ...v.files]
            : [
                "-J-Xmx256m",
                "-proc:none",
                "-implicit:none",
                "-classpath",
                empty,
                "-sourcepath",
                empty,
                "-processorpath",
                empty,
                "-encoding",
                "UTF-8",
                "-d",
                cls,
                ...v.files,
              ];
        await verifyOnly(
          execute(
            v.exe,
            args,
            l.checkout,
            {
              ...safeEnv(empty),
              TMPDIR: temp,
              TEMP: temp,
              TMP: temp,
            },
            undefined,
            v.timeout,
          ),
        );
      } catch (error) {
        if (error instanceof FixGitVerificationError) throw new FixGitVerificationError([...verification, { index, passed: false }]);
        throw error;
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
      verification.push({ index, commandSha256: v.hash, passed: true });
    }
    await verifyContents(r, tree, validationSources);
    must(
      (await sourceHead()) === r.baseHead &&
        (await out(l.repo, ["rev-parse", "--verify", "HEAD"])) === r.baseHead,
      "HEAD changed during verification",
    );
    checkpoint?.();
    const verified: FixGitVerified = {
      operationId,
      binding: r.binding,
      workspaceId: l.workspaceId,
      baseHead: r.baseHead,
      patchSha256: r.patchSha256,
      tree,
      verification,
    };
    const tmp = l.proof + "." + randomUUID();
    fs.writeFileSync(tmp, canonical({ verified, mac: signed(verified, true) }), {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(tmp, l.proof);
    return verified;
  }
  async function reconcileRepair(
    r: FixGitReview,
    operationId: string,
    checkHead = false,
  ): Promise<FixGitVerified | null> {
    must(ident(operationId), "Invalid repair operation identity");
    const { validationSources } = await trusted(r, checkHead),
      l = locations(r);
    if (!fs.lstatSync(l.proof, { throwIfNoEntry: false })) return null;
    const stored = JSON.parse(readFile(l.proof, 16384).toString()) as {
      verified: FixGitVerified;
      mac: string;
    };
    const proof = stored.verified;
    must(
      proof?.binding === r.binding && stored.mac === signed(proof),
      "Untrusted verification receipt or replaced workspace",
    );
    must(
      equal(proof, {
        operationId,
        binding: r.binding,
        workspaceId: l.workspaceId,
        baseHead: r.baseHead,
        patchSha256: r.patchSha256,
        tree: proof.tree,
        verification: validators.map((v, index) => ({
          index,
          commandSha256: v.hash,
          passed: true,
        })),
      }),
      "Verification receipt no longer matches reviewed plan",
    );
    await verifyContents(r, proof.tree, validationSources);
    return proof;
  }
  function message(r: FixGitReview, op: string) {
    must(ident(op), "Invalid operation identity");
    return `fix(${r.ticketKey}): apply verified repair\n\nWorkflow-Binding: ${r.binding}\nWorkflow-Operation: ${op}\n`;
  }
  async function reconcileCommit(
    r: FixGitReview,
    v: FixGitVerified,
    operationId: string,
  ): Promise<FixGitCommit | null> {
    const proof = await reconcileRepair(r, v.operationId);
    must(proof && equal(proof, v), "Verification proof mismatch");
    return readCommitProof(r, proof, operationId);
  }
  async function inspectDelivery(r: FixGitReview, verificationOperation: string,
    commitOperation: string, requireSourceHead: boolean) {
    const proof = await reconcileRepair(r, verificationOperation, requireSourceHead);
    return proof ? { proof, commit: await readCommitProof(r, proof, commitOperation) } : null;
  }
  async function readCommitProof(r: FixGitReview, v: FixGitVerified, operationId: string): Promise<FixGitCommit | null> {
    const msg = message(r, operationId);
    const { repo } = locations(r),
      head = readFile(path.join(repo, "HEAD"), 128).toString().trimEnd();
    must(oid(head), "Isolated HEAD is not detached");
    if (head === r.baseHead) return null;
    const matched = {
      binding: r.binding,
      commitSha: head,
      parent: r.baseHead,
      tree: v.tree,
      operationId,
    };
    const note = JSON.parse(
      readFile(path.join(locations(r).root, "commit-target.json"), 4096).toString(),
    );
    must(
      equal(note, { commit: matched, mac: signed(matched) }),
      "Isolated commit is not the exact object recorded for this authorized operation",
    );
    const objectBytes = await g(repo, ["cat-file", "commit", head]);
    must(
      createHash("sha1")
        .update(`commit ${objectBytes.length}\0`)
        .update(objectBytes)
        .digest("hex") === head,
      "Commit object storage changed",
    );
    const raw = objectBytes.toString().trimEnd(),
      [hdr, ...body] = raw.split("\n\n");
    must(
      hdr
        .split("\n")
        .filter((s) => s.startsWith("parent "))
        .join("\n") ===
        "parent " + v.baseHead &&
        hdr.split("\n")[0] === "tree " + v.tree &&
        body.join("\n\n") === msg.trimEnd(),
      "Commit operation, parent or tree mismatch",
    );
    return { commitSha: head, parent: r.baseHead, tree: v.tree, operationId };
  }
  async function commit(
    r: FixGitReview,
    v: FixGitVerified,
    operationId: string,
    authorize: () => void,
    authorizedAuthor?: FixGitOptions["author"],
  ): Promise<FixGitCommit> {
    const author = authorizedAuthor ?? o.author;
    checkFixGitAuthor(author);
    const msg = message(r, operationId),
      actual = await reconcileRepair(r, v.operationId);
    must(
      actual && equal(actual, v) && (await sourceHead()) === r.baseHead,
      "Commit no longer matches authorized verification",
    );
    const { repo } = locations(r);
    must(
      readFile(path.join(repo, "HEAD"), 128).toString() === r.baseHead + "\n",
      "Isolated HEAD changed; reconcile instead of resending",
    );
    checkAuthorization(authorize);
    const object = (
      await g(repo, ["commit-tree", v.tree, "-p", r.baseHead, "-F", "-"], msg, false, {
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_COMMITTER_NAME: author.name,
        GIT_COMMITTER_EMAIL: author.email,
      })
    )
      .toString()
      .trim();
    must(oid(object), "Invalid Git commit object");
    const target = {
      binding: r.binding,
      commitSha: object,
      parent: r.baseHead,
      tree: v.tree,
      operationId,
    };
    fs.writeFileSync(
      path.join(locations(r).root, "commit-target.json"),
      canonical({ commit: target, mac: signed(target) }),
      { flag: "wx", mode: 0o600 },
    );
    if (authorizedAuthor) checkAuthorization(authorize); // Fourth-phase permit must still be live.
    await g(repo, ["update-ref", "--no-deref", "HEAD", object, r.baseHead]);
    const receipt = await reconcileCommit(r, v, operationId);
    must(receipt && receipt.commitSha === object, "Commit read-back failed");
    return receipt;
  }
  return { captureBase, review, applyAndVerify, reconcileRepair, commit, reconcileCommit, inspectDelivery };
}
