import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  APPLICATION_SKILL_CHANNELS,
  TypedError,
  type ApplicationSkillInvocationInput,
  type ApplicationSkillArtifactChunkDto,
  type ApplicationSkillInvocationResultDto,
  type ApplicationSkillCapability,
  type ApplicationSkillProviderListDto,
  type ApplicationSkillToolRunDto,
  type ApplicationSkillRunDto,
  type ApplicationSkillRunEventDto,
  type ImportApplicationSkillDto,
  type ImportedApplicationSkillDto,
  type InvokeApplicationSkillDto,
  type RunApplicationSkillToolDto,
  type SaveApplicationSkillProviderDto,
} from "@jira/shared-ipc";
import type { ApplicationSkillRuntimeService } from "./application-skill-runtime";
import type { ApplicationSkillToolRunner } from "./application-skill-tool-runner";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RUN_IDENTIFIER = /^skill-run-[a-f0-9-]{36}$/;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_BYTES = 1024 * 1024;
const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);

interface StoredRun {
  version: 1;
  requestHash: string;
  run: ApplicationSkillRunDto;
  events: ApplicationSkillRunEventDto[];
}

export interface ApplicationSkillExecutionOptions {
  directory: string;
  runtime: Pick<ApplicationSkillRuntimeService, "preparedExecution">;
  runner: Pick<ApplicationSkillToolRunner, "start">;
  importer: { import(input: ImportApplicationSkillDto): ImportedApplicationSkillDto };
  invoke(input: ApplicationSkillInvocationInput): Promise<ApplicationSkillInvocationResultDto>;
  maxConcurrent?: number;
  settlementTimeoutMs?: number;
  artifactsRoot?: string;
  invocationCapabilities?(skillId: string): readonly ApplicationSkillCapability[];
  providers?(): ApplicationSkillProviderListDto;
  selectProvider?(
    profileId?: string,
  ): { id: string; revision: number; configHash: string } | undefined;
  saveProvider?(
    input: SaveApplicationSkillProviderDto,
  ): Promise<ApplicationSkillProviderListDto["providers"][number]>;
  audit?(event: { action: string; runId: string; skillId: string; status: string }): void;
}

interface PendingRun {
  input: unknown;
  controller: AbortController;
  flight?: Promise<void>;
}

function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  throw new TypedError("E_VALIDATION", "input 必须是有限、可序列化的 JSON 值");
}

function jsonInput(value: unknown): { value: unknown; canonical: string } {
  try {
    const serialized = canonical(value);
    if (Buffer.byteLength(serialized, "utf8") > MAX_INPUT_BYTES) throw new Error("limit");
    return { value: JSON.parse(serialized), canonical: serialized };
  } catch (error) {
    if (error instanceof TypedError) throw error;
    throw new TypedError("E_VALIDATION", "input 无效、过深或超过大小限制");
  }
}

function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypedError("E_VALIDATION", "需要对象载荷");
  const payload = value as Record<string, unknown>;
  if (Object.keys(payload).some((key) => !fields.includes(key)))
    throw new TypedError("E_VALIDATION", "载荷包含未知字段");
  return payload;
}

