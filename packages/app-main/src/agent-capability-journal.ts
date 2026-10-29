import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import Ajv from "ajv";
import { agentPublicValue as publicValue } from "./agent-public-value";
import { TypedError, type AgentCapabilityCommand, type CapabilityIntent, type ExecutionReceipt,
  type ExecutionReceiptStatus } from "@jira/shared-ipc";

export interface AgentCapabilityAuthorization { allowed: boolean; approvalRef?: string }
export interface AgentCapabilityContext {
  agentRunId: string;
  signal: AbortSignal;
  /** Trusted host policy must check run state, current grants and this exact intent/scope. */
  authorize(intent: CapabilityIntent): AgentCapabilityAuthorization;
  /** Trusted host callback, not a model-provided approval string. Approval never grants root authority. */
  requestPermission?(intent: CapabilityIntent): Promise<{ approved: boolean; approvalRef: string }>;
}
/** Only executable host registration sets effect, permission policy and retry safety. */
export interface AgentCapabilityHandler {
  capability: string;
  effect: "read" | "write";
  requiresPermission?: boolean;
  safeRetry?: boolean;
  inputSchema: Record<string, unknown>;
  execute(intent: CapabilityIntent, input: unknown, context: { signal: AbortSignal }): Promise<unknown>;
}
export interface AgentCapabilityJournalOptions { file: string; handlers: AgentCapabilityHandler[] }
interface Flight { done: Promise<ExecutionReceipt>; controller: AbortController }
const terminal = new Set<ExecutionReceiptStatus>(["completed", "rejected", "cancelled", "failed", "outcome_unknown"]);
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const ajv = new Ajv({ strict: false, allErrors: true });
function fail(code: "E_VALIDATION" | "E_PERMISSION" | "E_CONFLICT" | "E_NOT_FOUND", message: string): never {
  throw new TypedError(code, message);
}
function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return fail("E_VALIDATION", "Capability payload must be finite JSON");
}
function clone<T>(value: T): T { return JSON.parse(canonical(value)) as T; }
function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function validate(command: AgentCapabilityCommand): void {
  const fields = ["schemaVersion", "commandId", "toolInvocationId", "capability", "scope", "input", "retryOfReceiptId"];
  if (!command || typeof command !== "object" || Array.isArray(command) ||
      Object.keys(command).some((key) => !fields.includes(key)) || command.schemaVersion !== 1 ||
      ![command.commandId, command.toolInvocationId, command.capability].every((value) => typeof value === "string" && identifier.test(value)) ||
      !command.scope || Object.getPrototypeOf(command.scope) !== Object.prototype ||
      (command.retryOfReceiptId !== undefined && !identifier.test(command.retryOfReceiptId)))
    fail("E_VALIDATION", "Invalid capability command/identity/scope");
  if (Buffer.byteLength(canonical(command)) > 64 * 1024) fail("E_VALIDATION", "Capability payload exceeds its byte budget");
}

