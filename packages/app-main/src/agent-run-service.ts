import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import Ajv from "ajv";
import { agentPublicValue as publicValue } from "./agent-public-value";
import { TypedError, type AgentRequest, type AgentRun, type AgentRunEvent, type AgentInteraction,
  type AgentInputReply, type AgentProfileBinding, type AgentArtifactRef,
  type AgentCapabilityCommand, type CapabilityIntent, type ExecutionReceipt } from "@jira/shared-ipc";
import { AgentCapabilityJournal, type AgentCapabilityHandler, type AgentCapabilityAuthorization } from "./agent-capability-journal";

/** Constructed by trusted adapters, never deserialized from request input. */
export interface AgentActor { id: string; capabilities: readonly string[]; human: boolean }
export interface ManagedRunCommand {
  commandId: string; expectedRevision: number; operation: "answer" | "permit" | "cancel";
  decision?: { requestId: string; revision: number; intentHash: string; value: boolean };
}
export interface AgentAuthority { profile: AgentProfileBinding; capabilities: readonly string[] }
export interface AgentInteractionRequest {
  kind: "input" | "permission";
  prompt: string;
  schema: Record<string, unknown>;
  intentHash?: string;
  humanOnly?: boolean;
  ttlMs?: number;
}
export interface AgentAdapterContext {
  agentRunId: string;
  signal: AbortSignal;
  capabilities: readonly string[];
  /** A trusted adapter may emit declared public stage names only, never free-form input. */
  progress(stage: string): void;
  requestInput(request: AgentInteractionRequest): Promise<unknown>;
  delegate(requests: AgentRequest[], failurePolicy: "all" | "settled"): Promise<unknown[]>;
  artifact(type: string, content: unknown): AgentArtifactRef;
  executeCapability(command: AgentCapabilityCommand): Promise<ExecutionReceipt>;
}
/** Host registration approves executable code; importing a definition cannot register an adapter. */
export interface AgentAdapter {
  id: string;
  version: string;
  /** Host definition policy; a request cannot override it. */
  parallelizable?: boolean;
  /** Business-managed definitions are not startable via public AgentPort or delegation. */
  managedOnly?: boolean;
  progressStages?: readonly string[];
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  capabilities: { cancel: boolean; input: boolean; permission: boolean; resume: boolean; steer: boolean };
  execute(request: AgentRequest, context: AgentAdapterContext): Promise<unknown>;
}
export interface AgentRunServiceOptions {
  file: string;
  adapters: AgentAdapter[];
  authorize(request: AgentRequest, actor: AgentActor): AgentAuthority;
  maxConcurrent?: number;
  cancelGraceMs?: number;
  capabilityHandlers?: AgentCapabilityHandler[];
  authorizeCapability?(intent: CapabilityIntent, run: AgentRun, actor: AgentActor): AgentCapabilityAuthorization;
  /** Host-owned read-only projection. Request correlation alone never grants this association. */
  businessReceipts?(binding: { agentRunId: string; businessRunId: string; attempt: number }): NonNullable<AgentRun["receipts"]>;
}
interface Stored { owner: string; rootId: string; depth: number; hash: string; request: AgentRequest; run: AgentRun }
interface Flight { controller: AbortController; done: Promise<void>; occupying: boolean; timeout?: ReturnType<typeof setTimeout> }
const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
const ajv = new Ajv({ strict: false, allErrors: true });
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/;
function fail(code: "E_VALIDATION" | "E_PERMISSION" | "E_CONFLICT" | "E_NOT_FOUND", message: string): never {
  throw new TypedError(code, message);
}
function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return fail("E_VALIDATION", "Agent input must be finite JSON");
}
function json<T>(value: T): T { return JSON.parse(canonical(value)) as T; }
function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function bounded(value: unknown, max = 256 * 1024): void {
  if (Buffer.byteLength(canonical(value)) > max) fail("E_VALIDATION", "Agent payload exceeds its byte budget");
}
function fields(value: unknown, allowed: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))) fail("E_VALIDATION", "Unknown Agent protocol field");
}
function validateRequest(request: AgentRequest): void {
  if (!request || typeof request !== "object" || Array.isArray(request)) fail("E_VALIDATION", "Agent request required");
  const allowed = ["schemaVersion", "commandId", "goal", "definition", "profile", "inputSchemaVersion", "outputSchemaVersion", "input", "budget", "correlation", "authorizationRef"];
  if (Object.keys(request).some((key) => !allowed.includes(key)) || request.schemaVersion !== 1 ||
      !identifier.test(request.commandId) || typeof request.goal !== "string" || !request.goal.trim() || request.goal.length > 8192 ||
      !request.definition || !identifier.test(request.definition.id) || !identifier.test(request.definition.version) ||
      !request.profile || !identifier.test(request.profile.id) || !Number.isSafeInteger(request.profile.revision) || request.profile.revision < 1 ||
      typeof request.profile.configHash !== "string" || !request.profile.configHash || request.profile.configHash.length > 256 ||
      request.inputSchemaVersion !== 1 || request.outputSchemaVersion !== 1) fail("E_VALIDATION", "Unsupported Agent request/version/identity");
  const budget = request.budget;
  fields(request.definition, ["id", "version"]);
  fields(request.profile, ["id", "revision", "configHash"]);
  fields(budget, ["maxCalls", "maxDepth", "maxParallel", "timeoutMs"]);
  if (request.correlation) fields(request.correlation, ["businessRunId", "stepId"]);
  if (request.authorizationRef !== undefined && !identifier.test(request.authorizationRef))
    fail("E_VALIDATION", "Invalid authorization reference");
  if (!budget || !Number.isSafeInteger(budget.maxCalls) || budget.maxCalls < 1 || budget.maxCalls > 128 ||
      !Number.isSafeInteger(budget.maxDepth) || budget.maxDepth < 0 || budget.maxDepth > 8 ||
      !Number.isSafeInteger(budget.maxParallel) || budget.maxParallel < 1 || budget.maxParallel > 8 ||
      !Number.isSafeInteger(budget.timeoutMs) || budget.timeoutMs < 1 || budget.timeoutMs > 3_600_000)
    fail("E_VALIDATION", "Invalid Agent budget");
  if (request.correlation && (!identifier.test(request.correlation.businessRunId) || !identifier.test(request.correlation.stepId)))
    fail("E_VALIDATION", "Invalid business correlation");
  bounded(request);
}