function text(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  if (typeof value !== "string" || !value.trim() || value.length > 4096)
    throw new TypedError("E_VALIDATION", `${field} 无效`);
  return value.trim();
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function toolReceipt(tool: ApplicationSkillToolRunDto): ApplicationSkillToolRunDto {
  // Full tool output goes to the Agent. Durable invocation history keeps compact, host-confirmed receipts.
  const large = Buffer.byteLength(JSON.stringify(tool.result) ?? "null") > 64 * 1024;
  return {
    ...tool,
    result: large ? { truncated: true } : tool.result,
    stderr: "",
    stderrTruncated: tool.stderrTruncated || !!tool.stderr,
  };
}

/** One owner host accepts runs; callers may disconnect without owning the work. */
export class ApplicationSkillExecutionService {
  private readonly records = new Map<string, StoredRun>();
  private readonly commands = new Map<string, string>();
  private readonly pending = new Map<string, PendingRun>();
  private readonly maxConcurrent: number;
  private readonly settlementTimeoutMs: number;
  private running = 0;
  private closing = false;

  constructor(private readonly options: ApplicationSkillExecutionOptions) {
    this.maxConcurrent = options.maxConcurrent ?? 4;
    this.settlementTimeoutMs = options.settlementTimeoutMs ?? 5_000;
    if (!Number.isSafeInteger(this.settlementTimeoutMs) || this.settlementTimeoutMs < 1)
      throw new TypedError("E_VALIDATION", "Skill 终止结算期限无效");
    if (
      !Number.isInteger(this.maxConcurrent) ||
      this.maxConcurrent < 1 ||
      this.maxConcurrent > 32
    ) {
      throw new TypedError("E_VALIDATION", "Skill 并发限制无效");
    }
    fs.mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(options.directory).isSymbolicLink())
      throw new TypedError("E_PERMISSION", "Skill 运行目录不能是符号链接");
    this.restore();
  }

  import(input: ImportApplicationSkillDto): ImportedApplicationSkillDto {
    if (this.closing) throw new TypedError("E_CONFLICT", "Skill 宿主正在关闭");
    return this.options.importer.import(input);
  }

  invoke(input: InvokeApplicationSkillDto): ApplicationSkillRunDto {
    return this.accept("invoke", input);
  }

  runTool(input: RunApplicationSkillToolDto): ApplicationSkillRunDto {
    return this.accept("tool", input);
  }

  list(): ApplicationSkillRunDto[] {
    return [...this.records.values()]
      .map(({ run }) => {
        const summary = clone(run);
        delete summary.result;
        return summary;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 500);
  }

  providers(): ApplicationSkillProviderListDto {
    return clone(this.options.providers?.() ?? { providers: [] });
  }

  saveProvider(
    input: SaveApplicationSkillProviderDto,
  ): Promise<ApplicationSkillProviderListDto["providers"][number]> {
    if (this.closing) throw new TypedError("E_CONFLICT", "Skill 宿主正在关闭");
    if (!this.options.saveProvider)
      throw new TypedError("E_PERMISSION", "此宿主没有 Agent Profile 配置服务");
    return this.options.saveProvider(input);
  }

  get(id: string): ApplicationSkillRunDto {
    return clone(this.stored(id).run);
  }

  events(id: string, afterSequence = 0): ApplicationSkillRunEventDto[] {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0)
      throw new TypedError("E_VALIDATION", "事件游标无效");
    return clone(this.stored(id).events.filter((event) => event.sequence > afterSequence));
  }

  readArtifact(
    id: string,
    handle: string,
    offset = 0,
    length = 256 * 1024,
  ): ApplicationSkillArtifactChunkDto {
    const run = this.stored(id).run;
    if (
      !this.options.artifactsRoot ||
      typeof handle !== "string" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > 1024 * 1024
    ) {
      throw new TypedError("E_VALIDATION", "产物读取参数无效");
    }
    const result = run.result;
    const tools =
      result && "toolRuns" in result
        ? (result.toolRuns ?? [])
        : result && "artifacts" in result
          ? [result]
          : [];
    const owner = tools.find((tool) =>
      tool.artifacts.some((artifact) => artifact.handle === handle),
    );
    const artifact = owner?.artifacts.find((candidate) => candidate.handle === handle);
    if (!owner || !artifact || !/^[a-f0-9-]{36}$/.test(owner.runId))
      throw new TypedError("E_NOT_FOUND", "产物不属于此 Skill 运行");
    const segments = artifact.path.split("/");
    if (
      segments.some(
        (segment) =>
          !segment ||
          segment === "." ||
          segment === ".." ||
          segment.includes("\\") ||
          segment.includes("\0"),
      )
    )
      throw new TypedError("E_PERMISSION", "产物路径无效");
    if (fs.lstatSync(this.options.artifactsRoot).isSymbolicLink())
      throw new TypedError("E_PERMISSION", "产物目录不能是符号链接");
    const artifactsRoot = fs.realpathSync(this.options.artifactsRoot);
    const directory = path.join(artifactsRoot, run.id, owner.runId, "artifacts");
    const filename = path.join(directory, ...segments);
    let parent = artifactsRoot;
    for (const segment of [run.id, owner.runId, "artifacts", ...segments]) {
      parent = path.join(parent, segment);
      if (fs.lstatSync(parent).isSymbolicLink())
        throw new TypedError("E_PERMISSION", "产物路径不能是符号链接");
    }
    if (fs.realpathSync(filename) !== filename)
      throw new TypedError("E_PERMISSION", "产物路径越界");
    const before = fs.lstatSync(filename);
    const descriptor = fs.openSync(
      filename,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = fs.fstatSync(descriptor);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        stat.size !== artifact.bytes ||
        offset > stat.size ||
        fs.realpathSync(filename) !== filename
      )
        throw new TypedError("E_PERMISSION", "产物类型或大小已变化");
      const content = Buffer.alloc(Math.min(length, stat.size - offset));
      const bytes = fs.readSync(descriptor, content, 0, content.length, offset);
      if (bytes !== content.length) throw new TypedError("E_CONFLICT", "产物在读取时发生变化");
      return {
        path: artifact.path,
        totalBytes: stat.size,
        offset,
        bytes,
        encoding: "base64",
        content: content.toString("base64"),
        eof: offset + bytes === stat.size,
      };
    } finally {
      fs.closeSync(descriptor);
    }
  }

  async cancel(id: string): Promise<ApplicationSkillRunDto> {
    const stored = this.stored(id);
    if (TERMINAL.has(stored.run.status)) return this.get(id);
    const pending = this.pending.get(id);
    pending?.controller.abort();
    if (pending?.flight) {
      if (!(await this.awaitSettlement(pending.flight))) this.terminationUnconfirmed(stored);
    } else {
      try {
        this.transition(stored, "cancelled");
      } catch {
        this.persistenceFailure(stored);
      } finally {
        this.pending.delete(id);
      }
    }
    return this.get(id);
  }

  async close(): Promise<void> {
    this.closing = true;
    const flights: Promise<void>[] = [];
    for (const [id, pending] of this.pending) {
      const stored = this.stored(id);
      if (!TERMINAL.has(stored.run.status)) {
        try {
          this.transition(stored, "interrupted");
        } catch {
          this.persistenceFailure(stored);
        }
      }
      pending.controller.abort();
      if (pending.flight) flights.push(pending.flight);
    }
    if (!(await this.awaitSettlement(Promise.allSettled(flights)))) {
      for (const [id, pending] of this.pending)
        if (pending.flight) this.terminationUnconfirmed(this.stored(id));
    }
    this.pending.clear();
  }

  private async awaitSettlement(flight: Promise<unknown>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        flight.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), this.settlementTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private terminationUnconfirmed(stored: StoredRun): void {
    this.closing = true;
    stored.run.error = {
      code: "E_SKILL_TOOL_TERMINATION_UNCONFIRMED",
      message: "无法确认运行已终止；保留现有回执，禁止自动重放，请检查宿主诊断",
    };
    try {
      this.transition(stored, "interrupted");
    } catch {
      this.persistenceFailure(stored);
    }
  }

  private accept(
    kind: "invoke" | "tool",
    input: InvokeApplicationSkillDto | RunApplicationSkillToolDto,
  ): ApplicationSkillRunDto {
    if (this.closing) throw new TypedError("E_CONFLICT", "Skill 宿主正在关闭");
    if (!IDENTIFIER.test(input.commandId) || !input.skillId?.trim() || input.skillId.length > 4096)
      throw new TypedError("E_VALIDATION", "commandId 或 skillId 无效");
    const toolName = kind === "tool" ? (input as RunApplicationSkillToolDto).toolName : undefined;
    if (kind === "tool" && (typeof toolName !== "string" || !IDENTIFIER.test(toolName)))
      throw new TypedError("E_VALIDATION", "toolName 无效");
    const normalized = jsonInput(input.input);
    if (input.profileId !== undefined && (kind !== "invoke" || !IDENTIFIER.test(input.profileId)))
      throw new TypedError("E_VALIDATION", "Agent Profile 选择无效");
    const requestHash = createHash("sha256")
      .update(
        canonical({
          kind,
          skillId: input.skillId,
          toolName: toolName ?? null,
          profileId: input.profileId ?? null,
          input: normalized.value,
        }),
      )
      .digest("hex");
    const previous = this.commands.get(input.commandId);
    if (previous) {
      const stored = this.stored(previous);
      if (stored.requestHash !== requestHash)
        throw new TypedError("E_CONFLICT", "commandId 已用于不同的 Skill 请求");
      return this.get(previous);
    }
    if (this.pending.size >= 128) throw new TypedError("E_CONFLICT", "Skill 运行队列已满");
    const selectedProfile =
      kind === "invoke" ? this.options.selectProvider?.(input.profileId) : undefined;
    const now = new Date().toISOString();
    const run: ApplicationSkillRunDto = {
      id: `skill-run-${randomUUID()}`,
      commandId: input.commandId,
      skillId: input.skillId,
      kind,
      ...(toolName ? { toolName } : {}),
      status: "queued",
      createdAt: now,
      updatedAt: now,
      ...(selectedProfile
        ? {
            profileId: selectedProfile.id,
            profileRevision: selectedProfile.revision,
            profileConfigHash: selectedProfile.configHash,
          }
        : input.profileId
          ? { profileId: input.profileId }
          : {}),
    };
    const stored: StoredRun = {
      version: 1,
      requestHash,
      run,
      events: [{ sequence: 1, at: now, type: "queued" }],
    };
    this.write(stored);
    this.records.set(run.id, stored);
    this.commands.set(input.commandId, run.id);
    this.pending.set(run.id, { input: normalized.value, controller: new AbortController() });
    queueMicrotask(() => this.pump());
    return clone(run);
  }

  private pump(): void {
    if (this.closing) return;
    for (const [id, pending] of this.pending) {
      if (this.running >= this.maxConcurrent) break;
      const stored = this.stored(id);
      if (pending.flight || stored.run.status !== "queued") continue;
      this.running++;
      try {
        this.transition(stored, "running");
      } catch {
        this.running--;
        this.pending.delete(id);
        pending.controller.abort();
        this.persistenceFailure(stored);
        break;
      }
      pending.flight = this.execute(stored, pending)
        .catch(() => {
          this.persistenceFailure(stored);
        })
        .finally(() => {
          this.pending.delete(id);
          this.running--;
          this.pump();
        });
    }
  }

  private async execute(stored: StoredRun, pending: PendingRun): Promise<void> {
    const { run } = stored;
    try {
      if (pending.controller.signal.aborted) {
        this.transition(stored, "cancelled");
        return;
      }
      let result: ApplicationSkillRunDto["result"];
      if (run.kind === "tool") {
        const prepared = this.options.runtime.preparedExecution({
          skillId: run.skillId,
          ...(run.toolName ? { toolName: run.toolName } : {}),
        });
        const execution = this.options.runner.start(
          {
            taskId: run.id,
            skillId: run.skillId,
            toolName: run.toolName!,
            input: pending.input,
          },
          { taskId: run.id, runId: run.id, callId: "tool", token: randomUUID() },
          {
            agentAllowList: prepared.grantedCapabilities,
            taskGate: prepared.grantedCapabilities,
          },
        );
        const abort = () => execution.cancel();
        pending.controller.signal.addEventListener("abort", abort, { once: true });
        if (pending.controller.signal.aborted) abort();
        try {
          result = await execution.result;
        } finally {
          pending.controller.signal.removeEventListener("abort", abort);
        }
      } else {
        // The Agent receives no authority from its input; each tool still checks the current content-bound grant.
        result = await this.options.invoke({
          taskId: run.id,
          runId: run.id,
          skillId: run.skillId,
          input: pending.input,
          signal: pending.controller.signal,
          capabilities: this.options.invocationCapabilities?.(run.skillId) ?? [
            "python",
            "externalProcess",
          ],
          ...(run.profileId
            ? {
                profileId: run.profileId,
                profileRevision: run.profileRevision,
                profileConfigHash: run.profileConfigHash,
              }
            : {}),
          onToolResult: (tool) => {
            const previous =
              run.result && "toolRuns" in run.result ? (run.result.toolRuns ?? []) : [];
            const result = {
              response: "",
              toolRuns: [
                ...previous.filter((item) => item.runId !== tool.runId),
                toolReceipt(tool),
              ],
            };
            this.write({ ...stored, run: { ...run, result } });
            run.result = result;
          },
        });
        if (result && "toolRuns" in result)
          result = { ...result, toolRuns: result.toolRuns?.map(toolReceipt) };
      }
      if (TERMINAL.has(run.status)) return;
      if (pending.controller.signal.aborted) this.transition(stored, "cancelled");
      else {
        run.result = result;
        this.transition(stored, "completed");
      }
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "E_SKILL_TOOL_TERMINATION_UNCONFIRMED"
      ) {
        this.terminationUnconfirmed(stored);
        return;
      }
      if (TERMINAL.has(run.status)) return;
      if (pending.controller.signal.aborted) this.transition(stored, "cancelled");
      else {
        if (Buffer.byteLength(JSON.stringify(stored)) > MAX_RECORD_BYTES) {
          const receipts =
            run.result && "toolRuns" in run.result
              ? run.result.toolRuns?.map(toolReceipt)
              : undefined;
          if (receipts?.length) run.result = { response: "", toolRuns: receipts };
          else delete run.result;
        }
        const code =
          error &&
          typeof error === "object" &&
          "code" in error &&
          typeof error.code === "string" &&
          /^E_[A-Z0-9_]+$/.test(error.code)
            ? error.code
            : "E_SKILL_RUN_FAILED";
        run.error = {
          code,
          message: "Skill 执行失败，请检查工具声明、授权、运行环境或 Agent 配置",
        };
        this.transition(stored, "failed");
      }
    }
  }

  private transition(stored: StoredRun, status: ApplicationSkillRunDto["status"]): void {
    const at = new Date().toISOString();
    const next: StoredRun = {
      ...stored,
      run: { ...stored.run, status, updatedAt: at },
      events: [...stored.events, { sequence: stored.events.length + 1, at, type: status }],
    };
    this.write(next);
    Object.assign(stored.run, next.run);
    stored.events = next.events;
    try {
      this.options.audit?.({
        action: `applicationSkill.${status}`,
        runId: stored.run.id,
        skillId: stored.run.skillId,
        status,
      });
    } catch {
      /* An audit sink cannot silently replay an already-executed script. */
    }
  }

  private persistenceFailure(stored: StoredRun): void {
    this.closing = true;
    stored.run.status = "interrupted";
    stored.run.updatedAt = new Date().toISOString();
    stored.run.error = {
      code: "E_SKILL_PERSISTENCE_FAILED",
      message: "运行记录无法持久化；禁止自动重放，请检查存储后重启宿主",
    };
    if (stored.events.at(-1)?.type !== "interrupted")
      stored.events.push({
        sequence: stored.events.length + 1,
        at: stored.run.updatedAt,
        type: "interrupted",
      });
    // Disk may still be unavailable. Memory and restart recovery both retain an unknown/interrupted outcome.
    try {
      this.write(stored);
    } catch {
      /* No new work is admitted after this failure. */
    }
  }

  private stored(id: string): StoredRun {
    if (!RUN_IDENTIFIER.test(id)) throw new TypedError("E_VALIDATION", "Skill Run ID 无效");
    const stored = this.records.get(id);
    if (!stored) throw new TypedError("E_NOT_FOUND", "Skill 运行不存在");
    return stored;
  }

  private write(stored: StoredRun): void {
    const content = JSON.stringify(stored);
    if (Buffer.byteLength(content) > MAX_RECORD_BYTES)
      throw new TypedError("E_VALIDATION", "Skill 运行结果超过持久化大小限制");
    const target = path.join(this.options.directory, `${stored.run.id}.json`);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  private restore(): void {
    for (const file of fs.readdirSync(this.options.directory).sort()) {
      if (!file.endsWith(".json")) continue;
      const filename = path.join(this.options.directory, file);
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RECORD_BYTES)
        throw new TypedError("E_VALIDATION", "Skill 运行记录类型或大小无效");
      let stored: StoredRun;
      try {
        stored = JSON.parse(fs.readFileSync(filename, "utf8")) as StoredRun;
      } catch {
        throw new TypedError("E_VALIDATION", "Skill 运行记录损坏，禁止忽略后重复执行");
      }
      if (
        stored.version !== 1 ||
        !stored.run ||
        !RUN_IDENTIFIER.test(stored.run.id) ||
        file !== `${stored.run.id}.json` ||
        !IDENTIFIER.test(stored.run.commandId) ||
        !/^[a-f0-9]{64}$/.test(stored.requestHash) ||
        !Array.isArray(stored.events) ||
        this.commands.has(stored.run.commandId) ||
        (!TERMINAL.has(stored.run.status) && !["queued", "running"].includes(stored.run.status))
      ) {
        throw new TypedError("E_VALIDATION", "Skill 运行记录无效或命令身份冲突");
      }
      this.records.set(stored.run.id, stored);
      this.commands.set(stored.run.commandId, stored.run.id);
      if (!TERMINAL.has(stored.run.status)) this.transition(stored, "interrupted");
    }
  }
}