/** An effect journal, not a second Jira/Git executor. Handlers delegate to existing controlled ports. */
export class AgentCapabilityJournal {
  private readonly db: DatabaseSync;
  private readonly handlers = new Map<string, AgentCapabilityHandler>();
  private readonly flights = new Map<string, Flight>();
  private readonly closedReceipts = new Map<string, ExecutionReceipt>();
  private closed = false;
  constructor(options: AgentCapabilityJournalOptions) {
    for (const handler of options.handlers) {
      if (!identifier.test(handler.capability) || this.handlers.has(handler.capability) ||
          !["read", "write"].includes(handler.effect) || typeof handler.execute !== "function" ||
          (handler.effect === "write" && handler.safeRetry)) fail("E_VALIDATION", "Invalid/duplicate host capability handler");
      ajv.compile(handler.inputSchema);
      // Copy host policy so a later manifest mutation cannot downgrade a registered write.
      this.handlers.set(handler.capability, { ...handler, inputSchema: clone(handler.inputSchema) });
    }
    fs.mkdirSync(path.dirname(options.file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(options.file) && fs.lstatSync(options.file).isSymbolicLink()) fail("E_PERMISSION", "Capability store symlink denied");
    this.db = new DatabaseSync(options.file);
    fs.chmodSync(options.file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS agent_capability_receipt (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, command_id TEXT NOT NULL,
        command_hash TEXT NOT NULL, snapshot TEXT NOT NULL, UNIQUE(run_id, command_id));
      CREATE TABLE IF NOT EXISTS agent_capability_unknown_write (
        request_hash TEXT PRIMARY KEY, receipt_id TEXT NOT NULL);`);
    for (const row of this.db.prepare("SELECT snapshot FROM agent_capability_receipt").all() as Array<{ snapshot: string }>) {
      const receipt = JSON.parse(row.snapshot) as ExecutionReceipt;
      if (receipt.status === "outcome_unknown" && receipt.intent.effect === "write") this.recordUnknownWrite(receipt);
      if (!terminal.has(receipt.status)) this.change(receipt,
        receipt.status === "executing" && receipt.intent.effect === "write" ? "outcome_unknown" : "failed",
        "E_AGENT_CAPABILITY_HOST_RESTARTED", "Host restarted; no capability command is automatically replayed.");
    }
  }
  async execute(command: AgentCapabilityCommand, context: AgentCapabilityContext): Promise<ExecutionReceipt> {
    this.assertOpen(); validate(command);
    if (typeof context.agentRunId !== "string" || !identifier.test(context.agentRunId) ||
        typeof context.authorize !== "function" || !context.signal) fail("E_VALIDATION", "Host capability context required");
    command = clone(command);
    const commandHash = digest(command);
    const existing = this.db.prepare("SELECT id, command_hash FROM agent_capability_receipt WHERE run_id=? AND command_id=?")
      .get(context.agentRunId, command.commandId) as { id: string; command_hash: string } | undefined;
    if (existing) {
      if (existing.command_hash !== commandHash) fail("E_CONFLICT", "Capability command reused with different content");
      return clone(await (this.flights.get(existing.id)?.done ?? this.read(existing.id, context.agentRunId)));
    }
    const handler = this.handlers.get(command.capability);
    if (!handler) fail("E_PERMISSION", "Capability is not host registered");
    const check = ajv.compile(handler.inputSchema);
    if (!check(command.input)) fail("E_VALIDATION", "Capability input does not match its host schema");
    if (command.retryOfReceiptId) this.validateRetry(command, context.agentRunId, handler);
    const now = new Date().toISOString();
    const intent: CapabilityIntent = { schemaVersion: 1, agentRunId: context.agentRunId,
      commandId: command.commandId, toolInvocationId: command.toolInvocationId, capability: command.capability,
      effect: handler.effect, requestHash: digest({ capability: command.capability, scope: command.scope, input: command.input }),
      scopeHash: digest(command.scope), scope: clone(command.scope),
      ...(command.retryOfReceiptId ? { retryOfReceiptId: command.retryOfReceiptId } : {}) };
    if (this.unknownWrite(intent)) fail("E_CONFLICT", "An identical write has an unresolved outcome; a new run or approval cannot replay it");
    const receipt: ExecutionReceipt = { schemaVersion: 1, id: `capability-receipt-${randomUUID()}`, intent,
      status: "accepted", revision: 1, createdAt: now, updatedAt: now };
    this.db.prepare("INSERT INTO agent_capability_receipt VALUES (?, ?, ?, ?, ?)")
      .run(receipt.id, context.agentRunId, command.commandId, commandHash, canonical(this.view(receipt)));
    const controller = new AbortController();
    const abort = () => controller.abort(context.signal.reason);
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) abort();
    const done = Promise.resolve().then(() => this.perform(receipt, command.input, handler, context, controller.signal))
      .finally(() => { context.signal.removeEventListener("abort", abort); this.flights.delete(receipt.id); });
    this.flights.set(receipt.id, { controller, done });
    return clone(await done);
  }
  get(id: string, agentRunId: string): ExecutionReceipt { this.assertOpen(); return clone(this.read(id, agentRunId)); }
  list(agentRunId: string): ExecutionReceipt[] {
    this.assertOpen();
    return (this.db.prepare("SELECT snapshot FROM agent_capability_receipt WHERE run_id=? ORDER BY rowid")
      .all(agentRunId) as Array<{ snapshot: string }>).map((row) => JSON.parse(row.snapshot) as ExecutionReceipt);
  }
  close(): void {
    if (this.closed) return;
    for (const [id, flight] of this.flights) {
      const row = this.db.prepare("SELECT snapshot FROM agent_capability_receipt WHERE id=?").get(id) as { snapshot: string };
      const receipt = JSON.parse(row.snapshot) as ExecutionReceipt;
      if (!terminal.has(receipt.status)) this.change(receipt,
        receipt.status === "executing" && receipt.intent.effect === "write" ? "outcome_unknown" : "cancelled",
        "E_AGENT_CAPABILITY_HOST_CLOSED", "Host closed; unconfirmed effects must not be replayed.");
      this.closedReceipts.set(id, this.read(id, receipt.intent.agentRunId));
      flight.controller.abort(new Error("E_AGENT_CAPABILITY_HOST_CLOSED"));
    }
    this.closed = true; this.db.close();
  }
  private async perform(receipt: ExecutionReceipt, input: unknown, handler: AgentCapabilityHandler,
    context: AgentCapabilityContext, signal: AbortSignal): Promise<ExecutionReceipt> {
    let executing = false;
    try {
      this.checkSignal(signal);
      if (this.unknownWrite(receipt.intent)) return this.rejectUnknownWrite(receipt);
      let authority = context.authorize(clone(receipt.intent));
      if (authority.allowed !== true) return this.change(receipt, "rejected", "E_PERMISSION", "Host capability authorization denied");
      const hostApproval = authority.approvalRef;
      if (authority.approvalRef !== undefined) this.approval(receipt, authority.approvalRef);
      if (handler.requiresPermission && !receipt.intent.approvalRef) {
        if (!context.requestPermission) return this.change(receipt, "rejected", "E_PERMISSION", "Capability requires a host permission interaction");
        this.change(receipt, "needs_permission");
        const response = await this.cancellable(context.requestPermission(clone(receipt.intent)), signal);
        this.approval(receipt, response.approvalRef);
        if (response.approved !== true) return this.change(receipt, "rejected", "E_PERMISSION", "Capability permission declined");
      }
      this.checkSignal(signal);
      authority = context.authorize(clone(receipt.intent));
      if (authority.allowed !== true) return this.change(receipt, "rejected", "E_PERMISSION", "Host capability authorization changed before execution");
      if (handler.requiresPermission && hostApproval !== undefined && authority.approvalRef !== hostApproval)
        return this.change(receipt, "rejected", "E_PERMISSION", "Host approval reference changed before execution");
      this.checkSignal(signal);
      // Another invocation may have become unknown while this one waited for human input.
      if (this.unknownWrite(receipt.intent)) return this.rejectUnknownWrite(receipt);
      const admitted = this.change(receipt, "executing");
      if (admitted.status !== "executing") return admitted;
      executing = true;
      // No asynchronous gap between the barrier check, durable admission and invoking the controlled port.
      const result = await this.cancellable(handler.execute(clone(receipt.intent), clone(input), { signal }), signal);
      this.checkSignal(signal);
      if (Buffer.byteLength(canonical(result)) > 64 * 1024) fail("E_VALIDATION", "Capability result exceeds its byte budget");
      receipt.result = publicValue(result);
      return this.change(receipt, "completed");
    } catch {
      const status = executing && handler.effect === "write" ? "outcome_unknown" : signal.aborted ? "cancelled" : "failed";
      return this.change(receipt, status, status === "outcome_unknown" ? "E_AGENT_CAPABILITY_OUTCOME_UNKNOWN" :
        signal.aborted ? "E_AGENT_CAPABILITY_CANCELLED" : "E_AGENT_CAPABILITY_FAILED",
      status === "outcome_unknown" ? "External effect could not be confirmed; reconcile it without automatic replay." : "Capability was not completed; inspect authorized host diagnostics.");
    }
  }
  private approval(receipt: ExecutionReceipt, approvalRef: string): void {
    if (typeof approvalRef !== "string" || !identifier.test(approvalRef)) fail("E_VALIDATION", "Host approval reference required");
    receipt.intent.approvalRef = approvalRef;
  }
  private validateRetry(command: AgentCapabilityCommand, runId: string, handler: AgentCapabilityHandler): void {
    const previous = this.read(command.retryOfReceiptId!, runId);
    if (handler.effect !== "read" || !handler.safeRetry || previous.intent.effect !== "read")
      fail("E_PERMISSION", "Only host-declared safe reads permit explicit retry; reconcile writes first");
    if (!terminal.has(previous.status) || previous.status === "completed" || previous.status === "rejected")
      fail("E_CONFLICT", "Only an unsuccessful read receipt can be retried");
    if (previous.intent.requestHash !== digest({ capability: command.capability, scope: command.scope, input: command.input }))
      fail("E_CONFLICT", "Read retry must bind the original capability, scope and input");
  }
  private change(receipt: ExecutionReceipt, status: ExecutionReceiptStatus, code?: string, message?: string): ExecutionReceipt {
    if (this.closed) return clone(this.closedReceipts.get(receipt.id) ?? this.view(receipt));
    const current = this.read(receipt.id, receipt.intent.agentRunId);
    if (terminal.has(current.status)) return current;
    receipt.status = status; receipt.revision++; receipt.updatedAt = new Date().toISOString();
    if (code && message) receipt.error = { code, message };
    const view = this.view(receipt);
    // The unresolved-effect tombstone and public receipt must survive a crash together.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (status === "outcome_unknown" && receipt.intent.effect === "write") this.recordUnknownWrite(receipt);
      this.db.prepare("UPDATE agent_capability_receipt SET snapshot=? WHERE id=?").run(canonical(view), receipt.id);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return view;
  }
  private recordUnknownWrite(receipt: ExecutionReceipt): void {
    this.db.prepare("INSERT OR IGNORE INTO agent_capability_unknown_write VALUES (?, ?)")
      .run(receipt.intent.requestHash, receipt.id);
  }
  private unknownWrite(intent: CapabilityIntent): boolean {
    return intent.effect === "write" && this.db.prepare("SELECT 1 FROM agent_capability_unknown_write WHERE request_hash=?")
      .get(intent.requestHash) !== undefined;
  }
  private rejectUnknownWrite(receipt: ExecutionReceipt): ExecutionReceipt {
    return this.change(receipt, "rejected", "E_AGENT_CAPABILITY_UNKNOWN_WRITE_BARRIER",
      "An identical write has an unresolved outcome; reconcile the effect without automatic replay.");
  }
  private read(id: string, runId: string): ExecutionReceipt {
    const row = this.db.prepare("SELECT snapshot FROM agent_capability_receipt WHERE id=? AND run_id=?").get(id, runId) as { snapshot: string } | undefined;
    if (!row) fail("E_NOT_FOUND", "Capability receipt not found for this Agent run");
    return JSON.parse(row.snapshot) as ExecutionReceipt;
  }
  private view(receipt: ExecutionReceipt): ExecutionReceipt { return publicValue(clone(receipt)) as ExecutionReceipt; }
  private assertOpen(): void { if (this.closed) fail("E_CONFLICT", "Capability journal is closed"); }
  private checkSignal(signal: AbortSignal): void { if (signal.aborted) throw new Error("E_AGENT_CAPABILITY_CANCELLED"); }
  private cancellable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => { cleanup(); reject(new Error("E_AGENT_CAPABILITY_CANCELLED")); };
      const cleanup = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      operation.then((result) => { cleanup(); resolve(result); }, (error) => { cleanup(); reject(error); });
    });
  }
}
