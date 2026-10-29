import { execFile, spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { Readable, Writable } from "stream";
import type {
  ApplicationSkillArtifactHandleDto,
  ApplicationSkillCapability,
  ApplicationSkillContainerEngine,
  ApplicationSkillContainerNetworkPolicy,
  ApplicationSkillJsonSchema,
  ApplicationSkillToolOutputMode,
  ApplicationSkillToolRunDto,
  TestApplicationSkillToolDto,
} from "@jira/shared-ipc";
import { validateApplicationSkillValue } from "@jira/skill-runtime";
import type { ApplicationSkillRuntimeService } from "./application-skill-runtime";
import { applicationSkillProcessTree } from "./application-skill-process-tree";

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_STDOUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;

export type ApplicationSkillToolRunErrorCode =
  | "E_SKILL_TOOL_NOT_DECLARED"
  | "E_SKILL_TOOL_INPUT_INVALID"
  | "E_SKILL_TOOL_OUTPUT_INVALID"
  | "E_SKILL_TOOL_PROTOCOL_INVALID"
  | "E_SKILL_TOOL_TIMEOUT"
  | "E_SKILL_TOOL_CANCELLED"
  | "E_SKILL_TOOL_TERMINATION_UNCONFIRMED"
  | "E_SKILL_TOOL_OUTPUT_LIMIT"
  | "E_SKILL_TOOL_EXIT_NONZERO"
  | "E_SKILL_TOOL_ARTIFACT_INVALID"
  | "E_SKILL_TOOL_RUNTIME_UNAVAILABLE"
  | "E_SKILL_TOOL_CONTAINER_UNAVAILABLE";

/** Stable, displayable Tool execution failures without process arguments, paths, or stderr. */
export class ApplicationSkillToolRunError extends Error {
  constructor(
    public readonly code: ApplicationSkillToolRunErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApplicationSkillToolRunError";
  }
}

export interface ApplicationSkillToolProcess {
  pid?: number;
  killed?: boolean;
  stdin?: Writable;
  stdout?: Readable;
  stderr?: Readable;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  kill(signal?: NodeJS.Signals): boolean;
  unref?(): void;
}

export interface ApplicationSkillToolSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: false;
  detached: boolean;
  stdio: ["pipe", "pipe", "pipe"];
}

/** Platform-specific termination; settlement must cover the owned tree, not just the child. */
export interface ApplicationSkillProcessTreeTerminator {
  track?(child: ApplicationSkillToolProcess): void;
  capture?(child: ApplicationSkillToolProcess): void;
  release?(child: ApplicationSkillToolProcess): void;
  terminate(child: ApplicationSkillToolProcess): void;
  force?(child: ApplicationSkillToolProcess): void;
  settled?(child: ApplicationSkillToolProcess): boolean;
}

export type ApplicationSkillToolSpawn = (
  command: string,
  args: string[],
  options: ApplicationSkillToolSpawnOptions,
) => ApplicationSkillToolProcess;

export interface ApplicationSkillContainerProbeInput {
  engine: ApplicationSkillContainerEngine;
  image: string;
}

/** A synchronous proof that the selected Engine can access the exact immutable image. */
export type ApplicationSkillContainerProbe = (input: ApplicationSkillContainerProbeInput) => void;

/** Host-private constraints: no unlisted capability is ever added from Skill text or Tool input. */
export interface ApplicationSkillToolExecutionAuthority {
  agentAllowList?: readonly ApplicationSkillCapability[];
  taskGate?: readonly ApplicationSkillCapability[];
}

export interface ApplicationSkillToolRunnerOptions {
  spawn?: ApplicationSkillToolSpawn;
  processTree?: ApplicationSkillProcessTreeTerminator;
  containerProbe?: ApplicationSkillContainerProbe;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  terminationGraceMs?: number;
  terminationWaitMs?: number;
  containerStop?: ApplicationSkillContainerStop;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  auditFile?: string;
}

