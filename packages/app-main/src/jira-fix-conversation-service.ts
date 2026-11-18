// A single owner appends conversation data; the underlying Jira task remains owned by JiraFixService.
// There is deliberately no Jira, model credential, task command port, filesystem reader or shell in the turn context.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { TypedError, type FixSnapshot } from "@jira/shared-ipc";
import type {
  ConversationAnswer,
  ConversationChange,
  ConversationCreate,
  ConversationGet,
  ConversationList,
  ConversationListPage,
  ConversationMode,
  ConversationReceipt,
  ConversationSend,
  ConversationSummary,
  ConversationTurn,
  ConversationView,
} from "@jira/shared-ipc";
import type { AgentActor } from "./agent-run-service";

const key = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
function identifier(value: string) {
  if (typeof value !== "string" || !key.test(value))
    throw new TypedError("E_VALIDATION", "会话标识无效");
  return value;
}
function member(actor: AgentActor, mutation = false) {
  if (
    !actor?.id ||
    !actor.capabilities.includes("read") ||
    (mutation && !actor.capabilities.includes("control"))
  )
    throw new TypedError("E_PERMISSION", "当前入口没有所需会话权限");
}
const invalidContent = () =>
  new TypedError("E_VALIDATION", "文本含不支持的内容或超出限制；请移除凭证、路径和控制字符");