/** One authoritative store. Reading/replaying never invokes a model or a tool. */
export class AgentRunService {
  private readonly db: DatabaseSync;
  private readonly capabilities: AgentCapabilityJournal;
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly flights = new Map<string, Flight>();
  private readonly waiters = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  private closing = false;
  private closed = false;
  private closeFlight?: Promise<void>;
  private active = 0;
  private pumping = false;
  private readonly maxConcurrent: number;
  constructor(private readonly options: AgentRunServiceOptions) {
    this.maxConcurrent = options.maxConcurrent ?? 4;
    if (!Number.isInteger(this.maxConcurrent) || this.maxConcurrent < 1 || this.maxConcurrent > 32)
      fail("E_VALIDATION", "Invalid Agent concurrency");
    fs.mkdirSync(path.dirname(options.file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(options.file) && fs.lstatSync(options.file).isSymbolicLink()) fail("E_PERMISSION", "Agent store symlink denied");
    this.db = new DatabaseSync(options.file);
    fs.chmodSync(options.file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS agent_run (id TEXT PRIMARY KEY, owner TEXT NOT NULL, command_id TEXT NOT NULL,
        root_id TEXT NOT NULL, depth INTEGER NOT NULL, hash TEXT NOT NULL, request TEXT NOT NULL, snapshot TEXT NOT NULL,
        UNIQUE(owner, command_id));
      CREATE INDEX IF NOT EXISTS agent_managed_business_lookup ON agent_run
        (owner,json_extract(request,'$.definition.id'),json_extract(request,'$.definition.version'),json_extract(request,'$.correlation.businessRunId'));
      CREATE TABLE IF NOT EXISTS agent_event (run_id TEXT NOT NULL, sequence INTEGER NOT NULL, event TEXT NOT NULL,
        PRIMARY KEY(run_id, sequence));
      CREATE TABLE IF NOT EXISTS agent_managed_receipt (owner TEXT NOT NULL, command_id TEXT NOT NULL, hash TEXT NOT NULL,
        accepted_revision INTEGER NOT NULL, PRIMARY KEY(owner,command_id));
      CREATE TABLE IF NOT EXISTS agent_interaction (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, snapshot TEXT NOT NULL,
        response TEXT, command_id TEXT, response_hash TEXT);
      CREATE INDEX IF NOT EXISTS agent_interaction_by_run ON agent_interaction(run_id);
      CREATE TABLE IF NOT EXISTS agent_artifact (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, ref TEXT NOT NULL, content TEXT NOT NULL);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS agent_business_binding
      (run_id TEXT PRIMARY KEY, business_run_id TEXT NOT NULL, attempt INTEGER NOT NULL);`);
    this.capabilities = new AgentCapabilityJournal({ file: options.file, handlers: options.capabilityHandlers ?? [] });
    for (const adapter of options.adapters) this.registerAdapter(adapter);
    for (const stored of this.all()) {
      if (!terminal.has(stored.run.status)) this.change(stored, "interrupted", {
        code: "E_AGENT_HOST_RESTARTED", message: "Host restarted; previous execution is not replayed. Reconcile effects before a new invocation.",
      });
    }
    for (const row of this.db.prepare("SELECT snapshot FROM agent_interaction").all() as Array<{ snapshot: string }>) {
      const interaction = JSON.parse(row.snapshot) as AgentInteraction;
      if (interaction.state === "pending") { interaction.state = "invalidated"; this.saveInteraction(interaction); }
    }
  }
  registerAdapter(adapter: AgentAdapter): void {
    const key = `${adapter.id}@${adapter.version}`;
    if (this.adapters.get(key) === adapter) return;
    if (!identifier.test(adapter.id) || !identifier.test(adapter.version) || this.adapters.has(key) || !adapter.capabilities.cancel)
      fail("E_VALIDATION", "Duplicate/invalid adapter or missing cancellation contract");
    if (adapter.capabilities.resume || adapter.capabilities.steer)
      fail("E_VALIDATION", "This AgentPort does not implement resume/steer; capability cannot be advertised");
    if ((adapter.progressStages?.length ?? 0) > 64 || adapter.progressStages?.some((stage) => !/^[a-z][a-z0-9.-]{0,63}$/.test(stage)))
      fail("E_VALIDATION", "Invalid public progress stage");
    ajv.compile(adapter.inputSchema); ajv.compile(adapter.outputSchema);
    this.adapters.set(key, adapter);
  }
  catalog(): unknown[] { return [...this.adapters.values()].filter((adapter) => !adapter.managedOnly).map(({ id, version, parallelizable, capabilities, inputSchema, outputSchema }) =>
    json({ id, version, parallelizable: parallelizable !== false, capabilities, inputSchema, outputSchema, inputSchemaVersion: 1, outputSchemaVersion: 1 })); }
  start(request: AgentRequest, actor: AgentActor): AgentRun { return this.accept(request, actor); }
  /** Only a host business service, never a public handler, may create a managed run. */
  startManaged(request: AgentRequest, actor: AgentActor): AgentRun { return this.accept(request, actor, undefined, true); }
  private accept(request: AgentRequest, actor: AgentActor, parent?: Stored, managed = false): AgentRun {
    if (this.closing) fail("E_CONFLICT", "Agent owner is closing");
    if (!actor.capabilities.includes("control")) fail("E_PERMISSION", "Agent start requires control authority");
    validateRequest(request);
    request = json(request);
    const adapter = this.adapters.get(`${request.definition.id}@${request.definition.version}`);
    if ((adapter?.managedOnly === true) !== managed)
      fail("E_PERMISSION", "Use the owning business operation for managed Agent definitions");
    if (managed && this.db.prepare("SELECT 1 FROM agent_managed_receipt WHERE owner=? AND command_id=?").get(actor.id,request.commandId))
      fail("E_CONFLICT", "Command identity already used for a different managed operation");
    const hash = digest(request);
    const existing = this.db.prepare("SELECT id FROM agent_run WHERE owner=? AND command_id=?").get(actor.id, request.commandId) as { id: string } | undefined;
    if (existing) {
      const stored = this.read(existing.id, actor);
      if (stored.hash !== hash || stored.run.parentRunId !== parent?.run.agentRunId) fail("E_CONFLICT", "Command identity reused with different content/parent");
      return json(stored.run);
    }
    if (!adapter) fail("E_VALIDATION", "Agent definition/runtime adapter version is not host registered");
    const validate = ajv.compile(adapter.inputSchema);
    if (!validate(request.input)) fail("E_VALIDATION", `Agent input schema: ${ajv.errorsText(validate.errors)}`);
    const authority = this.options.authorize(request, actor);
    if (digest(authority.profile) !== digest(request.profile)) fail("E_CONFLICT", "Provider/Profile identity changed");
    let capabilities = [...new Set(authority.capabilities)];
    if (parent) {
      const budget = parent.run.budget;
      if (parent.depth >= budget.maxDepth || terminal.has(parent.run.status) || parent.run.status === "cancelling") fail("E_PERMISSION", "Parent depth/state prevents delegation");
      for (const key of ["maxCalls", "maxDepth", "maxParallel", "timeoutMs"] as const)
        if (request.budget[key] > budget[key]) fail("E_PERMISSION", "Child budget may only narrow");
      if (digest(request.profile) !== digest(parent.run.profile)) fail("E_PERMISSION", "Child cannot replace parent's Provider/Profile");
      capabilities = capabilities.filter((capability) => parent.run.capabilities.includes(capability));
      let ancestor: Stored | undefined = parent;
      while (ancestor) {
        const descendants = this.all();
        const subtree = new Set([ancestor.run.agentRunId]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const descendant of descendants) if (descendant.run.parentRunId && subtree.has(descendant.run.parentRunId) &&
              !subtree.has(descendant.run.agentRunId)) { subtree.add(descendant.run.agentRunId); changed = true; }
        }
        if (subtree.size >= ancestor.run.budget.maxCalls) fail("E_PERMISSION", "Ancestor Agent call budget exhausted");
        if (parent.depth + 1 - ancestor.depth > ancestor.run.budget.maxDepth) fail("E_PERMISSION", "Ancestor Agent depth budget exhausted");
        if (ancestor.request.definition.id === request.definition.id && digest(ancestor.request.input) === digest(request.input) && ancestor.request.goal === request.goal)
          fail("E_PERMISSION", "Agent delegation cycle");
        ancestor = ancestor.run.parentRunId ? this.read(ancestor.run.parentRunId, actor) : undefined;
      }
      const count = this.db.prepare("SELECT count(*) AS total FROM agent_run WHERE root_id=?").get(parent.rootId) as { total: number };
      const root = this.read(parent.rootId, actor);
      if (count.total >= root.run.budget.maxCalls) fail("E_PERMISSION", "Root Agent call budget exhausted");
    }
    const agentRunId = `agent-run-${randomUUID()}`;
    const now = new Date().toISOString();
    const run: AgentRun = { schemaVersion: 1, agentRunId, commandId: request.commandId, definition: request.definition,
      profile: request.profile, status: "queued", revision: 1, createdAt: now, updatedAt: now,
      capabilities, budget: request.budget, artifacts: [], limitations: ["No AgentPort resume or steer; interrupted runs are never automatically replayed."],
      ...(parent ? { parentRunId: parent.run.agentRunId } : {}), ...(request.correlation ? { correlation: request.correlation } : {}) };
    const stored: Stored = { owner: actor.id, rootId: parent?.rootId ?? agentRunId, depth: parent ? parent.depth + 1 : 0, hash, request, run };
    this.transaction(() => {
      this.db.prepare("INSERT INTO agent_run VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(agentRunId, actor.id, request.commandId,
        stored.rootId, stored.depth, hash, canonical(request), canonical(run));
      this.append(stored, "accepted");
    });
    queueMicrotask(() => this.pump());
    return json(run);
  }
  get(id: string, actor: AgentActor): AgentRun {
    const run = json(this.read(id, actor).run);
    const receipts: NonNullable<AgentRun["receipts"]> = this.capabilities.list(id);
    const binding = this.db.prepare("SELECT business_run_id, attempt FROM agent_business_binding WHERE run_id=?")
      .get(id) as { business_run_id: string; attempt: number } | undefined;
    if (binding && this.options.businessReceipts) receipts.push(...this.options.businessReceipts({ agentRunId: id,
      businessRunId: binding.business_run_id, attempt: binding.attempt }));
    if (receipts.length) run.receipts = receipts;
    return run;
  }
  /** Host-only compatibility seam; deliberately absent from IPC, adapters and model context. */
  bindBusinessRun(id: string, binding: { businessRunId: string; attempt: number }, actor: AgentActor): void {
    const stored = this.read(id, actor);
    if (!actor.capabilities.includes("control")) fail("E_PERMISSION", "Business binding requires host control authority");
    if (!identifier.test(binding.businessRunId) || !Number.isSafeInteger(binding.attempt) || binding.attempt < 0 ||
        stored.request.correlation?.businessRunId !== binding.businessRunId)
      fail("E_VALIDATION", "Business binding must match the accepted run correlation and effect attempt");
    const previous = this.db.prepare("SELECT business_run_id, attempt FROM agent_business_binding WHERE run_id=?")
      .get(id) as { business_run_id: string; attempt: number } | undefined;
    if (previous) {
      if (previous.business_run_id !== binding.businessRunId || previous.attempt !== binding.attempt)
        fail("E_CONFLICT", "Business binding cannot change after admission");
      return;
    }
    if (stored.run.status !== "queued") fail("E_CONFLICT", "Business binding must precede execution");
    this.db.prepare("INSERT INTO agent_business_binding VALUES (?, ?, ?)").run(id, binding.businessRunId, binding.attempt);
  }
  list(actor: AgentActor): AgentRun[] {
    if (!actor.capabilities.includes("read")) fail("E_PERMISSION", "Agent read requires read authority");
    return this.all().filter((stored) => stored.owner === actor.id).slice(-500).reverse().map((stored) => json(stored.run));
  }
  /** Narrow host-side lookup. Scope by the trusted subject and fixed definition before paging. */
  managedBusinessRuns(definition: { id: string; version: string }, actor: AgentActor, filter: { businessRunId?: string; inputFieldEquals?: readonly [string,string] } = {}):
    Array<{ run: AgentRun; input: unknown; highWatermark: number }> {
    if (!actor.capabilities.includes("read")) fail("E_PERMISSION", "Agent read requires read authority");
    if (!this.adapters.get(`${definition.id}@${definition.version}`)?.managedOnly) fail("E_PERMISSION", "Business projection requires a managed definition");
    const conditions = ["owner=?", "json_extract(request,'$.definition.id')=?", "json_extract(request,'$.definition.version')=?"];
    const args = [actor.id, definition.id, definition.version];
    if (filter.businessRunId !== undefined) { conditions.push("json_extract(request,'$.correlation.businessRunId')=?"); args.push(filter.businessRunId); }
    if (filter.inputFieldEquals) {
      const [field,value] = filter.inputFieldEquals;
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,64}$/.test(field)) fail("E_VALIDATION", "Invalid business search field");
      conditions.push("json_extract(request,?)=?"); args.push(`$.input.${field}`, value);
    }
    const rows = this.db.prepare(`SELECT snapshot, json_extract(request,'$.input') AS input,
      (SELECT coalesce(max(sequence),0) FROM agent_event WHERE run_id=agent_run.id) AS high
      FROM agent_run WHERE ${conditions.join(" AND ")} ORDER BY rowid DESC LIMIT ${filter.businessRunId ? 1 : 100}`).all(...args) as
      Array<{ snapshot: string; input: string; high: number }>;
    return rows.map((row) => ({ run: JSON.parse(row.snapshot), input: JSON.parse(row.input), highWatermark: row.high }));
  }
  events(id: string, cursor: number, actor: AgentActor): { events: AgentRunEvent[]; nextCursor: number } {
    this.read(id, actor);
    if (!Number.isSafeInteger(cursor) || cursor < 0) fail("E_VALIDATION", "Invalid Agent event cursor");
    const events = (this.db.prepare("SELECT event FROM agent_event WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT 100")
      .all(id, cursor) as Array<{ event: string }>).map((row) => JSON.parse(row.event) as AgentRunEvent);
    return { events, nextCursor: events.at(-1)?.sequence ?? cursor };
  }
  interactions(actor: AgentActor): AgentInteraction[] {
    if (!actor.capabilities.includes("read")) fail("E_PERMISSION", "Interaction read requires read authority");
    const own = new Set(this.all().filter((stored) => stored.owner === actor.id && !this.isManaged(stored)).map((stored) => stored.run.agentRunId));
    return (this.db.prepare("SELECT snapshot FROM agent_interaction").all() as Array<{ snapshot: string }>)
      .map((row) => JSON.parse(row.snapshot) as AgentInteraction).filter((interaction) => own.has(interaction.agentRunId))
      .map((interaction) => { if (interaction.state === "pending" && Date.parse(interaction.expiresAt) <= Date.now()) {
        interaction.state = "expired"; this.saveInteraction(interaction); this.waiters.get(interaction.id)?.reject(new Error("E_AGENT_INPUT_EXPIRED"));
      } return interaction; }).filter((interaction) => interaction.state === "pending").slice(-500);
  }
  /** Managed pending records are obtained by their verified business owner, not via the generic action panel. */
  managedPending(id: string, actor: AgentActor): AgentInteraction | undefined {
    const stored = this.read(id, actor);
    if (!this.isManaged(stored)) fail("E_PERMISSION", "Managed run required");
    if (!["needs_input","needs_permission"].includes(stored.run.status)) return undefined;
    const row = this.db.prepare("SELECT snapshot FROM agent_interaction WHERE run_id=? AND json_extract(snapshot,'$.state')='pending' ORDER BY rowid DESC LIMIT 1").get(id) as {snapshot:string} | undefined;
    if (!row) return undefined;
    const pending = JSON.parse(row.snapshot) as AgentInteraction;
    return Date.parse(pending.expiresAt) > Date.now() ? pending : undefined;
  }
  private isManaged(stored: Stored): boolean {
    return this.adapters.get(`${stored.run.definition.id}@${stored.run.definition.version}`)?.managedOnly === true;
  }
  private commandHash(id: string, command: ManagedRunCommand): string { return digest({id, command}); }
  private receipt(stored: Stored, command: ManagedRunCommand): void {
    this.db.prepare("INSERT INTO agent_managed_receipt VALUES (?,?,?,?)").run(stored.owner, command.commandId,
      this.commandHash(stored.run.agentRunId, command), stored.run.revision);
  }
  /** Synchronous check; repeated after any await, including native confirmation. Replays cannot re-open an interaction. */
  checkManagedCommand(id: string, command: ManagedRunCommand, actor: AgentActor): {accepted?:number; pending?: AgentInteraction} {
    const stored = this.read(id, actor);
    const grant = command.operation === "permit" ? "approve" : "control";
    if (!this.isManaged(stored) || !actor.capabilities.includes(grant)) fail("E_PERMISSION", "Managed command lacks authority");
    if (typeof command.commandId !== "string" || !identifier.test(command.commandId) || !Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 1)
      fail("E_VALIDATION", "Invalid managed command identity/revision");
    if (this.db.prepare("SELECT 1 FROM agent_run WHERE owner=? AND command_id=?").get(actor.id,command.commandId))
      fail("E_CONFLICT", "Command identity already used for a different managed operation");
    const row = this.db.prepare("SELECT hash, accepted_revision AS revision FROM agent_managed_receipt WHERE owner=? AND command_id=?")
      .get(actor.id,command.commandId) as {hash:string;revision:number} | undefined;
    if (row) {
      if (row.hash !== this.commandHash(id, command)) fail("E_CONFLICT", "Command identity reused with different content");
      return {accepted:row.revision};
    }
    if (stored.run.revision !== command.expectedRevision || terminal.has(stored.run.status) || stored.run.status === "cancelling")
      fail("E_CONFLICT", "Stale revision or inactive managed run");
    if (command.operation === "cancel") return {};
    const pending = this.managedPending(id, actor), d = command.decision;
    if (!d || typeof d.value !== "boolean" || !pending || pending.id !== d.requestId || pending.revision !== d.revision ||
        pending.intentHash !== d.intentHash || pending.kind !== (command.operation === "answer" ? "input" : "permission"))
      fail("E_CONFLICT", "Pending interaction no longer matches the requested decision");
    const authority = this.options.authorize(stored.request,actor);
    if (digest(authority.profile) !== digest(stored.run.profile) || stored.run.capabilities.some(cap => !authority.capabilities.includes(cap)))
      fail("E_PERMISSION", "Agent authority/Profile changed while waiting for a decision");
    return {pending};
  }
  resolveManaged(id: string, command: ManagedRunCommand, actor: AgentActor): number {
    const check = this.checkManagedCommand(id,command,actor);
    if (check.accepted !== undefined) return check.accepted;
    if (!check.pending || !command.decision) fail("E_VALIDATION", "Managed response requires a pending decision");
    const d = command.decision;
    this.resolveInput({commandId:command.commandId,agentRunId:id,requestId:d.requestId,revision:d.revision,value:d.value},
      actor, (stored) => this.receipt(stored,command));
    return command.expectedRevision + 1;
  }
  async cancelManaged(id: string, command: ManagedRunCommand, actor: AgentActor): Promise<number> {
    if (command.operation !== "cancel") fail("E_VALIDATION", "Managed cancellation command required");
    const check = this.checkManagedCommand(id,command,actor);
    if (check.accepted !== undefined) return check.accepted;
    const stored = this.read(id,actor);
    this.transaction(() => { this.change(stored,"cancelling"); this.receipt(stored,command); });
    await this.cancelInternal(id,actor);
    return stored.run.revision;
  }
  provideInput(reply: AgentInputReply, actor: AgentActor): AgentInteraction {
    fields(reply, ["commandId", "agentRunId", "requestId", "revision", "value"]);
    const stored = this.read(reply.agentRunId, actor);
    if (this.isManaged(stored)) fail("E_PERMISSION", "Managed run decisions require the owning business operation");
    return this.resolveInput(reply,actor);
  }
  private resolveInput(reply: AgentInputReply, actor: AgentActor, consumed?: (stored:Stored) => void): AgentInteraction {
    fields(reply, ["commandId", "agentRunId", "requestId", "revision", "value"]);
    if (!Number.isSafeInteger(reply.revision) || reply.revision < 1 || !identifier.test(reply.requestId))
      fail("E_VALIDATION", "Invalid input request identity");
    const stored = this.read(reply.agentRunId, actor);
    if (!identifier.test(reply.commandId)) fail("E_VALIDATION", "Invalid input command identity");
    const row = this.db.prepare("SELECT * FROM agent_interaction WHERE id=? AND run_id=?").get(reply.requestId, reply.agentRunId) as
      { snapshot: string; command_id: string | null; response_hash: string | null } | undefined;
    if (!row) fail("E_NOT_FOUND", "Agent input request not found");
    const interaction = JSON.parse(row.snapshot) as AgentInteraction;
    const needed = interaction.kind === "permission" ? "approve" : "control";
    if (!actor.capabilities.includes(needed) || (interaction.humanOnly && !actor.human)) fail("E_PERMISSION", "Input responder lacks required authority/human attestation");
    if (interaction.revision !== reply.revision) fail("E_CONFLICT", "Stale input revision");
    const hash = digest(reply);
    if (row.command_id === reply.commandId && row.response_hash === hash) return interaction;
    if (interaction.state !== "pending" || terminal.has(stored.run.status) || stored.run.status === "cancelling") fail("E_CONFLICT", "Input request already consumed/invalidated");
    if (Date.parse(interaction.expiresAt) <= Date.now()) { interaction.state = "expired"; this.saveInteraction(interaction); fail("E_CONFLICT", "Input request expired"); }
    const currentAuthority = this.options.authorize(stored.request, actor);
    if (digest(currentAuthority.profile) !== digest(stored.run.profile) ||
        stored.run.capabilities.some((capability) => !currentAuthority.capabilities.includes(capability)))
      fail("E_PERMISSION", "Agent authority/Profile changed while waiting for input");
    bounded(reply.value, 64 * 1024);
    const validate = ajv.compile(interaction.schema);
    if (!validate(reply.value)) fail("E_VALIDATION", `Input response schema: ${ajv.errorsText(validate.errors)}`);
    if (!this.waiters.has(interaction.id)) fail("E_CONFLICT", "Runtime no longer accepts input; resume is unsupported");
    interaction.state = "resolved";
    this.transaction(() => {
      this.db.prepare("UPDATE agent_interaction SET snapshot=?, response=?, command_id=?, response_hash=? WHERE id=?")
        .run(canonical(interaction), canonical(reply.value), reply.commandId, hash, interaction.id);
      this.change(stored, "running");
      consumed?.(stored);
    });
    this.waiters.get(interaction.id)!.resolve(json(reply.value));
    return json(interaction);
  }
  async cancel(id: string, actor: AgentActor): Promise<AgentRun> {
    const stored = this.read(id, actor);
    if (this.isManaged(stored)) fail("E_PERMISSION", "Managed cancellation requires the owning business operation");
    return this.cancelInternal(id,actor);
  }
  private async cancelInternal(id: string, actor: AgentActor): Promise<AgentRun> {
    if (!actor.capabilities.includes("control")) fail("E_PERMISSION", "Agent cancel requires control authority");
    const stored = this.read(id, actor);
    if (terminal.has(stored.run.status)) return stored.run;
    if (stored.run.status !== "cancelling") this.change(stored, "cancelling");
    const children = this.all().filter((child) => child.run.parentRunId === id);
    const childFlights = children.map((child) => this.cancelInternal(child.run.agentRunId, actor));
    this.flights.get(id)?.controller.abort(new Error("E_AGENT_CANCELLED"));
    this.invalidateInputs(id);
    const flight = this.flights.get(id)?.done;
    if (flight) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([flight, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.options.cancelGraceMs ?? 2000); })]);
      } finally { if (timer) clearTimeout(timer); }
    }
    await Promise.allSettled(childFlights);
    const current = this.read(id, actor);
    if (!terminal.has(current.run.status)) this.change(current, flight ? "interrupted" : "cancelled", flight ? {
      code: "E_AGENT_TERMINATION_UNCONFIRMED", message: "Cancellation requested; runtime termination could not be confirmed. Do not replay unknown effects.",
    } : undefined);
    return this.get(id, actor);
  }
  artifact(id: string, artifactId: string, actor: AgentActor): { ref: AgentArtifactRef; content: unknown } {
    this.read(id, actor);
    const row = this.db.prepare("SELECT ref, content FROM agent_artifact WHERE id=? AND run_id=?").get(artifactId, id) as { ref: string; content: string } | undefined;
    if (!row) fail("E_NOT_FOUND", "Artifact does not belong to this Agent run");
    const ref = JSON.parse(row.ref) as AgentArtifactRef;
    if (Date.parse(ref.expiresAt) <= Date.now()) fail("E_NOT_FOUND", "Agent artifact expired");
    return { ref, content: JSON.parse(row.content) };
  }
  async wait(id: string, actor: AgentActor): Promise<AgentRun> {
    while (true) {
      const run = this.get(id, actor);
      if (terminal.has(run.status)) return run;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
  close(): Promise<void> {
    if (this.closeFlight) return this.closeFlight;
    if (this.closed) return Promise.resolve();
    this.closing = true;
    this.closeFlight = (async () => {
      for (const stored of this.all()) if (!terminal.has(stored.run.status))
        await this.cancelInternal(stored.run.agentRunId, { id: stored.owner, capabilities: ["read", "control"], human: false });
      for (const flight of this.flights.values()) if (flight.timeout) clearTimeout(flight.timeout);
      this.closed = true;
      this.capabilities.close();
      this.db.close();
    })();
    return this.closeFlight;
  }
  private pump(): void {
    if (this.closed || this.closing || this.pumping) return;
    this.pumping = true;
    try {
      for (const stored of this.all()) {
        if (stored.run.status !== "queued" || this.flights.has(stored.run.agentRunId) || this.active >= this.maxConcurrent) continue;
        const adapter = this.adapters.get(`${stored.request.definition.id}@${stored.request.definition.version}`)!;
        if (this.exclusiveActive() || adapter.parallelizable === false && this.active > 0) continue;
        this.active++;
        const controller = new AbortController();
        const done = Promise.resolve().then(() => this.execute(stored.run.agentRunId, controller)).finally(() => {
          if (this.flights.get(stored.run.agentRunId)?.occupying) this.active--;
          this.flights.delete(stored.run.agentRunId); this.pump();
        });
        this.flights.set(stored.run.agentRunId, { controller, done, occupying: true });
      }
    } finally { this.pumping = false; }
  }
  private async execute(id: string, controller: AbortController): Promise<void> {
    const owner = this.owner(id);
    const actor: AgentActor = { id: owner, capabilities: ["read", "control"], human: false };
    let stored = this.read(id, actor);
    const adapter = this.adapters.get(`${stored.request.definition.id}@${stored.request.definition.version}`)!;
    const expire = setTimeout(() => { if (!this.closed) void this.cancelInternal(id, actor).catch(() => undefined); }, stored.run.budget.timeoutMs);
    this.flights.get(id)!.timeout = expire;
    try {
      if (stored.run.status !== "queued" || controller.signal.aborted) return;
      const current = this.options.authorize(stored.request, actor);
      if (digest(current.profile) !== digest(stored.run.profile) || stored.run.capabilities.some((value) => !current.capabilities.includes(value)))
        fail("E_PERMISSION", "Agent authorization/profile changed before execution");
      this.change(stored, "running");
      const context: AgentAdapterContext = {
        agentRunId: id, signal: controller.signal, capabilities: Object.freeze([...stored.run.capabilities]),
        progress: (stage) => {
          if (!adapter.progressStages?.includes(stage)) fail("E_VALIDATION", "Undeclared Agent progress stage");
          if (controller.signal.aborted || this.closed) fail("E_CONFLICT", "Inactive Agent progress");
          const latest = this.read(id, actor);
          if (latest.run.status !== "running") fail("E_CONFLICT", "Inactive Agent progress");
          this.change(latest, "running", undefined, `stage.${stage}`);
        },
        requestInput: (request) => this.requestInput(id, request, adapter, controller.signal),
        delegate: async (requests, policy) => {
          if (!Array.isArray(requests) || requests.length > stored.run.budget.maxCalls || (policy !== "all" && policy !== "settled")) fail("E_VALIDATION", "Invalid delegation");
          const outputs: unknown[] = [];
          // Reserve a call identity per input, even when the same expert is selected again.
          const max = Math.min(stored.run.budget.maxParallel, Math.max(1, this.maxConcurrent - 1));
          let next = 0;
          const children = new Set<string>();
          let delegationFailed = false;
          const parentFlight = this.flights.get(id)!;
          // A manager waits without occupying a worker slot. Release exactly once,
          // not once per parallel child; restore the parent's slot in one finally.
          if (!parentFlight.occupying) fail("E_CONFLICT", "Concurrent delegation batches on one parent are unsupported");
          parentFlight.occupying = false; this.active--;
          try { await Promise.all(Array.from({ length: Math.min(max, requests.length) }, async () => {
            while (next < requests.length) {
              if (delegationFailed) return;
              const index = next++;
              if (controller.signal.aborted) throw new Error("E_AGENT_CANCELLED");
              try {
                const child = this.accept(requests[index], actor, this.read(id, actor));
                children.add(child.agentRunId);
                this.pump();
                const result = await this.wait(child.agentRunId, actor);
                if (result.status !== "completed") throw new Error(result.error?.code ?? result.status);
                outputs[index] = policy === "settled" ? { status: "fulfilled", agentRunId: child.agentRunId, value: result.result } : result.result;
              } catch (error) {
                if (policy === "all") {
                  delegationFailed = true;
                  await Promise.allSettled([...children].map((childId) => this.cancelInternal(childId, actor)));
                  throw error;
                }
                outputs[index] = { status: "rejected", error: error instanceof Error ? error.message : "Agent child failed" };
              }
            }
          })); } finally {
            while (!controller.signal.aborted && !this.closing && (this.active >= this.maxConcurrent ||
              adapter.parallelizable === false && this.active > 0 || this.exclusiveActive()))
              await new Promise<void>((resolve) => setTimeout(resolve, 5));
            if (!controller.signal.aborted && !this.closing) { parentFlight.occupying = true; this.active++; }
          }
          return outputs;
        },
        artifact: (type, content) => this.saveArtifact(id, type, content),
        executeCapability: async (command) => {
          const receipt = await this.capabilities.execute(command, { agentRunId: id, signal: controller.signal,
            authorize: (intent) => {
              const currentRun = this.read(id, actor);
              if (currentRun.run.status !== "running" || controller.signal.aborted) return { allowed: false };
              const authority = this.options.authorize(currentRun.request, actor);
              if (digest(authority.profile) !== digest(currentRun.run.profile) ||
                  !currentRun.run.capabilities.includes(intent.capability) || !authority.capabilities.includes(intent.capability))
                return { allowed: false };
              return this.options.authorizeCapability?.(intent, json(currentRun.run), actor) ?? { allowed: false };
            },
            requestPermission: async (intent) => {
              const approved = await this.requestInput(id, { kind: "permission", humanOnly: true,
                prompt: `Authorize ${intent.capability} for exact scope ${JSON.stringify(publicValue(intent.scope))}`,
                schema: { type: "boolean" }, intentHash: intent.requestHash }, adapter, controller.signal);
              return { approved: approved === true, approvalRef: `agent-permission-${intent.requestHash}` };
            },
          });
          const currentRun = this.read(id, actor);
          if (!terminal.has(currentRun.run.status) && currentRun.run.status !== "cancelling") this.saveArtifact(id, "capability-receipt", receipt);
          if (receipt.status === "outcome_unknown") throw new Error("E_AGENT_TERMINATION_UNCONFIRMED");
          return receipt;
        },
      };
      const result = await adapter.execute(json(stored.request), context);
      if (this.closed) return;
      stored = this.read(id, actor);
      if (terminal.has(stored.run.status)) return;
      if (controller.signal.aborted) { this.change(stored, "cancelled"); return; }
      bounded(result);
      const validate = ajv.compile(adapter.outputSchema);
      if (!validate(result)) fail("E_VALIDATION", `Agent result schema: ${ajv.errorsText(validate.errors)}`);
      stored.run.result = publicValue(result);
      this.change(stored, "completed");
    } catch (error) {
      if (this.closed) return;
      stored = this.read(id, actor);
      const unknownTermination = error instanceof Error && /TERMINATION_UNCONFIRMED/.test(error.message);
      if (!terminal.has(stored.run.status)) this.change(stored, unknownTermination ? "interrupted" : controller.signal.aborted ? "cancelled" : "failed", {
        code: unknownTermination ? "E_AGENT_TERMINATION_UNCONFIRMED" : error instanceof TypedError ? error.code : "E_AGENT_EXECUTION",
        message: unknownTermination ? "Runtime termination unconfirmed; do not replay unknown effects." : "Agent execution failed; inspect authorized diagnostic receipts.",
      });
    } finally {
      clearTimeout(expire);
      if (!this.closed) this.invalidateInputs(id);
    }
  }
  private requestInput(id: string, request: AgentInteractionRequest, adapter: AgentAdapter, signal: AbortSignal): Promise<unknown> {
    if ((request.kind !== "input" && request.kind !== "permission") || !adapter.capabilities[request.kind] || signal.aborted)
      return Promise.reject(new Error("E_AGENT_INTERACTION_UNSUPPORTED"));
    if (typeof request.prompt !== "string" || !request.prompt.trim() || request.prompt.length > 4096 ||
        !request.schema || request.ttlMs !== undefined && (!Number.isInteger(request.ttlMs) || request.ttlMs < 1 || request.ttlMs > 300_000))
      return Promise.reject(new Error("E_AGENT_INTERACTION_INVALID"));
    ajv.compile(request.schema); bounded(request.schema, 16 * 1024);
    const interaction: AgentInteraction = { id: `interaction-${randomUUID()}`, agentRunId: id, revision: 1,
      kind: request.kind, prompt: String(publicValue(request.prompt)), schema: json(request.schema),
      intentHash: request.intentHash ?? digest({ id, request }), humanOnly: request.humanOnly === true,
      state: "pending", expiresAt: new Date(Date.now() + (request.ttlMs ?? 300_000)).toISOString() };
    const stored = this.read(id, { id: this.owner(id), capabilities: ["read"], human: false });
    this.transaction(() => {
      this.db.prepare("INSERT INTO agent_interaction(id, run_id, snapshot) VALUES (?, ?, ?)").run(interaction.id, id, canonical(interaction));
      this.change(stored, request.kind === "input" ? "needs_input" : "needs_permission");
    });
    return new Promise<unknown>((resolve, reject) => {
      const abort = () => { finish(); reject(new Error("E_AGENT_CANCELLED")); };
      const timer = setTimeout(() => {
        interaction.state = "expired";
        if (!this.closed) this.saveInteraction(interaction);
        finish(); reject(new Error("E_AGENT_INPUT_EXPIRED"));
      }, request.ttlMs ?? 300_000);
      const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); this.waiters.delete(interaction.id); };
      signal.addEventListener("abort", abort, { once: true });
      this.waiters.set(interaction.id, { resolve: (value) => { finish(); resolve(value); }, reject: (error) => { finish(); reject(error); } });
    });
  }
  private saveArtifact(id: string, type: string, content: unknown): AgentArtifactRef {
    if (this.closed || typeof type !== "string" || !identifier.test(type)) fail("E_VALIDATION", "Invalid Agent artifact type");
    const stored = this.read(id, { id: this.owner(id), capabilities: ["read"], human: false });
    if (terminal.has(stored.run.status) || stored.run.status === "cancelling") fail("E_CONFLICT", "Run cannot publish artifacts");
    bounded(content, 64 * 1024);
    const safe = publicValue(content);
    const ref: AgentArtifactRef = { id: `agent-artifact-${randomUUID()}`, schemaVersion: 1, type, digest: digest(safe),
      size: Buffer.byteLength(canonical(safe)), producerRunId: id, classification: "internal", expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() };
    stored.run.artifacts.push(ref);
    this.transaction(() => { this.db.prepare("INSERT INTO agent_artifact VALUES (?, ?, ?, ?)").run(ref.id, id, canonical(ref), canonical(safe));
      this.change(stored, stored.run.status); });
    return ref;
  }
  private exclusiveActive(): boolean {
    return [...this.flights].some(([id, flight]) => {
      if (!flight.occupying) return false;
      const stored = this.read(id, { id: this.owner(id), capabilities: ["read"], human: false });
      return this.adapters.get(`${stored.request.definition.id}@${stored.request.definition.version}`)?.parallelizable === false;
    });
  }
  private invalidateInputs(id: string): void {
    for (const row of this.db.prepare("SELECT snapshot FROM agent_interaction WHERE run_id=?").all(id) as Array<{ snapshot: string }>) {
      const interaction = JSON.parse(row.snapshot) as AgentInteraction;
      if (interaction.state === "pending") { interaction.state = "invalidated"; this.saveInteraction(interaction); }
      this.waiters.get(interaction.id)?.reject(new Error("E_AGENT_CANCELLED"));
    }
  }
  private saveInteraction(interaction: AgentInteraction): void {
    this.db.prepare("UPDATE agent_interaction SET snapshot=? WHERE id=?").run(canonical(interaction), interaction.id);
  }
  private change(stored: Stored, status: AgentRun["status"], error?: AgentRun["error"], eventType: string = status): void {
    const write = () => {
      stored.run.status = status; stored.run.revision++; stored.run.updatedAt = new Date().toISOString();
      if (error) stored.run.error = error;
      this.db.prepare("UPDATE agent_run SET snapshot=? WHERE id=?").run(canonical(stored.run), stored.run.agentRunId);
      this.append(stored, eventType);
    };
    if (this.db.isTransaction) write(); else this.transaction(write);
  }
  private append(stored: Stored, type: string): void {
    const row = this.db.prepare("SELECT coalesce(max(sequence),0)+1 AS next FROM agent_event WHERE run_id=?").get(stored.run.agentRunId) as { next: number };
    const event: AgentRunEvent = { agentRunId: stored.run.agentRunId, sequence: row.next, revision: stored.run.revision,
      type, at: stored.run.updatedAt, status: stored.run.status };
    this.db.prepare("INSERT INTO agent_event VALUES (?, ?, ?)").run(event.agentRunId, event.sequence, canonical(event));
  }
  private transaction(write: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try { write(); this.db.exec("COMMIT"); } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private owner(id: string): string {
    const row = this.db.prepare("SELECT owner FROM agent_run WHERE id=?").get(id) as { owner: string } | undefined;
    if (!row) fail("E_NOT_FOUND", "Agent run not found");
    return row.owner;
  }
  private read(id: string, actor: AgentActor): Stored {
    if (!actor.capabilities.includes("read")) fail("E_PERMISSION", "Agent read requires read authority");
    const row = this.db.prepare("SELECT * FROM agent_run WHERE id=? AND owner=?").get(id, actor.id) as
      { owner: string; root_id: string; depth: number; hash: string; request: string; snapshot: string } | undefined;
    if (!row) fail("E_NOT_FOUND", "Agent run not found or inaccessible");
    return { owner: row.owner, rootId: row.root_id, depth: row.depth, hash: row.hash,
      request: JSON.parse(row.request), run: JSON.parse(row.snapshot) };
  }
  private all(): Stored[] {
    return (this.db.prepare("SELECT id, owner FROM agent_run ORDER BY rowid").all() as Array<{ id: string; owner: string }>)
      .map((row) => this.read(row.id, { id: row.owner, capabilities: ["read"], human: false }));
  }
}
