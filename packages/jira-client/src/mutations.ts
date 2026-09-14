import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { TypedError } from "@jira/shared-ipc";

interface Receipt { version: 1; signature: string; state: "pending" | "completed"; result?: unknown }
const active = new Map<string, { signature: string; promise: Promise<unknown> }>();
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

/** Local write-ahead receipts, NOT an undocumented Jira idempotency header. */
export class JiraMutationJournal {
  constructor(private readonly namespace: string, private readonly root?: string) {}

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
      const receipt: Receipt = { version: 1, signature, state: "pending" };
      let fd: number;
      try { fd = fs.openSync(file, "wx", 0o600); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return this.read<T>(file, signature); throw error; }
      try { fs.writeFileSync(fd, JSON.stringify(receipt)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      syncDirectory(path.dirname(file));
      // Any failure after the durable claim leaves an indeterminate receipt. Never replay it.
      const result = await operation();
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        const serialized = JSON.stringify({ ...receipt, state: "completed", result });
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