export interface SkillExecutionIpcPort {
  handle(channel: string, listener: (event: unknown, payload: unknown) => unknown): void;
}

export function registerApplicationSkillExecutionHandlers(
  port: SkillExecutionIpcPort,
  service: ApplicationSkillExecutionService,
): void {
  const channels = APPLICATION_SKILL_CHANNELS;
  port.handle(channels.import, (_event, payload) => {
    const value = record(payload, ["path", "name"]);
    return service.import({
      path: text(value, "path"),
      ...(value.name === undefined ? {} : { name: text(value, "name") }),
    });
  });
  for (const kind of ["invoke", "runTool"] as const) {
    port.handle(channels[kind], (_event, payload) => {
      const value = record(payload, [
        "skillId",
        "input",
        "commandId",
        ...(kind === "runTool" ? ["toolName"] : ["profileId"]),
      ]);
      if (!("input" in value)) throw new TypedError("E_VALIDATION", "缺少 input");
      const input = {
        skillId: text(value, "skillId"),
        commandId: text(value, "commandId"),
        input: value.input,
        ...(value.profileId === undefined ? {} : { profileId: text(value, "profileId") }),
      };
      return kind === "invoke"
        ? service.invoke(input)
        : service.runTool({ ...input, toolName: text(value, "toolName") });
    });
  }
  port.handle(channels.listRuns, (_event, payload) => {
    record(payload ?? {}, []);
    return { runs: service.list() };
  });
  port.handle(channels.listProviders, (_event, payload) => {
    record(payload ?? {}, []);
    return service.providers();
  });
  port.handle(channels.saveProvider, (_event, payload) => {
    const value = record(payload, [
      "id",
      "name",
      "runtime",
      "enabled",
      "model",
      "endpoint",
      "credentialRef",
      "apiKey",
    ]);
    const runtime = text(value, "runtime");
    if (!["codex-sdk", "claude-agent-sdk"].includes(runtime) || typeof value.enabled !== "boolean")
      throw new TypedError("E_VALIDATION", "Agent Profile Runtime 或启用状态无效");
    return service.saveProvider({
      id: text(value, "id"),
      name: text(value, "name"),
      runtime: runtime as SaveApplicationSkillProviderDto["runtime"],
      enabled: value.enabled,
      ...Object.fromEntries(
        ["model", "endpoint", "credentialRef", "apiKey"]
          .filter((field) => value[field] !== undefined)
          .map((field) => [field, text(value, field)]),
      ),
    });
  });
  port.handle(channels.getRun, (_event, payload) =>
    service.get(text(record(payload, ["id"]), "id")),
  );
  port.handle(channels.cancelRun, (_event, payload) =>
    service.cancel(text(record(payload, ["id"]), "id")),
  );
  port.handle(channels.runEvents, (_event, payload) => {
    const value = record(payload, ["id", "afterSequence"]);
    if (value.afterSequence !== undefined && typeof value.afterSequence !== "number")
      throw new TypedError("E_VALIDATION", "事件游标无效");
    return { events: service.events(text(value, "id"), value.afterSequence as number | undefined) };
  });
  port.handle(channels.readArtifact, (_event, payload) => {
    const value = record(payload, ["id", "handle", "offset", "length"]);
    for (const field of ["offset", "length"])
      if (value[field] !== undefined && typeof value[field] !== "number")
        throw new TypedError("E_VALIDATION", "产物分页参数无效");
    return service.readArtifact(
      text(value, "id"),
      text(value, "handle"),
      value.offset as number | undefined,
      value.length as number | undefined,
    );
  });
}