export interface ApplicationSkillContainerOwnership {
  engine: ApplicationSkillContainerEngine;
  name: string;
  runId: string;
  cidFile: string;
}

/** Resolves only after the precisely labelled workload is removed or proven absent. */
export type ApplicationSkillContainerStop = (
  ownership: ApplicationSkillContainerOwnership,
) => Promise<void>;

export interface ApplicationSkillToolExecution {
  runId: string;
  result: Promise<ApplicationSkillToolRunDto>;
  cancel(): void;
}

/** Opaque, host-issued ownership proof; never persisted to UI/audit payloads. */
export interface ApplicationSkillToolOwnership {
  taskId: string;
  runId: string;
  callId: string;
  token: string;
}

const TOOL_CAPABILITIES: readonly ApplicationSkillCapability[] = [
  "python",
  "network",
  "secrets",
  "externalProcess",
];
const DEFAULT_CAPABILITY_AUTHORITY: readonly ApplicationSkillCapability[] = ["python"];

interface ParsedEnvelope {
  ok: true;
  result: unknown;
  artifacts: string[];
}

function defaultSpawn(
  command: string,
  args: string[],
  options: ApplicationSkillToolSpawnOptions,
): ApplicationSkillToolProcess {
  return spawn(command, args, options);
}

function defaultContainerProbe(input: ApplicationSkillContainerProbeInput): void {
  if (process.platform === "win32") {
    throw new ApplicationSkillToolRunError(
      "E_SKILL_TOOL_CONTAINER_UNAVAILABLE",
      "Windows v1 不支持 sandboxed Container Runtime",
    );
  }
  try {
    const inspected = spawnSync(
      input.engine,
      ["image", "inspect", "--format", "{{json .RepoDigests}}", input.image],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        shell: false,
        timeout: 5_000,
      },
    );
    if (inspected.error || inspected.status !== 0) {
      throw new Error("container unavailable");
    }
    const digests: unknown = JSON.parse(inspected.stdout || "[]");
    if (!Array.isArray(digests) || !digests.includes(input.image)) {
      throw new Error("image digest mismatch");
    }
  } catch {
    throw new ApplicationSkillToolRunError(
      "E_SKILL_TOOL_CONTAINER_UNAVAILABLE",
      "选定的 Container Engine 或不可变镜像不可用",
    );
  }
}

function normalizedCapabilities(
  value: readonly ApplicationSkillCapability[] | undefined,
): ApplicationSkillCapability[] {
  const selected = value ?? DEFAULT_CAPABILITY_AUTHORITY;
  return [
    ...new Set(selected.filter((capability) => TOOL_CAPABILITIES.includes(capability))),
  ].sort();
}

function effectiveCapabilities(
  requested: readonly ApplicationSkillCapability[],
  granted: readonly ApplicationSkillCapability[],
  authority: ApplicationSkillToolExecutionAuthority | undefined,
): ApplicationSkillCapability[] {
  const agentAllowList = new Set(normalizedCapabilities(authority?.agentAllowList));
  const taskGate = new Set(normalizedCapabilities(authority?.taskGate));
  const grant = new Set(normalizedCapabilities(granted));
  return [...new Set(requested)]
    .filter(
      (capability) =>
        grant.has(capability) && agentAllowList.has(capability) && taskGate.has(capability),
    )
    .sort();
}

function containerUser(): string | undefined {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function")
    return undefined;
  const uid = process.getuid();
  const gid = process.getgid();
  return Number.isInteger(uid) && Number.isInteger(gid) ? `${uid}:${gid}` : undefined;
}

