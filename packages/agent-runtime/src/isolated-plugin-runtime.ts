import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Agent, AgentContext, AgentDescriptor, AgentResult } from "./types";
import { validateResult as validateAgentOutput } from "./validate";
import { ISOLATED_PLUGIN_CHILD_SOURCE } from "./isolated-plugin-child-source";
import {
  assertExpectedAgentResult,
  deepFreezePluginValue,
  toolAllowed,
  validatePluginDescriptor,
  type LoadPluginFileOptions,
  type SandboxChildMessage,
  type SandboxExecutionRequest,
  type SandboxHostMessage,
} from "./isolated-plugin-protocol";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_OUTPUT_LIMIT_BYTES = 256 * 1024;
const DEFAULT_SOURCE_LIMIT_BYTES = 1024 * 1024;
const DEFAULT_MAX_TOOL_CALLS = 32;
const DEFAULT_MAX_INFLIGHT_TOOL_CALLS = 4;
const SANDBOX_EXECUTABLE = "/usr/bin/sandbox-exec";
const DYLD_SUPPORT_PROFILE = "/System/Library/Sandbox/Profiles/dyld-support.sb";
const SYSTEM_READ_ROOTS = [
  "/Library/Apple",
  "/Library/Preferences/Logging",
  "/Library/Preferences/com.apple.security.plist",
  "/System",
  "/usr/lib",
  "/usr/share",
  "/private/var/db/timezone",
  "/private/etc/localtime",
  "/private/etc/protocols",
  "/private/etc/services",
  "/dev/fd",
  "/dev/null",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "/dev/dtracehelper",
];

interface PluginSnapshot {
  root: string;
  pluginFile: string;
  runnerFile: string;
}

interface NormalizedPluginOptions {
  readonly expectedAgentId: string;
  readonly tools?: Readonly<{ allow?: readonly string[]; deny?: readonly string[] }>;
  readonly brokerCall?: (toolName: string, input: unknown) => Promise<unknown>;
  readonly readOnlyRoots: readonly string[];
  readonly sandboxExecutable: string;
  readonly nodeExecutable: string;
  readonly timeoutMs: number;
  readonly outputLimitBytes: number;
  readonly sourceLimitBytes: number;
  readonly maxToolCalls: number;
  readonly maxInflightToolCalls: number;
  readonly validateResult?: LoadPluginFileOptions["validateResult"];
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new Error(`${name} 必须是正整数`);
  return resolved;
}

function executableFile(file: string, label: string): string {
  if (!path.isAbsolute(file)) throw new Error(`${label} 必须是绝对路径`);
  let real: string;
  try {
    real = fs.realpathSync(file);
    fs.accessSync(real, fs.constants.X_OK);
  } catch {
    throw new Error(`${label} 不可用，插件执行失败关闭: ${file}`);
  }
  if (!fs.statSync(real).isFile()) throw new Error(`${label} 不是文件: ${file}`);
  return real;
}

function sourceFile(file: string, limit: number): string {
  const real = fs.realpathSync(file);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error(`插件路径不是文件: ${file}`);
  if (stat.size > limit) throw new Error(`插件源文件超过限制 ${limit} bytes: ${file}`);
  if (!new Set([".js", ".mjs", ".cjs"]).has(path.extname(real))) {
    throw new Error(`插件文件扩展名不支持（仅 .js/.mjs/.cjs）: ${file}`);
  }
  return real;
}

