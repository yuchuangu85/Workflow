import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { TypedError, type BusinessCapabilityIntent, type ExecutionReceipt } from "@jira/shared-ipc";

interface ReceiptMetadata { capability: string; namespaceHash: string; scopeHash: string; createdAt: string; updatedAt: string }
interface Receipt { version: 1; signature: string; state: "pending" | "completed"; result?: unknown; metadata?: ReceiptMetadata }
const active = new Map<string, { signature: string; promise: Promise<unknown> }>();
const capabilities: Readonly<Record<string, string>> = { transition: "jira.transition", comment: "jira.comment", updateComment: "jira.updateComment",
  updateIssue: "jira.updateIssue", createIssue: "jira.createIssue", link: "jira.link" };
const publicCapabilities = new Set(["jira.mutation", ...Object.values(capabilities)]);
const MAX_RECEIPT_BYTES = 1024 * 1024;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function recordedTime(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}
function publicReceiptError(): never { throw new TypedError("E_CONFLICT", "Jira 幂等回执不可读取，请保留现场核对；查询不会执行或重放写入"); }

/** Local write-ahead receipts, NOT an undocumented Jira idempotency header. */
export class JiraMutationJournal {
  constructor(private readonly namespace: string, private readonly root?: string) {}

  /** Exact-key, namespace-scoped local diagnostics. No enumeration, approval, reconciliation or network. */
  getReceipt(key: string): ExecutionReceipt<BusinessCapabilityIntent> | null {
    if (typeof key !== "string" || !key.length || key.length > 1024) throw new TypedError("E_VALIDATION", "回执查询需要有效 key");
    if (!this.root) return null;
    const operationKeyHash = hash(this.namespace + "\0" + key);
    const namespaceHash = hash(this.namespace);
    const scope = { namespaceHash, operationKeyHash };
    const scopeHash = hash(canonical(scope));
    const root = path.resolve(this.root);
    let parsed: unknown;
    try {
      const directory = fs.lstatSync(root);
      if (!directory.isDirectory() || directory.isSymbolicLink()) publicReceiptError();
      const fd = fs.openSync(path.join(root, operationKeyHash + ".json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) publicReceiptError();
        // An existing file may grow after fstat; cap actual reads rather than trusting only its size.
        const bytes = Buffer.alloc(MAX_RECEIPT_BYTES + 1);
        let length = 0;
        while (length < bytes.length) {
          const count = fs.readSync(fd, bytes, length, bytes.length - length, length);
          if (!count) break;
          length += count;
        }
        if (length > MAX_RECEIPT_BYTES) publicReceiptError();
        parsed = JSON.parse(bytes.subarray(0, length).toString("utf8"));
      } finally { fs.closeSync(fd); }
      const pending = [{ value: parsed, depth: 0 }];
      let nodes = 0;
      while (pending.length) {
        const current = pending.pop()!;
        if (++nodes > 10_000 || current.depth > 32 || typeof current.value === "number" && !Number.isFinite(current.value)) publicReceiptError();
        if (current.value !== null && typeof current.value === "object")
          for (const value of Object.values(current.value)) pending.push({ value, depth: current.depth + 1 });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      publicReceiptError();
    }
    if (!record(parsed) || parsed.version !== 1 || typeof parsed.signature !== "string" || !/^[a-f0-9]{64}$/.test(parsed.signature) ||
        (parsed.state !== "pending" && parsed.state !== "completed")) publicReceiptError();
    let metadata: ReceiptMetadata | undefined;
    if (Object.hasOwn(parsed, "metadata")) {
      const value = parsed.metadata;
      if (!record(value) || Object.keys(value).some(field => !["capability", "namespaceHash", "scopeHash", "createdAt", "updatedAt"].includes(field)) ||
          typeof value.capability !== "string" || !publicCapabilities.has(value.capability) || value.namespaceHash !== namespaceHash || value.scopeHash !== scopeHash ||
          !recordedTime(value.createdAt) || !recordedTime(value.updatedAt) || value.createdAt > value.updatedAt) publicReceiptError();
      metadata = { capability: value.capability, namespaceHash, scopeHash, createdAt: value.createdAt, updatedAt: value.updatedAt };
    }
    const capability = metadata?.capability ?? "jira.mutation";
    const businessRunId = `jira-operation-${operationKeyHash}`;
    const completed = parsed.state === "completed";
    return { schemaVersion: 1, id: `jira-mutation-${operationKeyHash}`, owner: "workflow", businessRunId,
      intent: { schemaVersion: 1, businessRunId, commandId: `jira-command-${operationKeyHash}`,
        toolInvocationId: `jira-mutation-${operationKeyHash}`, capability, effect: "write", scope, scopeHash, requestHash: parsed.signature },
      status: completed ? "completed" : "outcome_unknown", revision: completed ? 2 : 1,
      createdAt: metadata?.createdAt ?? new Date(0).toISOString(), updatedAt: metadata?.updatedAt ?? new Date(0).toISOString(),
      provenance: { source: "jira-mutation-journal", operationKeyHash, attempt: 0, kind: capability,
        approvalAuthority: "host-operation", approvalStatus: "legacy_unavailable", timestamps: metadata ? "recorded" : "projection" },
      ...(!completed ? { error: { code: "E_JIRA_MUTATION_OUTCOME_UNKNOWN",
        message: "Durable Jira send permit exists; the outcome is unconfirmed. Query never authorizes a resend." } } : {}),
    };
  }

  /** Read-only proof for a prior operation, never a permit to send. */
  completedExact(key: string, intent: unknown): boolean {
    const receipt = this.getReceipt(key);
    return receipt?.status === "completed" && receipt.intent.requestHash === hash(canonical(intent));
  }

  run<T>(key: string | undefined, intent: unknown, operation: () => Promise<T>): Promise<T> {
    if (key === undefined) return operation();
    if (!this.root || typeof key !== "string" || key.length === 0 || key.length > 1024) return Promise.reject(new TypedError("E_VALIDATION", "幂等写入需要有效 key 和持久化 idempotencyDir"));
    const signature = hash(canonical(intent));
    const file = path.join(path.resolve(this.root), hash(this.namespace + "\0" + key) + ".json");
    const existing = active.get(file);
    if (existing) {
      if (existing.signature !== signature) return Promise.reject(new TypedError("E_CONFLICT", "幂等键已绑定不同的 Jira 写入"));
      return existing.promise.then((value) => structuredClone(value) as T);
    }
    const promise = Promise.resolve().then(async () => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      if (fs.existsSync(file)) return this.read<T>(file, signature);
      const operationKeyHash = hash(this.namespace + "\0" + key);
      const namespaceHash = hash(this.namespace);
      const action = record(intent) && typeof intent.action === "string" ? intent.action : "";
      const capability = Object.hasOwn(capabilities, action) ? capabilities[action]! : "jira.mutation";
      const now = new Date().toISOString();
      // Only safe host action labels and exact digests are added; never persist intent/key/text as metadata.
      const receipt: Receipt = { version: 1, signature, state: "pending", metadata: {
        capability, namespaceHash, scopeHash: hash(canonical({ namespaceHash, operationKeyHash })), createdAt: now, updatedAt: now,
      } };
      let fd: number;
      try { fd = fs.openSync(file, "wx", 0o600); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return this.read<T>(file, signature); throw error; }
      try { fs.writeFileSync(fd, JSON.stringify(receipt)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      syncDirectory(path.dirname(file));
      // Any failure after the durable claim leaves an indeterminate receipt. Never replay it.
      const result = await operation();
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        const serialized = JSON.stringify({ ...receipt, state: "completed", result,
          metadata: { ...receipt.metadata, updatedAt: new Date().toISOString() } });
        if (Buffer.byteLength(serialized) > 1024 * 1024) throw new TypedError("E_CONFLICT", "Jira 幂等回执超出预算，拒绝重放写入");
        const complete = fs.openSync(temp, "wx", 0o600);
        try { fs.writeFileSync(complete, serialized); fs.fsyncSync(complete); }
        finally { fs.closeSync(complete); }
        fs.renameSync(temp, file);
        syncDirectory(path.dirname(file));
      } finally { fs.rmSync(temp, { force: true }); }
      return result;
    });
    active.set(file, { signature, promise });
    void promise.finally(() => { if (active.get(file)?.promise === promise) active.delete(file); }).catch(() => undefined);
    return promise.then((value) => structuredClone(value));
  }

  private read<T>(file: string, signature: string): T {
    let receipt: Receipt;
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("invalid receipt");
        receipt = JSON.parse(fs.readFileSync(fd, "utf8")) as Receipt;
      } finally { fs.closeSync(fd); }
      if (receipt.version !== 1 || typeof receipt.signature !== "string" || !["pending", "completed"].includes(receipt.state)) throw new Error("invalid receipt");
    } catch { throw new TypedError("E_CONFLICT", "Jira 幂等回执损坏，拒绝重放写入"); }
    if (receipt.signature !== signature) throw new TypedError("E_CONFLICT", "幂等键已绑定不同的 Jira 写入");
    if (receipt.state !== "completed") throw new TypedError("E_CONFLICT", "Jira 写入远端结果未知，需回查并人工确认，拒绝重放");
    return structuredClone(receipt.result) as T;
  }
}