function validateText(input: unknown, bytes: number): string {
  if (typeof input !== "string" || !input.trim() || Buffer.byteLength(input) > bytes)
    throw invalidContent();
  const s = input.replaceAll("\r\n", "\n").normalize("NFKC");
  if (
    // eslint-disable-next-line no-control-regex -- security boundary for terminal and SQLite output
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(s) ||
    /(?:-----BEGIN [^-]*PRIVATE KEY-----|\bBearer\s+\S+|(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[baprs]-)[A-Za-z0-9_-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}|(?:password|passwd|api[-_ ]?key|access[-_ ]?token|token|cookie|secret|authorization|credential)["']?\s*[:=]\s*\S+|[a-z][a-z0-9+.-]*:\/\/[^\s/]*@|[?&](?:key|token|password|secret)=[^\s&]+)/i.test(
      s,
    ) ||
    /(?:file:\/\/|\\\\[^\s\\]+\\|[A-Z]:[\\/]|(?:^|[\s"`'(=:])(?:~|\.\.)?\/[\w.-]+(?:\/|$)|\/(?:Users|home|private|var|tmp|etc)\/)/i.test(
      s,
    )
  )
    throw invalidContent();
  return input.replaceAll("\r\n", "\n");
}
function digest(op: string, data: unknown): string {
  // Command id and owner are the durable key; include every accepted payload field, in stable order.
  const json = JSON.stringify(data, Object.keys(data as Record<string, unknown>).sort());
  return createHash("sha256").update(op).update("\0").update(json).digest("hex");
}
function positive(n: number) {
  if (!Number.isSafeInteger(n) || n < 1) throw new TypedError("E_VALIDATION", "会话修订无效");
}

export interface ConversationAnswerInput {
  mode: ConversationMode;
  profile: string;
  conversationId: string;
  turnId: string;
  snapshot: FixSnapshot;
  question: string;
  history: ConversationTurn[];
  signal: AbortSignal;
}
interface Options {
  file: string;
  snapshot(taskId: string, actor: AgentActor): FixSnapshot;
  profile(mode: ConversationMode): string;
  answer(input: ConversationAnswerInput): Promise<ConversationAnswer>;
  now?: () => number;
}
interface Session {
  id: string;
  owner: string;
  task: string;
  ticket: string;
  run: string;
  mode: ConversationMode;
  profile: string;
  n: number;
  archived: number;
  revision: number;
  high: number;
  active: string | null;
  at: string;
}
interface TurnRow {
  task_revision: number | null;
  id: string;
  seq: number;
  question: string;
  use_history: number;
  status: ConversationTurn["status"];
  at: string;
  answer: string | null;
  error: string | null;
}
function summary(r: Session): ConversationSummary {
  return {
    schemaVersion: 1,
    conversationId: r.id,
    taskId: r.task,
    ticketKey: r.ticket,
    agentRunId: r.run,
    mode: r.mode,
    archived: !!r.archived,
    revision: r.revision,
    requiresHistory: r.high > 0,
    updatedAt: r.at,
    ...(r.active ? { activeTurnId: r.active } : {}),
  };
}
function turn(r: TurnRow): ConversationTurn {
  return {
    turnId: r.id,
    ...(r.task_revision !== null ? { taskRevision: r.task_revision } : {}),
    seq: r.seq,
    question: r.question,
    useHistory: !!r.use_history,
    status: r.status,
    createdAt: r.at,
    ...(r.answer ? { answer: JSON.parse(r.answer) as ConversationAnswer } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}
function page(p: { before?: number; limit?: number }) {
  const before = p.before ?? Number.MAX_SAFE_INTEGER,
    limit = p.limit ?? 20;
  if (
    !Number.isSafeInteger(before) ||
    before < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 20
  )
    throw new TypedError("E_VALIDATION", "无效的会话游标或分页范围");
  return { before, limit };
}
function fields(data: object, known: readonly string[]) {
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    Object.keys(data).some((k) => !known.includes(k))
  )
    throw new TypedError("E_VALIDATION", "未知会话字段");
}
const mismatch = () => new TypedError("E_CONFLICT", "会话版本、任务绑定或状态已变化，请刷新后重试");
const unavailable = () => new TypedError("E_NOT_FOUND", "会话不存在或不可访问");
const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
function validateAnswer(a: ConversationAnswer, s: FixSnapshot): ConversationAnswer {
  fields(a, ["text", "citations", "suggestedStage"]);
  validateText(a.text, 12 * 1024);
  if (
    !Array.isArray(a.citations) ||
    a.citations.length > 32 ||
    (a.suggestedStage !== undefined &&
      !["repair", "deliver", "transition"].includes(a.suggestedStage))
  )
    throw invalidContent();
  const accepted: ConversationAnswer = {
    text: a.text,
    citations: a.citations.map((c) => {
      fields(c, ["kind", "id", "sha256", "quote"]);
      if (c.kind === "report") {
        if (!s.report || c.id !== "report" || c.sha256 !== sha256(s.report)) throw invalidContent();
      } else if (
        c.kind !== "evidence" ||
        !s.evidence.some((e) => e.id === c.id && e.sha256 === c.sha256)
      )
        throw invalidContent();
      if (c.quote !== undefined) {
        validateText(c.quote, 512);
        if (!s.report?.includes(c.quote)) throw invalidContent();
      }
      return { ...c };
    }),
    ...(a.suggestedStage ? { suggestedStage: a.suggestedStage } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(accepted)) > 24 * 1024) throw invalidContent();
  return accepted;
}

/** Owner-only store. All asynchronous work begins after the send acceptance commits. */
export class JiraFixConversationService {
  private readonly db: DatabaseSync;
  private readonly flights = new Map<string, { abort: AbortController; done: Promise<void> }>();
  // If the final transaction fails, do not fabricate a terminal fact in RAM. Reads of
  // that conversation fail closed until this owner can persist an interruption, or reboots.
  private readonly unresolved = new Set<string>();
  private closed = false;
  private closeJob?: Promise<void>;
  constructor(private readonly options: Options) {
    fs.mkdirSync(path.dirname(options.file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(options.file) && !fs.lstatSync(options.file).isFile())
      throw new TypedError("E_PERMISSION", "不安全的会话存储");
    this.db = new DatabaseSync(options.file);
    fs.chmodSync(options.file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS conversation_session(n INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,
        task TEXT NOT NULL,ticket TEXT NOT NULL,run TEXT NOT NULL,mode TEXT NOT NULL,profile TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL, high INTEGER NOT NULL DEFAULT 0,active TEXT,at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS conversation_owner_task ON conversation_session(owner,task,n);
      CREATE TABLE IF NOT EXISTS conversation_turn(id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES conversation_session(id),
        seq INTEGER NOT NULL,question TEXT NOT NULL,use_history INTEGER NOT NULL,status TEXT NOT NULL,at TEXT NOT NULL,answer TEXT,error TEXT,
        UNIQUE(session,seq));
      CREATE TABLE IF NOT EXISTS conversation_command(owner TEXT NOT NULL,key TEXT NOT NULL,sig TEXT NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(owner,key));`);
    if (
      !this.db
        .prepare("PRAGMA table_info(conversation_turn)")
        .all()
        .some((row) => row.name === "task_revision")
    )
      this.db.exec("ALTER TABLE conversation_turn ADD COLUMN task_revision INTEGER");
    this.tx(() => {
      this.db
        .prepare(
          "UPDATE conversation_turn SET status='interrupted',error='宿主重启，未重放上一轮' WHERE status='running'",
        )
        .run();
      this.db
        .prepare(
          "UPDATE conversation_session SET revision=revision+1,active=NULL,at=? WHERE active IS NOT NULL",
        )
        .run(this.now());
    });
  }
  private now() {
    return new Date((this.options.now ?? Date.now)()).toISOString();
  }
  private check(actor: AgentActor, mutation = false) {
    member(actor, mutation);
    if (this.closed) throw new TypedError("E_CONFLICT", "会话宿主已关闭");
  }
  private tx<T>(f: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = f();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private lookup(id: string, actor: AgentActor): Session {
    const row = this.db
      .prepare("SELECT * FROM conversation_session WHERE id=? AND owner=?")
      .get(identifier(id), actor.id);
    if (!row) throw unavailable();
    if (this.unresolved.has(id)) {
      this.reconcileInterrupted(id);
      // Recovery may have just cleared active. Do not synthesize a session revision.
      return this.db
        .prepare("SELECT * FROM conversation_session WHERE id=? AND owner=?")
        .get(id, actor.id) as unknown as Session;
    }
    return row as unknown as Session;
  }
  private duplicate(actor: AgentActor, cmd: string, sig: string): ConversationReceipt | undefined {
    const row = this.db
      .prepare("SELECT sig,receipt FROM conversation_command WHERE owner=? AND key=?")
      .get(actor.id, identifier(cmd));
    if (!row) return undefined;
    if (row.sig !== sig) throw new TypedError("E_CONFLICT", "同一会话命令标识不能换用其他输入");
    return JSON.parse(String(row.receipt)) as ConversationReceipt;
  }
  private save(actor: AgentActor, sig: string, receipt: ConversationReceipt): ConversationReceipt {
    this.db
      .prepare("INSERT INTO conversation_command VALUES (?,?,?,?)")
      .run(actor.id, receipt.commandId, sig, JSON.stringify(receipt));
    return receipt;
  }
  create(p: ConversationCreate, actor: AgentActor): ConversationReceipt {
    this.check(actor, true);
    fields(p, ["taskId", "commandId", "mode"]);
    identifier(p.taskId);
    const mode = p.mode ?? "evidence";
    if (mode !== "evidence" && mode !== "local-model") throw invalidContent();
    const sig = digest("create", { ...p, mode }),
      prev = this.duplicate(actor, p.commandId, sig);
    if (prev) return prev;
    const s = this.options.snapshot(p.taskId, actor);
    if (s.taskId !== p.taskId || !s.ticketKey || !s.agentRunId) throw mismatch();
    const profile = this.bound(mode);
    const conversationId = `conversation-${randomUUID()}`;
    return this.tx(() => {
      this.db
        .prepare(
          "INSERT INTO conversation_session(id,owner,task,ticket,run,mode,profile,revision,at) VALUES (?,?,?,?,?,?,?,1,?)",
        )
        .run(
          conversationId,
          actor.id,
          s.taskId,
          s.ticketKey,
          s.agentRunId,
          mode,
          profile,
          this.now(),
        );
      return this.save(actor, sig, {
        schemaVersion: 1,
        conversationId,
        commandId: p.commandId,
        acceptedRevision: 1,
      });
    });
  }
  private bound(mode: ConversationMode): string {
    let binding: string;
    try {
      binding = this.options.profile(mode);
    } catch {
      throw new TypedError("E_CONFLICT", "所选只读提供方的绑定不可用");
    }
    if (typeof binding !== "string" || !binding || binding.length > 512)
      throw new TypedError("E_CONFLICT", "无效的只读提供方绑定");
    return binding;
  }
  list(p: ConversationList, actor: AgentActor): ConversationListPage {
    this.check(actor);
    fields(p, ["taskId", "before", "limit"]);
    identifier(p.taskId);
    const { limit, before } = page(p);
    if (this.unresolved.size)
      for (const row of this.db
        .prepare(
          "SELECT id FROM conversation_session WHERE owner=? AND task=? AND active IS NOT NULL",
        )
        .all(actor.id, p.taskId))
        this.reconcileInterrupted(String(row.id));
    const data = this.db
      .prepare(
        "SELECT * FROM conversation_session WHERE owner=? AND task=? AND n<? ORDER BY n DESC LIMIT ?",
      )
      .all(actor.id, p.taskId, before, limit + 1) as unknown as Session[];
    const rows = data.slice(0, limit);
    return {
      sessions: rows.map(summary),
      ...(data.length > limit ? { nextBefore: rows.at(-1)!.n } : {}),
    };
  }
  get(p: ConversationGet, actor: AgentActor): ConversationView {
    this.check(actor);
    fields(p, ["conversationId", "before", "limit"]);
    const r = this.lookup(p.conversationId, actor),
      { limit, before } = page(p);
    const data = this.db
      .prepare(
        "SELECT * FROM conversation_turn WHERE session=? AND seq<? ORDER BY seq DESC LIMIT ?",
      )
      .all(r.id, before, limit + 1) as unknown as TurnRow[];
    const rows = data.slice(0, limit).reverse();
    return {
      session: summary(r),
      turns: rows.map(turn),
      ...(data.length > limit ? { nextBefore: rows[0].seq } : {}),
    };
  }
  send(p: ConversationSend, actor: AgentActor): ConversationReceipt {
    this.check(actor, true);
    fields(p, ["conversationId", "expectedRevision", "commandId", "question", "useHistory"]);
    const r = this.lookup(p.conversationId, actor);
    if (r.mode === "local-model" && !actor.capabilities.includes("approve"))
      throw new TypedError("E_PERMISSION", "模型回答需要当前入口的 approve 权限");
    const question = validateText(p.question, 4096);
    if (question.length > 2048) throw invalidContent();
    positive(p.expectedRevision);
    if (p.useHistory !== undefined && typeof p.useHistory !== "boolean") throw invalidContent();
    const useHistory = p.useHistory === true,
      sig = digest("send", { ...p, useHistory }),
      prev = this.duplicate(actor, p.commandId, sig);
    if (prev) return prev;
    if (r.revision !== p.expectedRevision || r.active || r.archived || (r.high > 0 && !useHistory))
      throw mismatch();
    if (this.flights.size >= 8) throw new TypedError("E_CONFLICT", "只读回合并发额度已满");
    if (r.high >= 1000) throw new TypedError("E_CONFLICT", "本会话已达到回合上限，可创建新会话");
    if (this.bound(r.mode) !== r.profile) throw mismatch();
    const observed = this.options.snapshot(r.task, actor);
    if (
      observed.taskId !== r.task ||
      observed.agentRunId !== r.run ||
      observed.ticketKey !== r.ticket
    )
      throw mismatch();
    // Only published facts enter the answer context. Never pass an M2 pending intent, approval
    // digest, control affordance or an accidentally extended host DTO to an answer provider.
    const s: FixSnapshot = {
      schemaVersion: 1,
      taskId: r.task,
      agentRunId: r.run,
      ticketKey: r.ticket,
      phase: observed.phase,
      revision: observed.revision,
      updatedAt: observed.updatedAt,
      highWatermark: observed.highWatermark,
      evidence: observed.evidence.map(({ id, sha256 }) => ({ id, sha256 })),
      ...(observed.summary !== undefined ? { summary: observed.summary } : {}),
      ...(observed.report !== undefined ? { report: observed.report } : {}),
      ...(observed.error
        ? { error: { code: observed.error.code, message: observed.error.message } }
        : {}),
    };
    positive(s.revision);
    const turns = useHistory ? this.history(r.id) : [];
    const turnId = `turn-${randomUUID()}`,
      revision = r.revision + 1,
      at = this.now();
    const receipt = this.tx(() => {
      const changed = this.db
        .prepare(
          "UPDATE conversation_session SET revision=?,active=?,high=high+1,at=? WHERE id=? AND owner=? AND revision=? AND archived=0 AND active IS NULL",
        )
        .run(revision, turnId, at, r.id, actor.id, r.revision);
      if (changed.changes !== 1) throw mismatch();
      this.db
        .prepare(
          "INSERT INTO conversation_turn(id,session,seq,question,use_history,status,at,task_revision) VALUES (?,?,?,?,?,'running',?,?)",
        )
        .run(turnId, r.id, r.high + 1, question, useHistory ? 1 : 0, at, s.revision);
      return this.save(actor, sig, {
        schemaVersion: 1,
        conversationId: r.id,
        commandId: p.commandId,
        turnId,
        acceptedRevision: revision,
      });
    });
    const abort = new AbortController();
    const done = Promise.resolve()
      .then(() => this.execute(r, turnId, question, s, turns, abort))
      .catch(() => {
        // Async finalization is independent of its original IPC caller. Never leave an unhandled rejection.
        this.unresolved.add(r.id);
        try {
          this.reconcileInterrupted(r.id);
        } catch {
          /* No success projection, retry settling on authorized read/reopen. */
        }
      })
      .finally(() => this.flights.delete(turnId));
    this.flights.set(turnId, { abort, done });
    return receipt;
  }
  private reconcileInterrupted(id: string) {
    if (!this.unresolved.has(id)) return;
    try {
      this.tx(() => {
        this.db
          .prepare(
            "UPDATE conversation_turn SET status='interrupted',answer=NULL,error='回合结果未能持久化；未重放' WHERE session=? AND status='running'",
          )
          .run(id);
        this.db
          .prepare(
            "UPDATE conversation_session SET active=NULL,revision=revision+1,at=? WHERE id=? AND active IS NOT NULL",
          )
          .run(this.now(), id);
      });
      this.unresolved.delete(id);
    } catch {
      throw new TypedError("E_SERVER", "无法确认回合结算；未重放，请待存储恢复后刷新");
    }
  }
  private history(session: string) {
    const data = this.db
      .prepare(
        "SELECT * FROM conversation_turn WHERE session=? AND status='completed' ORDER BY seq DESC LIMIT 8",
      )
      .all(session) as unknown as TurnRow[];
    let bytes = 0;
    const items: ConversationTurn[] = [];
    for (const row of data) {
      const item = turn(row);
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (bytes > 24 * 1024) break;
      items.unshift(item);
    }
    return items;
  }
  private async execute(
    r: Session,
    id: string,
    question: string,
    snapshot: FixSnapshot,
    history: ConversationTurn[],
    abort: AbortController,
  ) {
    let answer: ConversationAnswer | undefined;
    let failure = "未取得可验证的只读答案。";
    let status: "completed" | "failed" | "interrupted" = "failed";
    let cancel: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const interrupted = new Promise<never>((_, reject) => {
        cancel = () => reject(new Error("stopped"));
        abort.signal.addEventListener("abort", cancel, { once: true });
      });
      abort.signal.throwIfAborted();
      if (this.bound(r.mode) !== r.profile) throw mismatch();
      timer = setTimeout(() => abort.abort(), 120_000);
      const out = await Promise.race([
        interrupted,
        this.options.answer({
          mode: r.mode,
          profile: r.profile,
          conversationId: r.id,
          turnId: id,
          snapshot: structuredClone(snapshot),
          question,
          history,
          signal: abort.signal,
        }),
      ]);
      abort.signal.throwIfAborted();
      if (this.bound(r.mode) !== r.profile) throw mismatch();
      answer = validateAnswer(out, snapshot);
      status = "completed";
    } catch (cause) {
      status = abort.signal.aborted ? "interrupted" : "failed";
      // Only an allowlisted typed category reaches storage; never trust arbitrary error messages.
      if (cause instanceof TypedError) {
        if (cause.code === "E_PERMISSION")
          failure = "没有有效的宿主原生授权（不可用、已拒绝或已过期）。";
        else if (cause.code === "E_CONFLICT")
          failure = "绑定的提供方或任务快照发生变化；没有自动切换或重试。";
        else if (cause.code === "E_VALIDATION" || cause.code === "E_PAYLOAD_TOO_LARGE")
          failure = "回答格式、证据引用或大小未通过验证。";
        else if (cause.code === "E_SERVER")
          failure = "只读提供方不可用或不支持本次回答；没有改用其他提供方。";
      }
    } finally {
      if (cancel) abort.signal.removeEventListener("abort", cancel);
      if (timer) clearTimeout(timer);
    }
    const error =
      status === "completed"
        ? null
        : status === "interrupted"
          ? "回合已中断；不会自动重放"
          : failure;
    this.tx(() => {
      const hit = this.db
        .prepare(
          "UPDATE conversation_turn SET status=?,answer=?,error=? WHERE session=? AND id=? AND status='running'",
        )
        .run(status, answer ? JSON.stringify(answer) : null, error, r.id, id);
      if (hit.changes === 1)
        this.db
          .prepare(
            "UPDATE conversation_session SET revision=revision+1,active=NULL,at=? WHERE id=? AND active=?",
          )
          .run(this.now(), r.id, id);
    });
  }
  archive(p: ConversationChange, actor: AgentActor): ConversationReceipt {
    this.check(actor, true);
    fields(p, ["conversationId", "commandId", "expectedRevision"]);
    positive(p.expectedRevision);
    const r = this.lookup(p.conversationId, actor),
      sig = digest("archive", p),
      prev = this.duplicate(actor, p.commandId, sig);
    if (prev) return prev;
    if (r.revision !== p.expectedRevision || r.archived || r.active) throw mismatch();
    return this.tx(() => {
      const hit = this.db
        .prepare(
          "UPDATE conversation_session SET archived=1,revision=revision+1,at=? WHERE id=? AND revision=? AND active IS NULL AND archived=0",
        )
        .run(this.now(), r.id, r.revision);
      if (hit.changes !== 1) throw mismatch();
      return this.save(actor, sig, {
        schemaVersion: 1,
        commandId: p.commandId,
        conversationId: r.id,
        acceptedRevision: r.revision + 1,
      });
    });
  }
  close(): Promise<void> {
    if (!this.closeJob) {
      this.closed = true;
      for (const { abort } of this.flights.values()) abort.abort();
      this.closeJob = Promise.allSettled([...this.flights.values()].map((f) => f.done)).then(() => {
        this.db.close();
      });
    }
    return this.closeJob;
  }
}