function createSnapshot(file: string, sourceLimitBytes: number): PluginSnapshot {
  const source = sourceFile(file, sourceLimitBytes);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workflow-plugin-")));
  fs.chmodSync(root, 0o700);
  const snapshotRoot = path.join(root, "snapshot");
  fs.mkdirSync(snapshotRoot, { mode: 0o700 });
  const pluginFile = path.join(snapshotRoot, `plugin${path.extname(source)}`);
  fs.copyFileSync(source, pluginFile, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(pluginFile, 0o400);
  if (path.extname(source) === ".js") {
    const packageFile = path.join(snapshotRoot, "package.json");
    fs.writeFileSync(packageFile, '{"type":"module"}\n', { mode: 0o400, flag: "wx" });
  }
  fs.chmodSync(snapshotRoot, 0o500);
  const runnerFile = path.join(root, "isolated-plugin-child.cjs");
  fs.writeFileSync(runnerFile, ISOLATED_PLUGIN_CHILD_SOURCE, { mode: 0o400, flag: "wx" });
  return { root, pluginFile, runnerFile };
}

function removeSnapshot(snapshot: PluginSnapshot): void {
  try {
    fs.chmodSync(path.dirname(snapshot.pluginFile), 0o700);
    fs.chmodSync(snapshot.root, 0o700);
  } catch {
    // Best-effort permission restoration; rmSync below remains fail-closed for loading.
  }
  fs.rmSync(snapshot.root, { recursive: true, force: true });
}

function escapeProfileLiteral(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function readOnlyRoots(roots: readonly string[] | undefined): string[] {
  const resolved = new Set<string>();
  for (const root of roots ?? []) {
    if (!path.isAbsolute(root)) throw new Error(`readOnlyRoots 必须是绝对路径: ${root}`);
    const absolute = path.resolve(root);
    const real = fs.realpathSync(absolute);
    if (real === path.parse(real).root) throw new Error(`拒绝暴露文件系统根目录: ${root}`);
    // Preserve an absolute symlink spelling such as /var alongside its canonical
    // /private/var target. Seatbelt evaluates traversal components before the
    // final vnode is opened; both names still identify the same selected root.
    resolved.add(absolute);
    resolved.add(real);
  }
  return [...resolved];
}

function normalizeOptions(options: LoadPluginFileOptions): NormalizedPluginOptions {
  if (!options || typeof options.expectedAgentId !== "string" || !options.expectedAgentId.trim()) {
    throw new Error("loadPluginFile 必须提供 expectedAgentId");
  }
  const clonePatterns = (patterns: readonly string[] | undefined): readonly string[] | undefined =>
    patterns ? Object.freeze([...patterns]) : undefined;
  const tools = options.tools
    ? Object.freeze({
        allow: clonePatterns(options.tools.allow),
        deny: clonePatterns(options.tools.deny),
      })
    : undefined;
  return Object.freeze({
    expectedAgentId: options.expectedAgentId,
    tools,
    brokerCall: options.toolBroker ? options.toolBroker.call.bind(options.toolBroker) : undefined,
    readOnlyRoots: Object.freeze(readOnlyRoots(options.readOnlyRoots)),
    sandboxExecutable: options.sandboxExecutable ?? SANDBOX_EXECUTABLE,
    nodeExecutable: options.nodeExecutable ?? process.execPath,
    timeoutMs: positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs"),
    outputLimitBytes: positiveInteger(
      options.outputLimitBytes,
      DEFAULT_OUTPUT_LIMIT_BYTES,
      "outputLimitBytes",
    ),
    sourceLimitBytes: positiveInteger(
      options.sourceLimitBytes,
      DEFAULT_SOURCE_LIMIT_BYTES,
      "sourceLimitBytes",
    ),
    maxToolCalls: positiveInteger(options.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, "maxToolCalls"),
    maxInflightToolCalls: positiveInteger(
      options.maxInflightToolCalls,
      DEFAULT_MAX_INFLIGHT_TOOL_CALLS,
      "maxInflightToolCalls",
    ),
    validateResult: options.validateResult,
  });
}

function fileFilter(file: string): string {
  const escaped = escapeProfileLiteral(file);
  return fs.statSync(file).isDirectory() ? `(subpath "${escaped}")` : `(literal "${escaped}")`;
}

function sandboxProfile(
  nodeExecutable: string,
  snapshot: PluginSnapshot,
  extraRoots: readonly string[],
): string {
  const allowedReads = [
    nodeExecutable,
    snapshot.root,
    ...SYSTEM_READ_ROOTS,
    "/dev/null",
    "/dev/urandom",
    ...extraRoots,
  ]
    .filter((file) => fs.existsSync(file))
    .map(fileFilter);
  return [
    "(version 1)",
    "(deny default)",
    // Newer Darwin dyld/libignition needs Apple's bootstrap-only syscall and
    // Cryptex rules before the Node image can start under Seatbelt. Older hosts
    // without this system profile retain the previous restricted profile.
    ...(fs.existsSync(DYLD_SUPPORT_PROFILE) ? ['(import "dyld-support.sb")'] : []),
    `(allow file-read* file-test-existence ${allowedReads.join(" ")})`,
    `(allow file-map-executable ${allowedReads.filter((item) => item.includes("/System/") || item.includes("/usr/lib") || item === `(literal "${escapeProfileLiteral(nodeExecutable)}")`).join(" ")})`,
    `(allow file-read-metadata file-test-existence (path-ancestors "${escapeProfileLiteral(snapshot.root)}") (path-ancestors "${escapeProfileLiteral(nodeExecutable)}") ${extraRoots.map((root) => `(path-ancestors "${escapeProfileLiteral(root)}")`).join(" ")})`,
    `(allow process-exec (literal "${escapeProfileLiteral(nodeExecutable)}"))`,
    "(allow process-info* (target self))",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    '(allow mach-lookup (global-name "com.apple.analyticsd") (global-name "com.apple.analyticsd.messagetracer") (global-name "com.apple.appsleep") (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.diagnosticd") (global-name "com.apple.logd") (global-name "com.apple.logd.events") (global-name "com.apple.secinitd") (global-name "com.apple.system.DirectoryService.libinfo_v1") (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (local-name "com.apple.cfprefsd.agent"))',
    '(allow file-write-data (subpath "/dev/fd") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper"))',
  ].join("\n");
}

function serialize(message: SandboxHostMessage): string {
  try {
    return `${JSON.stringify(message)}\n`;
  } catch (error) {
    throw new Error(
      `插件 IPC 输入不可序列化: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function safeChildError(message: string): string {
  return message.replaceAll(/[/\\][^\s]+/g, "<sandbox-path>").slice(0, 1_000);
}

async function terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
}

async function executeSandbox(
  snapshot: PluginSnapshot,
  request: SandboxExecutionRequest,
  descriptorPolicy: AgentDescriptor["tools"] | undefined,
  options: NormalizedPluginOptions,
): Promise<SandboxChildMessage> {
  if (process.platform !== "darwin") {
    throw new Error(`代码插件 OS 沙箱在 ${process.platform} 上未验证，执行失败关闭`);
  }
  const sandboxExecutable = executableFile(options.sandboxExecutable, "sandbox-exec");
  const nodeExecutable = executableFile(options.nodeExecutable, "Node executable");
  const profile = sandboxProfile(nodeExecutable, snapshot, options.readOnlyRoots);
  const timeoutMs = options.timeoutMs;
  const outputLimit = options.outputLimitBytes;
  const child = spawn(
    sandboxExecutable,
    [
      "-p",
      profile,
      nodeExecutable,
      "--no-addons",
      "--jitless",
      "--max-old-space-size=64",
      snapshot.runnerFile,
    ],
    {
      cwd: path.dirname(snapshot.pluginFile),
      env: { LANG: "C", LC_ALL: "C" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stderr = "";
  let terminal: SandboxChildMessage | undefined;
  let terminalResolve: ((message: SandboxChildMessage) => void) | undefined;
  let terminalReject: ((error: Error) => void) | undefined;
  const terminalPromise = new Promise<SandboxChildMessage>((resolve, reject) => {
    terminalResolve = resolve;
    terminalReject = reject;
  });
  const timer = setTimeout(
    () => terminalReject?.(new Error(`插件沙箱执行超时（${timeoutMs}ms）`)),
    timeoutMs,
  );

  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
    if (stderrBytes <= outputLimit) stderr += chunk.toString("utf8");
    else terminalReject?.(new Error(`插件 stderr 超过限制 ${outputLimit} bytes`));
  });
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.byteLength;
    if (stdoutBytes > outputLimit)
      terminalReject?.(new Error(`插件 stdout 超过限制 ${outputLimit} bytes`));
  });

  let toolCalls = 0;
  let inflightToolCalls = 0;
  const writeHostMessage = (message: SandboxHostMessage): boolean => {
    const encoded = serialize(message);
    if (Buffer.byteLength(encoded, "utf8") > outputLimit || child.stdin.destroyed) return false;
    child.stdin.write(encoded);
    return true;
  };
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    let message: SandboxChildMessage;
    try {
      message = JSON.parse(line) as SandboxChildMessage;
    } catch {
      return;
    }
    if (message.type === "toolCall") {
      void (async () => {
        const deny = (error: string): void => {
          writeHostMessage({ type: "toolResult", id: message.id, ok: false, error });
        };
        toolCalls += 1;
        if (toolCalls > options.maxToolCalls) return deny("工具调用总预算已耗尽");
        if (typeof message.toolName !== "string" || !message.toolName) return deny("工具名无效");
        if (!options.brokerCall) return deny("宿主未配置工具 broker");
        if (!toolAllowed(options.tools, descriptorPolicy, message.toolName))
          return deny("工具策略拒绝");
        if (inflightToolCalls >= options.maxInflightToolCalls)
          return deny("工具调用并发预算已耗尽");
        inflightToolCalls += 1;
        try {
          const value = await options.brokerCall(message.toolName, message.input);
          if (!writeHostMessage({ type: "toolResult", id: message.id, ok: true, value })) {
            deny("工具 broker 返回超过 IPC 限制");
          }
        } catch (error) {
          deny(`工具 broker 失败: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          inflightToolCalls -= 1;
        }
      })();
      return;
    }
    if (message.type === "descriptor" || message.type === "result" || message.type === "error") {
      terminal = message;
      terminalResolve?.(message);
    }
  });
  child.once("error", (error) => terminalReject?.(new Error(`插件沙箱启动失败: ${error.message}`)));
  child.once("close", (code, signal) => {
    setImmediate(() => {
      if (!terminal) {
        const aborted = signal === "SIGABRT" || code === 134;
        const reason = aborted
          ? "Darwin Seatbelt 启动被 SIGABRT 拒绝（可能已处于嵌套沙箱或当前运行时策略不兼容）"
          : `插件沙箱异常退出 code=${String(code)} signal=${String(signal)}`;
        terminalReject?.(new Error(`${reason}；执行失败关闭: ${safeChildError(stderr)}`));
      }
    });
  });

  try {
    if (!writeHostMessage(request)) throw new Error("插件 IPC 输入超过限制");
    return await terminalPromise;
  } finally {
    clearTimeout(timer);
    lines.close();
    await terminate(child);
  }
}