function containerLaunch(
  engine: ApplicationSkillContainerEngine,
  image: string,
  network: ApplicationSkillContainerNetworkPolicy,
  snapshotRoot: string,
  callDirectory: string,
  entry: string,
  args: readonly string[],
  ownership: ApplicationSkillContainerOwnership,
): { command: string; args: string[] } {
  const user = containerUser();
  return {
    command: engine,
    args: [
      "run",
      "--name",
      ownership.name,
      "--cidfile",
      ownership.cidFile,
      "--label",
      `com.workflow.skill-run=${ownership.runId}`,
      "--rm",
      "--pull=never",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=128",
      "--memory=512m",
      "--cpus=1",
      ...(user ? ["--user", user] : []),
      "--network",
      network,
      "--mount",
      `type=bind,src=${snapshotRoot},dst=/skill,readonly`,
      "--mount",
      `type=bind,src=${callDirectory},dst=/task`,
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,nodev,size=32m",
      "--workdir=/task",
      "--env",
      "LANG=C.UTF-8",
      "--env",
      "PYTHONNOUSERSITE=1",
      image,
      "python",
      "-I",
      `/skill/${entry}`,
      ...args,
    ],
  };
}

function containerControl(
  engine: ApplicationSkillContainerEngine,
  args: string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      engine,
      args,
      {
        shell: false,
        timeout: 2_000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      },
      (error, stdout) =>
        error ? reject(new Error("Container settlement unavailable")) : resolve(stdout),
    );
  });
}

async function defaultContainerStop(ownership: ApplicationSkillContainerOwnership): Promise<void> {
  const list = () =>
    containerControl(ownership.engine, [
      "ps",
      "--all",
      "--no-trunc",
      "--filter",
      `name=^/${ownership.name}$`,
      "--format",
      '{{.ID}} {{.Label "com.workflow.skill-run"}}',
    ]);
  // Without Docker's acknowledgement a queued create request could still arrive
  // after the CLI is killed. Absence alone cannot prove that outcome settled.
  const acknowledgedId = fs.readFileSync(ownership.cidFile, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(acknowledgedId))
    throw new Error("Container acknowledgement unavailable");
  const current = (await list()).trim();
  if (!current) return;
  const [id, label, ...unexpected] = current.split(/\s+/);
  if (id !== acknowledgedId || label !== ownership.runId || unexpected.length)
    throw new Error("Container ownership unavailable");
  await containerControl(ownership.engine, ["rm", "--force", id]);
  if ((await list()).trim()) throw new Error("Container workload is still present");
}

function safeRelativePath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || path.isAbsolute(value)) return undefined;
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    return undefined;
  }
  return normalized;
}

function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A single explicit Tool execution. It deliberately does not create environments,
 * search for scripts, inherit process.env, or allow any source-directory execution.
 */
export class ApplicationSkillToolRunner {
  private readonly spawn: ApplicationSkillToolSpawn;
  private readonly processTree: ApplicationSkillProcessTreeTerminator;
  private readonly containerProbe: ApplicationSkillContainerProbe;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly terminationGraceMs: number;
  private readonly terminationWaitMs: number;
  private readonly containerStop: ApplicationSkillContainerStop;
  private readonly maxStdoutBytes: number;
  private readonly maxStderrBytes: number;
  private readonly auditFile: string;
  private readonly active = new Map<string, { token: string; cancel: () => void }>();