function sameDescriptor(actual: AgentDescriptor, expected: AgentDescriptor): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

export async function createIsolatedPluginAgent(
  file: string,
  options: LoadPluginFileOptions,
): Promise<Agent> {
  const normalized = normalizeOptions(options);
  const snapshot = createSnapshot(file, normalized.sourceLimitBytes);
  try {
    const described = await executeSandbox(
      snapshot,
      {
        operation: "describe",
        pluginFile: snapshot.pluginFile,
        expectedAgentId: normalized.expectedAgentId,
      },
      undefined,
      normalized,
    );
    if (described.type === "error") throw new Error(`插件导入失败: ${described.message}`);
    if (described.type !== "descriptor") throw new Error("插件导入未返回 descriptor");
    const descriptor = deepFreezePluginValue(
      validatePluginDescriptor(described.descriptor, normalized.expectedAgentId),
    );
    let closed = false;
    return {
      descriptor,
      analyze: async (context: AgentContext): Promise<AgentResult> => {
        if (closed) throw new Error(`插件已停用: ${descriptor.id}`);
        const sandboxContext: AgentContext = { ...context, tools: undefined };
        const message = await executeSandbox(
          snapshot,
          {
            operation: "analyze",
            pluginFile: snapshot.pluginFile,
            expectedAgentId: normalized.expectedAgentId,
            context: sandboxContext,
          },
          descriptor.tools,
          normalized,
        );
        if (message.type === "error") throw new Error(`插件 analyze 失败: ${message.message}`);
        if (message.type !== "result") throw new Error("插件 analyze 未返回 result");
        const runtimeDescriptor = validatePluginDescriptor(
          message.descriptor,
          normalized.expectedAgentId,
        );
        if (!sameDescriptor(runtimeDescriptor, descriptor))
          throw new Error("插件 descriptor 在隔离执行之间发生变化");
        const identityBound = assertExpectedAgentResult(
          message.result as AgentResult,
          normalized.expectedAgentId,
        );
        const issues = validateAgentOutput(identityBound, context, normalized.expectedAgentId);
        if (issues.length > 0) {
          throw new Error(
            `插件 result 校验失败: ${issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`,
          );
        }
        return normalized.validateResult
          ? normalized.validateResult(identityBound, context)
          : identityBound;
      },
      deactivate: async (): Promise<void> => {
        closed = true;
        removeSnapshot(snapshot);
      },
    };
  } catch (error) {
    removeSnapshot(snapshot);
    throw error;
  }
}