  constructor(
    private readonly runtime: ApplicationSkillRuntimeService,
    private readonly artifactsRoot: string,
    options: ApplicationSkillToolRunnerOptions = {},
  ) {
    this.spawn = options.spawn ?? defaultSpawn;
    this.processTree =
      options.processTree ??
      applicationSkillProcessTree(
        options.platform ?? process.platform,
        options.spawn === undefined,
      );
    this.containerProbe = options.containerProbe ?? defaultContainerProbe;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.terminationGraceMs = options.terminationGraceMs ?? 250;
    this.terminationWaitMs = options.terminationWaitMs ?? 2_000;
    this.containerStop = options.containerStop ?? defaultContainerStop;
    if (
      ![this.timeoutMs, this.terminationGraceMs, this.terminationWaitMs].every(
        (value) => Number.isSafeInteger(value) && value > 0,
      )
    )
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_RUNTIME_UNAVAILABLE",
        "Tool 超时或终止期限无效",
      );
    this.maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
    this.maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
    this.auditFile =
      options.auditFile ?? path.join(artifactsRoot, "application-skill-tool-audit.jsonl");
  }

  async run(input: TestApplicationSkillToolDto): Promise<ApplicationSkillToolRunDto> {
    return this.start(input).result;
  }

  /** The Tool declaration is the sole source of recovery idempotency. */
  isIdempotent(input: Pick<TestApplicationSkillToolDto, "skillId" | "toolName">): boolean {
    const prepared = this.runtime.preparedExecution({
      skillId: input.skillId,
      toolName: input.toolName,
    });
    return (
      prepared.activation.tools.find((candidate) => candidate.name === input.toolName)
        ?.idempotent === true
    );
  }

  /**
   * Cancels only a live execution whose task/run/call and opaque token match.
   * There is intentionally no PID-based startup cleanup: unknown orphan
   * processes are never adopted or terminated by a later task.
   */
  cancelOwned(ownership: ApplicationSkillToolOwnership): boolean {
    const active = this.active.get(this.ownershipKey(ownership));
    if (!active || active.token !== ownership.token) return false;
    active.cancel();
    return true;
  }

  start(
    input: TestApplicationSkillToolDto,
    ownership?: ApplicationSkillToolOwnership,
    authority?: ApplicationSkillToolExecutionAuthority,
  ): ApplicationSkillToolExecution {
    if (!TASK_ID_PATTERN.test(input.taskId)) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_RUNTIME_UNAVAILABLE",
        "Tool 调用 Task ID 无效",
      );
    }
    const prepared = this.runtime.preparedExecution({
      skillId: input.skillId,
      toolName: input.toolName,
    });
    const tool = prepared.activation.tools.find((candidate) => candidate.name === input.toolName);
    if (!tool || !tool.entry.startsWith("scripts/")) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_NOT_DECLARED",
        "Tool 未在 Standard Skill 中显式声明",
      );
    }
    const { inputSchema, outputSchema } = tool;
    const runtime = tool.runtime ?? "python";
    const requiredCapability = runtime === "python" ? "python" : "externalProcess";
    if (runtime === "shell" && this.platform === "win32") {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_RUNTIME_UNAVAILABLE",
        "Windows 不支持 Shell Runtime",
      );
    }
    const capabilities = effectiveCapabilities(
      tool.capabilities ?? [requiredCapability],
      prepared.grantedCapabilities,
      authority,
    );
    if (!capabilities.includes(requiredCapability)) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_RUNTIME_UNAVAILABLE",
        `Tool 的 ${requiredCapability} 能力未同时获得 Agent、Trust Grant 和 Task Gate 授权`,
      );
    }
    if (inputSchema === undefined || outputSchema === undefined) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_NOT_DECLARED",
        "Tool 缺少输入或输出 Schema 声明",
      );
    }
    if (validateApplicationSkillValue(inputSchema, input.input).length > 0) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_INPUT_INVALID",
        "Tool 输入不符合声明的 Schema",
      );
    }

    const runId = randomUUID();
    const callDirectory = path.join(this.artifactsRoot, input.taskId, runId);
    const artifactDirectory = path.join(callDirectory, "artifacts");
    fs.mkdirSync(artifactDirectory, { recursive: true });
    const entry = this.runtime.toolEntrypoint(prepared.activation.activationId, tool.entry);
    const snapshotRoot = path.resolve(entry, ...tool.entry.split("/").map(() => ".."));
    const expectedEntry = path.resolve(snapshotRoot, ...tool.entry.split("/"));
    if (expectedEntry !== entry) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_RUNTIME_UNAVAILABLE",
        "Tool Snapshot 边界无法证明",
      );
    }
    const network: ApplicationSkillContainerNetworkPolicy =
      prepared.backend === "container" &&
      prepared.container.network === "bridge" &&
      capabilities.includes("network")
        ? "bridge"
        : "none";
    if (prepared.backend === "container") {
      if (this.platform === "win32") {
        throw new ApplicationSkillToolRunError(
          "E_SKILL_TOOL_CONTAINER_UNAVAILABLE",
          "Windows v1 不支持 sandboxed Container Runtime",
        );
      }
      this.containerProbe({
        engine: prepared.container.engine,
        image: prepared.container.image,
      });
    }
    const envelope =
      tool.inputMode === "none"
        ? undefined
        : tool.inputMode === "json"
          ? JSON.stringify(input.input)
          : JSON.stringify({
              tool: tool.name,
              input: input.input,
              context: { artifacts: [], artifactDirectory: "artifacts" },
            });
    this.writeAudit({
      event: "started",
      runId,
      skillId: prepared.skillId,
      rootId: prepared.rootId,
      toolName: tool.name,
      backend: prepared.backend,
      capabilities,
    });

    const ownershipKey = ownership ? this.ownershipKey(ownership) : undefined;
    const containerOwnership: ApplicationSkillContainerOwnership | undefined =
      prepared.backend === "container"
        ? {
            engine: prepared.container.engine,
            name: `workflow-skill-${runId}`,
            runId,
            cidFile: path.join(this.artifactsRoot, ".container-control", `${runId}.cid`),
          }
        : undefined;
    if (containerOwnership)
      fs.mkdirSync(path.dirname(containerOwnership.cidFile), { recursive: true, mode: 0o700 });
    let child: ApplicationSkillToolProcess | undefined;
    let stopReason:
      "timeout" | "cancelled" | "output_limit" | ApplicationSkillToolRunError | undefined;
    let complete = false;
    let requestStop: (reason: NonNullable<typeof stopReason>) => void = () => undefined;
    const releaseOwnership = (): void => {
      if (!ownership || !ownershipKey) return;
      const active = this.active.get(ownershipKey);
      if (active?.token === ownership.token) this.active.delete(ownershipKey);
    };
    if (ownership && ownershipKey)
      this.active.set(ownershipKey, {
        token: ownership.token,
        cancel: () => requestStop("cancelled"),
      });

    const result = new Promise<ApplicationSkillToolRunDto>((resolve, reject) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stderrTruncated = false;
      const startedAt = Date.now();
      let closed = false;
      let stopping = false;
      let containerSettling = false;
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      let settlementTimer: ReturnType<typeof setTimeout> | undefined;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      const timeout = setTimeout(() => requestStop("timeout"), this.timeoutMs);
      const finish = (
        error?: ApplicationSkillToolRunError,
        value?: ApplicationSkillToolRunDto,
      ): void => {
        if (complete) return;
        complete = true;
        clearTimeout(timeout);
        clearTimeout(forceTimer);
        clearTimeout(settlementTimer);
        clearTimeout(pollTimer);
        releaseOwnership();
        if (child) this.processTree.release?.(child);
        const durationMs = Date.now() - startedAt;
        if (error) {
          this.writeAudit({
            event: error.code === "E_SKILL_TOOL_CANCELLED" ? "cancelled" : "failed",
            runId,
            skillId: prepared.skillId,
            rootId: prepared.rootId,
            toolName: tool.name,
            backend: prepared.backend,
            capabilities,
            durationMs,
            errorCode: error.code,
          });
          reject(error);
          return;
        }
        this.writeAudit({
          event: "completed",
          runId,
          skillId: prepared.skillId,
          rootId: prepared.rootId,
          toolName: tool.name,
          backend: prepared.backend,
          capabilities,
          durationMs,
          artifacts: value?.artifacts.map((artifact) => artifact.handle) ?? [],
        });
        resolve(value!);
      };

      const stopError = (): ApplicationSkillToolRunError | undefined => {
        if (stopReason instanceof ApplicationSkillToolRunError) return stopReason;
        if (stopReason === "timeout")
          return new ApplicationSkillToolRunError("E_SKILL_TOOL_TIMEOUT", "Tool 执行超时");
        if (stopReason === "cancelled")
          return new ApplicationSkillToolRunError("E_SKILL_TOOL_CANCELLED", "Tool 调用已取消");
        if (stopReason === "output_limit")
          return new ApplicationSkillToolRunError(
            "E_SKILL_TOOL_OUTPUT_LIMIT",
            "Tool stdout 超过限制",
          );
        return undefined;
      };
      let finishClosed: () => void = () => undefined;
      const unconfirmed = (): void => {
        // A failed proof is an unknown outcome, never a successful cancellation.
        if (complete) return;
        finish(
          new ApplicationSkillToolRunError(
            "E_SKILL_TOOL_TERMINATION_UNCONFIRMED",
            "无法确认 Tool 进程树或容器工作负载已终止；禁止自动重放",
          ),
        );
        child?.unref?.();
        child?.stdin?.destroy();
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      };
      const checkSettlement = (): void => {
        if (complete || containerSettling) return;
        let settled = closed;
        try {
          settled =
            settled && (!child || !this.processTree.settled || this.processTree.settled(child));
        } catch {
          settled = false;
        }
        if (settled) {
          if (containerOwnership) {
            containerSettling = true;
            void this.containerStop(containerOwnership).then(() => {
              if (!complete) {
                if (stopReason) finish(stopError());
                else finishClosed();
              }
            }, unconfirmed);
          } else if (stopReason) finish(stopError());
          else finishClosed();
          return;
        }
        clearTimeout(pollTimer);
        pollTimer = setTimeout(checkSettlement, 20);
      };
      const beginTermination = (): void => {
        if (complete || stopping) return;
        stopping = true;
        clearTimeout(timeout);
        forceTimer = setTimeout(() => {
          if (complete || !child) return;
          try {
            if (this.processTree.force) this.processTree.force(child);
            else child.kill("SIGKILL");
          } catch {
            /* The settlement watchdog records an unknown outcome. */
          }
          checkSettlement();
        }, this.terminationGraceMs);
        settlementTimer = setTimeout(unconfirmed, this.terminationGraceMs + this.terminationWaitMs);
        try {
          if (child) this.processTree.terminate(child);
        } catch {
          /* The force phase and settlement proof still run. */
        }
        checkSettlement();
      };
      requestStop = (reason): void => {
        if (complete || stopReason) return;
        stopReason = reason;
        beginTermination();
      };

      try {
        const launch =
          prepared.backend === "trusted-local"
            ? prepared.runtime === "python"
              ? { command: prepared.python, args: ["-I", entry, ...(tool.args ?? [])] }
              : { command: prepared.interpreter, args: ["--", entry, ...(tool.args ?? [])] }
            : containerLaunch(
                prepared.container.engine,
                prepared.container.image,
                network,
                snapshotRoot,
                callDirectory,
                tool.entry,
                tool.args ?? [],
                containerOwnership!,
              );
        child = this.spawn(launch.command, launch.args, {
          cwd: callDirectory,
          env:
            prepared.backend === "container" ? { PATH: process.env.PATH ?? "/usr/bin:/bin" } : {},
          shell: false,
          detached: this.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        });
        this.processTree.track?.(child);
        const unavailableStreams = !child.stdin || !child.stdout || !child.stderr;
        child.stdout?.on("data", (chunk: Buffer | string) => {
          if (child) this.processTree.capture?.(child);
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          stdoutBytes += bytes.length;
          if (stdoutBytes > this.maxStdoutBytes) {
            requestStop("output_limit");
            return;
          }
          stdout.push(bytes);
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = this.maxStderrBytes - stderrBytes;
          if (remaining <= 0) {
            stderrTruncated = true;
            return;
          }
          const retained = bytes.length > remaining ? bytes.subarray(0, remaining) : bytes;
          stderr.push(retained);
          stderrBytes += retained.length;
          if (retained.length !== bytes.length) stderrTruncated = true;
        });
        child.once("error", () => {
          if (child?.pid) {
            requestStop(
              new ApplicationSkillToolRunError("E_SKILL_TOOL_RUNTIME_UNAVAILABLE", "Tool 进程出错"),
            );
            return;
          }
          finish(
            new ApplicationSkillToolRunError("E_SKILL_TOOL_RUNTIME_UNAVAILABLE", "Tool 无法启动"),
          );
        });
        child.once("close", (code) => {
          if (complete) return;
          closed = true;
          clearTimeout(timeout);
          this.persistStderr(callDirectory, Buffer.concat(stderr));
          finishClosed = (): void => {
            if (code !== 0) {
              finish(
                new ApplicationSkillToolRunError(
                  "E_SKILL_TOOL_EXIT_NONZERO",
                  "Tool 以非零状态退出",
                ),
              );
              return;
            }
            const parsed = this.parseOutput(
              Buffer.concat(stdout),
              outputSchema,
              tool.outputMode ?? "json-envelope",
            );
            if (parsed instanceof ApplicationSkillToolRunError) {
              finish(parsed);
              return;
            }
            let artifacts: ApplicationSkillArtifactHandleDto[];
            try {
              artifacts = parsed.artifacts.map((relativePath) =>
                this.artifactHandle(runId, artifactDirectory, relativePath),
              );
            } catch (error) {
              finish(
                error instanceof ApplicationSkillToolRunError
                  ? error
                  : new ApplicationSkillToolRunError(
                      "E_SKILL_TOOL_ARTIFACT_INVALID",
                      "Tool Artifact 无法安全读取",
                    ),
              );
              return;
            }
            const standardError = utf8(Buffer.concat(stderr));
            if (standardError === undefined) {
              finish(
                new ApplicationSkillToolRunError(
                  "E_SKILL_TOOL_PROTOCOL_INVALID",
                  "Tool stderr 不是 UTF-8 文本",
                ),
              );
              return;
            }
            finish(undefined, {
              runId,
              skillId: prepared.skillId,
              toolName: tool.name,
              ok: true,
              result: parsed.result,
              artifacts,
              stderr: standardError,
              stderrTruncated,
              durationMs: Date.now() - startedAt,
              backend: prepared.backend,
            });
          };
          if (stopping) checkSettlement();
          else {
            let settled = true;
            try {
              settled = !child || !this.processTree.settled || this.processTree.settled(child);
            } catch {
              settled = false;
            }
            // taskkill /T proves requested termination on Windows; a normal
            // successful child exit does not require a cancellation operation.
            if (!settled && this.platform !== "win32") beginTermination();
            else finishClosed();
          }
        });
        child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
          // Tools using args/none may exit before consuming stdin; close still owns the result.
          if (error.code !== "EPIPE") {
            requestStop(
              new ApplicationSkillToolRunError(
                "E_SKILL_TOOL_RUNTIME_UNAVAILABLE",
                "Tool 输入流不可用",
              ),
            );
          }
        });
        if (unavailableStreams)
          requestStop(
            new ApplicationSkillToolRunError(
              "E_SKILL_TOOL_RUNTIME_UNAVAILABLE",
              "Tool 标准流不可用",
            ),
          );
        else child.stdin!.end(envelope);
      } catch {
        if (child) {
          requestStop(new ApplicationSkillToolRunError("E_SKILL_TOOL_RUNTIME_UNAVAILABLE", "Tool 进程或标准流不可用"));
          return;
        }
        finish(
          new ApplicationSkillToolRunError("E_SKILL_TOOL_RUNTIME_UNAVAILABLE", "Tool 无法启动"),
        );
      }
    });

    return {
      runId,
      result,
      cancel: () => {
        requestStop("cancelled");
      },
    };
  }

  private ownershipKey(ownership: ApplicationSkillToolOwnership): string {
    return `${ownership.taskId}\u0000${ownership.runId}\u0000${ownership.callId}`;
  }

  private persistStderr(callDirectory: string, stderr: Buffer): void {
    try {
      fs.writeFileSync(path.join(callDirectory, "stderr.log"), stderr, { mode: 0o600 });
    } catch {
      // Keep the tool's stable result/error code independent from local diagnostic persistence failures.
    }
  }

  private parseOutput(
    stdout: Buffer,
    outputSchema: ApplicationSkillJsonSchema,
    mode: ApplicationSkillToolOutputMode,
  ): ParsedEnvelope | ApplicationSkillToolRunError {
    const text = utf8(stdout);
    if (text === undefined) {
      return new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_PROTOCOL_INVALID",
        "Tool stdout 不是 UTF-8 文本",
      );
    }
    let parsed: unknown;
    try {
      parsed = mode === "text" ? text : JSON.parse(text);
    } catch {
      return new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_PROTOCOL_INVALID",
        "Tool stdout 必须是单一 JSON 值",
      );
    }
    if (mode !== "json-envelope") {
      if (validateApplicationSkillValue(outputSchema, parsed).length > 0) {
        return new ApplicationSkillToolRunError(
          "E_SKILL_TOOL_OUTPUT_INVALID",
          "Tool 输出不符合声明的 Schema",
        );
      }
      return { ok: true, result: parsed, artifacts: [] };
    }
    if (
      !isRecord(parsed) ||
      parsed.ok !== true ||
      !("result" in parsed) ||
      !Array.isArray(parsed.artifacts)
    ) {
      return new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_PROTOCOL_INVALID",
        "Tool 输出 Envelope 无效",
      );
    }
    if (parsed.artifacts.some((artifact) => typeof artifact !== "string")) {
      return new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_PROTOCOL_INVALID",
        "Tool Artifact 列表无效",
      );
    }
    if (validateApplicationSkillValue(outputSchema, parsed.result).length > 0) {
      return new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_OUTPUT_INVALID",
        "Tool 输出不符合声明的 Schema",
      );
    }
    return { ok: true, result: parsed.result, artifacts: parsed.artifacts as string[] };
  }

  private artifactHandle(
    runId: string,
    artifactDirectory: string,
    relativePath: string,
  ): ApplicationSkillArtifactHandleDto {
    const safePath = safeRelativePath(relativePath);
    if (!safePath) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_ARTIFACT_INVALID",
        "Tool Artifact 路径无效",
      );
    }
    const root = fs.realpathSync(artifactDirectory);
    const target = path.resolve(root, ...safePath.split("/"));
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_ARTIFACT_INVALID",
        "Tool Artifact 路径越过任务边界",
      );
    }
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_ARTIFACT_INVALID",
        "Tool Artifact 必须是任务目录内的普通文件",
      );
    }
    const real = fs.realpathSync(target);
    if (!real.startsWith(`${root}${path.sep}`)) {
      throw new ApplicationSkillToolRunError(
        "E_SKILL_TOOL_ARTIFACT_INVALID",
        "Tool Artifact 符号链接路径逃逸",
      );
    }
    return {
      handle: `application-skill-artifact://${encodeURIComponent(runId)}/${encodeURIComponent(safePath)}`,
      path: safePath,
      bytes: stat.size,
    };
  }

  private writeAudit(record: {
    event: "started" | "completed" | "failed" | "cancelled";
    runId: string;
    skillId: string;
    rootId: string;
    toolName: string;
    backend: "trusted-local" | "container";
    capabilities?: ApplicationSkillCapability[];
    durationMs?: number;
    errorCode?: ApplicationSkillToolRunErrorCode;
    artifacts?: string[];
  }): void {
    fs.mkdirSync(path.dirname(this.auditFile), { recursive: true });
    fs.appendFileSync(
      this.auditFile,
      `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`,
      { mode: 0o600 },
    );
  }
}
