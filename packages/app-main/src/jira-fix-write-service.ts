import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hasTaskDeliveryBarrier, setupTaskDeliveryLedger } from "./task-jira-delivery";
import { approvalPayloadHash, GateManager } from "@jira/task-core";
import {
  TypedError,
  type FixSnapshot,
  type FixWriteStage,
  type FixWritePlan,
  type FixWritePlanRequest,
  type FixWriteExecuteRequest,
  type FixWriteStatus,
  type FixWriteReceipt,
} from "@jira/shared-ipc";
import type { AgentActor } from "./agent-run-service";
import type {
  FixWriteContext,
  FixWriteEffect,
  FixWritePrepared,
  JiraFixWritePort,
  FixStepProof,
} from "./jira-fix-write-port";

const stages: Record<FixWriteStage, FixWriteEffect[]> = {
  repair: ["repair"],
  deliver: ["commit", "record", "comment"],
  transition: ["transition"],
};
const gates = { repair: "G1", deliver: "G2", transition: "G4" } as const;
const hash = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/;
type Row = {
  id: string;
  task: string;
  ticket: string;
  repo: string;
  site: string;
  stage: FixWriteStage;
  kind: FixWriteEffect;
  digest: string;
  status: FixWriteReceipt["status"];
  summary: string;
  at: string;
  proof: string | null;
  bound_payload: string | null;
  attempted: number;
};
interface Options {
  file: string;
  snapshot: (taskId: string, actor: AgentActor) => FixSnapshot;
  port?: JiraFixWritePort;
  confirm?: (plan: FixWritePlan) => Promise<boolean>;
  now?: () => number;
  ttlMs?: number;
}
const gitHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const isHash = (value: unknown, regex: RegExp) => typeof value === "string" && regex.test(value);
function publicProof(
  effect: FixWriteEffect,
  p: Record<string, unknown>,
  operationId: string,
): string {
  if (effect === "repair") {
    const v = p.verified as
      | {
          binding?: unknown;
          workspaceId?: unknown;
          baseHead?: unknown;
          patchSha256?: unknown;
          tree?: unknown;
          verification?: { passed?: boolean; commandSha256?: string }[];
        }
      | undefined;
    if (
      v &&
      isHash(p.binding, hash) &&
      isHash(v.binding, hash) &&
      typeof v.workspaceId === "string" &&
      isHash(v.baseHead, gitHash) &&
      isHash(v.patchSha256, hash) &&
      isHash(v.tree, gitHash) &&
      Array.isArray(v.verification) &&
      v.verification.length &&
      v.verification.every((t) => t?.passed === true && isHash(t.commandSha256, hash))
    )
      return `已验证隔离补丁 ${v.patchSha256}；通过 ${v.verification.length} 项本地验证`;
  } else if (
    effect === "commit" &&
    isHash(p.commitSha, gitHash) &&
    isHash(p.parent, gitHash) &&
    isHash(p.tree, gitHash) &&
    p.operationId === operationId
  )
    return `已创建本地提交 ${p.commitSha}（不含推送）`;
  else if (
    effect === "record" &&
    isHash(p.sha256, hash) &&
    isHash(p.commitSha, gitHash) &&
    isHash(p.recordId, identifier)
  )
    return `已写修复记录 ${p.recordId}；SHA-256 ${p.sha256}`;
  else if (
    effect === "comment" &&
    isHash(p.commentId, /^[0-9]{1,64}$/) &&
    isHash(p.bodySha256, hash) &&
    isHash(p.commitSha, gitHash)
  )
    return `已确认 Jira 评论 ${p.commentId}；对应本地提交 ${p.commitSha}`;
  else if (
    effect === "transition" &&
    isHash(p.statusId, identifier) &&
    isHash(p.previousStatusId, identifier) &&
    isHash(p.commitSha, gitHash) &&
    isHash(p.releaseId, identifier)
  )
    return `已确认 Jira 状态 ${p.previousStatusId} → ${p.statusId}；交付依据 ${p.releaseId}`;
  throw new Error("Missing exact operation proof");
}
/** A sender's successful transport response cannot substitute another task's commit or a different verified patch. */
function verifyChain(
  effect: FixWriteEffect,
  result: Record<string, unknown>,
  taskId: string,
  previous: FixStepProof[],
  patch?: string,
): void {
  const verified = previous.find((p) => p.effect === "repair")?.proof.verified as
    { baseHead?: string; tree?: string } | undefined;
  const commit = previous.find((p) => p.effect === "commit")?.proof;
  if (
    effect === "repair" &&
    (!patch || (result.verified as { patchSha256?: string })?.patchSha256 !== patch)
  )
    throw new Error("Different verified patch");
  if (
    effect === "commit" &&
    (!verified || result.parent !== verified.baseHead || result.tree !== verified.tree)
  )
    throw new Error("Unverified commit");
  if (
    ["record", "comment", "transition"].includes(effect) &&
    (!commit || result.commitSha !== commit.commitSha)
  )
    throw new Error("Unbound commit");
  if (effect === "record" && result.recordId !== taskId) throw new Error("Wrong repair record");
}
interface Lease {
  owner: string;
  bodyHash: string;
  plan: FixWritePlan;
  expires: number;
}
interface Available {
  snap: FixSnapshot;
  previous: FixStepProof[];
  prep: FixWritePrepared;
  revision: number;
  blockers: string[];
  bodyHash: string;
}
const confirmExpired = () => new TypedError("E_GATE_REQUIRED", "预览或原生确认已失效；未授权发送");
function fail(msg: string): never {
  throw new TypedError("E_CONFLICT", msg);
}
function checkActor(actor: AgentActor, write = false) {
  if (
    !actor?.id ||
    !actor.capabilities.includes("read") ||
    (write && !actor.capabilities.includes("approve"))
  )
    throw new TypedError("E_PERMISSION", "当前入口没有所需的读取或审批权限");
}
function proofJson(value: Record<string, unknown>): string {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Missing effect proof");
  const s = JSON.stringify(value);
  if (s === "{}" || Buffer.byteLength(s) > 128 * 1024) throw new Error("Invalid effect proof");
  return s;
}
function safeReview(s: string) {
  // Reject, never silently edit, an exact patch or action that would expose obvious local secrets.
  return !/(?:-----BEGIN [^-]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/-]{8,}|(?:ghp_|github_pat_|sk-)[A-Za-z0-9_]{16,}|https?:\/\/[^\s/@]+:[^\s/@]+@|(?:file:\/\/|\/Users\/[^\s/]+\/|\/home\/[^\s/]+\/|[A-Z]:\\Users\\))/i.test(
    s,
  );
}
function visible(s: unknown, max: number): s is string {
  return (
    typeof s === "string" &&
    !!s.trim() &&
    Buffer.byteLength(s) <= max &&
    // eslint-disable-next-line no-control-regex -- reject non-printing approval text
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(s)
  );
}
export class JiraFixWriteService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly leases = new Map<string, Lease>();
  private readonly active = new Map<
    string,
    {
      task: string;
      ticket: string;
      repo: string;
      site: string;
      sig: string;
      job: Promise<FixWriteStatus>;
    }
  >();
  private readonly probes = new Map<string, Promise<void>>();
  private readonly probedAt = new Map<string, number>();
  private readonly readers = new Set<Promise<unknown>>();
  private closed = false;
  private closing = false;
  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
    fs.mkdirSync(path.dirname(options.file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(options.file) && fs.lstatSync(options.file).isSymbolicLink())
      throw new TypedError("E_PERMISSION", "Unsafe write ledger");
    this.db = new DatabaseSync(options.file);
    fs.chmodSync(options.file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS fix_write_revision(task TEXT PRIMARY KEY,n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS fix_write_command(owner TEXT NOT NULL,key TEXT NOT NULL,task TEXT NOT NULL,sig TEXT NOT NULL,gate TEXT NOT NULL,PRIMARY KEY(owner,key));
      CREATE TABLE IF NOT EXISTS fix_write_effect(id TEXT PRIMARY KEY,task TEXT NOT NULL,ticket TEXT NOT NULL,repo TEXT NOT NULL,site TEXT NOT NULL,
        stage TEXT NOT NULL,kind TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,summary TEXT NOT NULL,at TEXT NOT NULL,proof TEXT,
        attempted INTEGER NOT NULL,owner TEXT NOT NULL,command TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS fix_effect_task ON fix_write_effect(task);
      CREATE INDEX IF NOT EXISTS fix_effect_barrier ON fix_write_effect(status,ticket,repo);`);
    setupTaskDeliveryLedger(this.db);
    if (
      !this.db
        .prepare("PRAGMA table_info(fix_write_effect)")
        .all()
        .some((row) => row.name === "bound_payload")
    )
      this.db.exec("ALTER TABLE fix_write_effect ADD COLUMN bound_payload TEXT");
    // Only the existing exclusive application owner instantiates this service.
    this.tx(() => {
      const rows = this.db
        .prepare(
          "SELECT DISTINCT task FROM fix_write_effect WHERE status IN ('executing','planned')",
        )
        .all() as { task: string }[];
      this.db
        .prepare(
          "UPDATE fix_write_effect SET status='outcome_unknown',summary='宿主中断；发送结果待对账',at=? WHERE status='executing'",
        )
        .run(this.stamp());
      this.db
        .prepare(
          "UPDATE fix_write_effect SET status='failed',summary='宿主已中断；此步骤未发送',at=? WHERE status='planned'",
        )
        .run(this.stamp());
      for (const row of rows) this.bump(row.task);
    });
  }
  private tx<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const v = work();
      this.db.exec("COMMIT");
      return v;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private stamp() {
    return new Date(this.now()).toISOString();
  }
  private bump(task: string) {
    this.db
      .prepare("INSERT INTO fix_write_revision VALUES (?,1) ON CONFLICT(task) DO UPDATE SET n=n+1")
      .run(task);
  }
  private rows(task: string): Row[] {
    return this.db
      .prepare("SELECT * FROM fix_write_effect WHERE task=? ORDER BY rowid")
      .all(task) as unknown as Row[];
  }
  private revision(s: FixSnapshot) {
    return (
      s.revision +
      Number(this.db.prepare("SELECT n FROM fix_write_revision WHERE task=?").get(s.taskId)?.n ?? 0)
    );
  }
  private proofs(rows: Row[]): FixStepProof[] {
    return rows
      .filter((r) => r.status === "completed")
      .map((r) => ({
        operationId: r.id,
        effect: r.kind,
        digest: r.digest,
        proof: JSON.parse(r.proof!),
      }));
  }
  private phase(rows: Row[], s: FixSnapshot) {
    if (rows.some((r) => r.status === "outcome_unknown")) return "outcome_unknown";
    if (rows.some((r) => r.status === "executing" || r.status === "planned")) return "executing";
    const done = new Set(this.proofs(rows).map((r) => r.effect));
    if (done.has("transition")) return "transitioned";
    if (rows.some((r) => r.status === "failed" && r.attempted && !done.has(r.kind)))
      return "failed";
    if (["commit", "record", "comment"].every((k) => done.has(k as FixWriteEffect)))
      return "completed_local";
    if (done.has("commit") || done.has("record")) return "partial";
    return done.has("repair") ? "verified_local" : s.phase;
  }
  private snapshot(task: string, a: AgentActor) {
    checkActor(a);
    if (this.closing) throw new TypedError("E_CONFLICT", "宿主正在关闭");
    return this.options.snapshot(task, a);
  }
  private statusView(s: FixSnapshot): FixWriteStatus {
    const rows = this.rows(s.taskId),
      phase = this.phase(rows, s);
    return {
      schemaVersion: 1,
      taskId: s.taskId,
      revision: this.revision(s),
      phase,
      receipts: rows.slice(-256).map((r) => ({
        id: r.id,
        stage: r.stage,
        effect: r.kind,
        status: r.status,
        summary: r.summary,
        at: r.at,
      })),
      blockers: phase === "outcome_unknown" ? ["已有发送结果未知；只允许查询对账，禁止重发"] : [],
    };
  }
  private barrier(s: FixSnapshot, p: FixWritePrepared) {
    return hasTaskDeliveryBarrier(this.db, s.ticketKey, p.repoKey) || !!this.db
      .prepare(
        "SELECT 1 FROM fix_write_effect WHERE status IN ('outcome_unknown','executing','planned') AND (task=? OR ticket=? OR repo=?) LIMIT 1",
      )
      .get(s.taskId, s.ticketKey, p.repoKey);
  }
  private prerequisites(s: FixSnapshot, stage: FixWriteStage, rows: Row[]): string[] {
    if (s.phase !== "analyzed") return ["只有已完成分析的任务才能进入写阶段"];
    const done = new Set(this.proofs(rows).map((r) => r.effect));
    if (stages[stage].every((k) => done.has(k))) return ["本阶段已经完成，不会重复发送"];
    if (rows.some((r) => r.stage === stage && r.status === "failed" && r.attempted))
      return ["该阶段曾在发送后确定失败，禁止自动重试"];
    if (stage === "deliver" && !done.has("repair")) return ["缺少本任务已验证的隔离补丁"];
    if (stage === "transition" && !stages.deliver.every((k) => done.has(k)))
      return ["缺少本任务已确认的本地提交、记录或评论"];
    return [];
  }
  private async prepare(req: FixWritePlanRequest, actor: AgentActor): Promise<Available> {
    const s = this.snapshot(req.taskId, actor),
      rows = this.rows(s.taskId),
      revision = this.revision(s),
      previous = this.proofs(rows);
    let blockers = this.prerequisites(s, req.stage, rows);
    let prep: FixWritePrepared = { repoKey: "", siteKey: "", steps: [] };
    if (!this.options.port) blockers.push("宿主未启用该写适配器");
    if (!blockers.length) {
      try {
        prep = await this.options.port!.prepare({ snapshot: s, stage: req.stage, previous });
        if (prep.blockers?.length)
          blockers = prep.blockers.filter((v) => visible(v, 1024) && safeReview(v)).slice(0, 16);
        if (prep.blockers?.length && !blockers.length) blockers.push("未满足写适配器准入条件");
        if (blockers.length) prep = { repoKey: "", siteKey: "", steps: [] };
        if (!blockers.length) {
          if (
            !visible(prep.repoKey, 1024) ||
            !visible(prep.siteKey, 1024) ||
            !Array.isArray(prep.steps) ||
            prep.steps.length !== stages[req.stage].length ||
            prep.steps.some(
              (step, i) =>
                step.effect !== stages[req.stage][i] ||
                !hash.test(step.digest) ||
                !visible(step.display, 32768),
            ) ||
            (prep.scope &&
              (!Array.isArray(prep.scope) ||
                prep.scope.length > 128 ||
                prep.scope.some((x) => !visible(x, 2048))))
          )
            throw new Error("Invalid write binding");
          if (req.stage === "repair" && !prep.patch) throw new Error("Missing patch");
          if (
            prep.patch &&
            (!visible(prep.patch.diff, 256 * 1024) ||
              !Array.isArray(prep.patch.files) ||
              !prep.patch.files.length ||
              prep.patch.files.length > 128 ||
              prep.patch.files.some(
                (f) => !visible(f, 1024) || path.isAbsolute(f) || f.split(/[\\/]/).includes(".."),
              ) ||
              createHash("sha256").update(prep.patch.diff).digest("hex") !== prep.patch.sha256)
          )
            throw new Error("Missing complete patch");
          if (req.stage === "transition" && !identifier.test(prep.transitionId ?? ""))
            throw new Error("Missing exact transition");
          if (
            prep.steps.some((v) => !safeReview(v.display)) ||
            prep.scope?.some((v) => !safeReview(v)) ||
            (prep.patch &&
              (!safeReview(prep.patch.diff) || prep.patch.files.some((v) => !safeReview(v))))
          )
            throw new Error("Unsafe review content");
          for (const step of prep.steps) {
            const known = previous.find((p) => p.effect === step.effect);
            if (known && known.digest !== step.digest)
              blockers.push("已完成步骤与当前请求不匹配，禁止重复执行");
          }
          if (this.barrier(s, prep)) blockers.push("本工单或仓库已有未结算的写操作");
        }
      } catch {
        blockers = ["无法生成完整且可信的预览，禁止发送"];
        prep = { repoKey: "", siteKey: "", steps: [] };
      }
    }
    if (this.revision(s) !== revision) blockers.push("预览期间状态已变化，请刷新");
    const bodyHash = approvalPayloadHash({
      task: s.taskId,
      ticket: s.ticketKey,
      run: s.agentRunId,
      evidence: s.evidence,
      revision,
      stage: req.stage,
      repo: prep.repoKey,
      site: prep.siteKey,
      steps: prep.steps,
      scope: prep.scope,
      patch: prep.patch,
      transition: prep.transitionId,
    });
    return { snap: s, previous, prep, revision, blockers, bodyHash };
  }
  private view(req: FixWritePlanRequest, a: Available, actor: AgentActor): FixWritePlan {
    const blockers = [...a.blockers];
    if (!actor.capabilities.includes("approve")) blockers.push("当前入口未授予审批权限");
    if (!this.options.confirm) blockers.push("缺少 owner 原生人工确认");
    return {
      schemaVersion: 1,
      taskId: req.taskId,
      ticketKey: a.snap.ticketKey,
      stage: req.stage,
      revision: a.revision,
      canExecute: !blockers.length,
      blockers,
      actions: a.prep.steps.map((k) => k.display),
      ...(a.prep.scope ? { scope: a.prep.scope } : {}),
      ...(a.prep.patch ? { patch: a.prep.patch } : {}),
    };
  }
  plan(req: FixWritePlanRequest, actor: AgentActor): Promise<FixWritePlan> {
    return this.track(this.makePlan(req, actor));
  }
  private async makePlan(req: FixWritePlanRequest, actor: AgentActor) {
    const a = await this.prepare(req, actor),
      plan = this.view(req, a, actor);
    if (!plan.canExecute) return plan;
    const now = this.now();
    for (const [k, v] of this.leases) if (v.expires <= now) this.leases.delete(k);
    for (const v of this.leases.values())
      if (v.bodyHash === a.bodyHash && v.owner === actor.id) return structuredClone(v.plan);
    if (this.leases.size >= 256) this.leases.delete(this.leases.keys().next().value!);
    const expires = now + Math.min(180_000, Math.max(1, this.options.ttlMs ?? 120_000));
    const intentHash = approvalPayloadHash({
      nonce: randomUUID(),
      owner: actor.id,
      body: a.bodyHash,
      expires,
    });
    const approved = { ...plan, intentHash, expiresAt: new Date(expires).toISOString() };
    this.leases.set(intentHash, {
      plan: structuredClone(approved),
      bodyHash: a.bodyHash,
      expires,
      owner: actor.id,
    });
    return approved;
  }
  execute(req: FixWriteExecuteRequest, actor: AgentActor): Promise<FixWriteStatus> {
    return this.track(this.admit(req, actor));
  }
  private async admit(req: FixWriteExecuteRequest, actor: AgentActor): Promise<FixWriteStatus> {
    checkActor(actor, true);
    const s = this.snapshot(req.taskId, actor);
    if (!identifier.test(req.commandId) || !hash.test(req.intentHash))
      throw new TypedError("E_VALIDATION", "无效的执行请求");
    const sig = approvalPayloadHash(req),
      key = JSON.stringify([actor.id, req.commandId]);
    const active = this.active.get(key);
    if (active) {
      if (active.sig !== sig) fail("命令身份冲突");
      return active.job;
    }
    const stored = this.db
      .prepare("SELECT sig FROM fix_write_command WHERE owner=? AND key=?")
      .get(actor.id, req.commandId);
    if (stored) {
      if (stored.sig !== sig) fail("命令身份冲突");
      return this.statusView(s);
    }
    const lease = this.leases.get(req.intentHash);
    if (
      !lease ||
      lease.owner !== actor.id ||
      lease.plan.taskId !== req.taskId ||
      lease.plan.stage !== req.stage ||
      lease.expires <= this.now() ||
      lease.plan.revision !== req.expectedRevision ||
      this.revision(s) !== req.expectedRevision
    )
      throw confirmExpired();
    const a = await this.prepare(req, actor);
    // An await above may have admitted another command. Never create a second dialog or stage sender.
    const winner = this.active.get(key);
    if (winner) {
      if (winner.sig !== sig) fail("命令身份冲突");
      return winner.job;
    }
    const accepted = this.db
      .prepare("SELECT sig FROM fix_write_command WHERE owner=? AND key=?")
      .get(actor.id, req.commandId);
    if (accepted) {
      if (accepted.sig !== sig) fail("命令身份冲突");
      return this.statusView(s);
    }
    if (a.blockers.length || a.bodyHash !== lease.bodyHash || !this.options.confirm)
      throw confirmExpired();
    for (const f of this.active.values())
      if (f.task === s.taskId || f.ticket === s.ticketKey || f.repo === a.prep.repoKey)
        fail("工单或仓库正在处理另一项审批/发送");
    const job = Promise.resolve().then(() => this.run(req, actor, lease, sig));
    this.active.set(key, {
      task: s.taskId,
      ticket: s.ticketKey,
      repo: a.prep.repoKey,
      site: a.prep.siteKey,
      sig,
      job,
    });
    try {
      return await job;
    } finally {
      this.active.delete(key);
    }
  }
  private async run(req: FixWriteExecuteRequest, actor: AgentActor, lease: Lease, sig: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const allowed = await Promise.race([
        this.options.confirm!(structuredClone(lease.plan)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(confirmExpired()),
            Math.max(1, lease.expires - this.now()),
          );
        }),
      ]);
      if (!allowed) throw new TypedError("E_PERMISSION", "原生确认未通过；未发送");
    } finally {
      if (timer) clearTimeout(timer);
    }
    const a = await this.prepare(req, actor);
    if (
      this.closing ||
      a.blockers.length ||
      a.bodyHash !== lease.bodyHash ||
      lease.expires <= this.now() ||
      this.revision(a.snap) !== req.expectedRevision
    )
      throw confirmExpired();
    const binding = {
      taskId: req.taskId,
      kind: gates[req.stage],
      ticketKey: a.snap.ticketKey,
      payloadHash: req.intentHash,
      ...(a.prep.transitionId ? { transitionId: a.prep.transitionId } : {}),
    };
    const gate = new GateManager();
    const id = gate.request(
      req.taskId,
      binding.kind,
      { intentHash: req.intentHash },
      binding,
    ).approvalId;
    gate.approve(id, undefined, binding);
    const consumed = gate.consume(id, binding);
    const steps = a.prep.steps.filter((k) => !a.previous.some((p) => p.effect === k.effect));
    const accepted = steps.map((step) => ({ step, id: `fix-effect-${randomUUID()}` }));
    this.tx(() => {
      if (this.barrier(a.snap, a.prep) || this.revision(a.snap) !== req.expectedRevision)
        fail("发送前状态已变化");
      this.db
        .prepare("INSERT INTO fix_write_command VALUES (?,?,?,?,?)")
        .run(
          actor.id,
          req.commandId,
          req.taskId,
          sig,
          JSON.stringify({
            gate: consumed.kind,
            id,
            consumedAt: consumed.consumedAt,
            intentHash: req.intentHash,
            bodyHash: a.bodyHash,
            steps: a.prep.steps.map((k) => ({ effect: k.effect, digest: k.digest })),
            patchSha256: a.prep.patch?.sha256,
            transitionId: a.prep.transitionId,
          }),
        );
      for (const it of accepted)
        this.db
          .prepare(
            "INSERT INTO fix_write_effect(id,task,ticket,repo,site,stage,kind,digest,status,summary,at,proof,attempted,owner,command) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            it.id,
            req.taskId,
            a.snap.ticketKey,
            a.prep.repoKey,
            a.prep.siteKey,
            req.stage,
            it.step.effect,
            it.step.digest,
            "planned",
            "已接纳，尚未发送",
            this.stamp(),
            null,
            0,
            actor.id,
            req.commandId,
          );
      this.bump(req.taskId);
    });
    this.leases.delete(req.intentHash);
    try {
      for (const { step, id: operationId } of accepted) {
        if (this.closing || lease.expires <= this.now()) break;
        this.tx(() => {
          const claimed = this.db
            .prepare(
              "UPDATE fix_write_effect SET status='executing',attempted=1,summary='已领取发送许可',at=? WHERE id=? AND status='planned'",
            )
            .run(this.stamp(), operationId);
          if (claimed.changes !== 1) fail("步骤发送许可已被消费");
          this.bump(req.taskId);
        });
        let state: "completed" | "failed" | "outcome_unknown" = "outcome_unknown",
          proof: string | null = null,
          summary = "";
        try {
          const previous = this.proofs(this.rows(req.taskId));
          const result = await this.options.port!.send({
            snapshot: a.snap,
            stage: req.stage,
            previous: structuredClone(previous),
            prepared: a.prep,
            step,
            operationId,
            bindPayload: (sha256) => this.bindPayload(operationId, step.effect, sha256),
          });
          if (result.status === "completed") {
            this.checkBoundPayload(operationId, step.effect, result.proof);
            verifyChain(step.effect, result.proof, req.taskId, previous, lease.plan.patch?.sha256);
            summary = publicProof(step.effect, result.proof, operationId);
            proof = proofJson(result.proof);
            state = "completed";
          } else if (result.status === "failed") state = "failed";
        } catch {
          /* Any thrown error after a durable send permit is ambiguous, including persistence failures. */
        }
        this.tx(() => {
          this.db
            .prepare(
              "UPDATE fix_write_effect SET status=?,proof=?,summary=?,at=? WHERE id=? AND status='executing'",
            )
            .run(
              state,
              proof,
              state === "completed"
                ? summary
                : state === "failed"
                  ? "该步骤失败，后续步骤未发送"
                  : "发送结果未知，禁止重发",
              this.stamp(),
              operationId,
            );
          this.bump(req.taskId);
        });
        if (state !== "completed") break;
      }
    } finally {
      this.tx(() => {
        const res = this.db
          .prepare(
            "UPDATE fix_write_effect SET status='failed',summary='前序未完成，此步骤未发送',at=? WHERE owner=? AND command=? AND status='planned'",
          )
          .run(this.stamp(), actor.id, req.commandId);
        if (res.changes) this.bump(req.taskId);
      });
    }
    return this.statusView(a.snap);
  }
  private bindPayload(id: string, effect: FixWriteEffect, sha256: string): void {
    if (!["record", "comment"].includes(effect) || !hash.test(sha256))
      throw new TypedError("E_VALIDATION", "Invalid concrete write payload digest");
    // Autocommit is the send boundary: persist before touching Git/Jira/record files. Reject drift and late callbacks.
    const r = this.db
      .prepare(
        "UPDATE fix_write_effect SET bound_payload=? WHERE id=? AND kind=? AND status='executing' AND (bound_payload IS NULL OR bound_payload=?)",
      )
      .run(sha256, id, effect, sha256);
    if (r.changes !== 1) fail("实际写入内容已变化，或该步骤不再拥有发送许可");
  }
  private checkBoundPayload(
    id: string,
    effect: FixWriteEffect,
    proof: Record<string, unknown>,
  ): void {
    if (effect !== "record" && effect !== "comment") return;
    const actual = effect === "record" ? proof.sha256 : proof.bodySha256;
    const row = this.db.prepare("SELECT bound_payload FROM fix_write_effect WHERE id=?").get(id);
    if (!isHash(actual, hash) || row?.bound_payload !== actual) fail("实际前置载荷与写入回执不符");
  }
  status(req: { taskId: string }, actor: AgentActor): Promise<FixWriteStatus> {
    return this.track(this.readStatus(req, actor));
  }
  private async readStatus(req: { taskId: string }, actor: AgentActor) {
    const s = this.snapshot(req.taskId, actor),
      probe = this.options.port?.probe;
    const idle = !Array.from(this.active.values()).some((f) => f.task === s.taskId);
    if (
      idle &&
      this.rows(s.taskId).some((r) => r.status === "executing" || r.status === "planned")
    ) {
      // Final receipt persistence may have failed even though the owner survived. Do not wait for a reboot or resend.
      this.tx(() => {
        this.db
          .prepare(
            "UPDATE fix_write_effect SET status='outcome_unknown',summary='发送结算未持久化，只允许对账',at=? WHERE task=? AND status='executing'",
          )
          .run(this.stamp(), s.taskId);
        this.db
          .prepare(
            "UPDATE fix_write_effect SET status='failed',summary='宿主停止，此步骤未发送',at=? WHERE task=? AND status='planned'",
          )
          .run(this.stamp(), s.taskId);
        this.bump(s.taskId);
      });
    }
    if (probe && idle) {
      for (const row of this.rows(s.taskId).filter((r) => r.status === "outcome_unknown")) {
        const previous = this.probes.get(row.id);
        if (previous) {
          await previous;
          continue;
        }
        if (this.now() - (this.probedAt.get(row.id) ?? -Infinity) < 5000) continue;
        this.probedAt.set(row.id, this.now());
        if (this.probedAt.size > 1024) this.probedAt.delete(this.probedAt.keys().next().value!);
        const job = this.probe(s, row);
        this.probes.set(row.id, job);
        try {
          await job;
        } finally {
          this.probes.delete(row.id);
        }
      }
    }
    return this.statusView(s);
  }
  private async probe(s: FixSnapshot, row: Row) {
    const ctx: FixWriteContext = {
      snapshot: s,
      stage: row.stage,
      previous: this.proofs(this.rows(s.taskId)),
    };
    let proof: string, summary: string;
    try {
      const v = await this.options.port!.probe!({
        ...ctx,
        operationId: row.id,
        step: row.kind,
        digest: row.digest,
        repoKey: row.repo,
        siteKey: row.site,
        ...(row.bound_payload ? { boundPayloadSha256: row.bound_payload } : {}),
      });
      if (!v) return;
      const command = this.db
        .prepare(
          "SELECT c.gate FROM fix_write_effect e JOIN fix_write_command c ON c.owner=e.owner AND c.key=e.command WHERE e.id=?",
        )
        .get(row.id);
      if (!command) return;
      this.checkBoundPayload(row.id, row.kind, v.proof);
      verifyChain(
        row.kind,
        v.proof,
        s.taskId,
        ctx.previous,
        JSON.parse(String(command.gate)).patchSha256,
      );
      summary = publicProof(row.kind, v.proof, row.id);
      proof = proofJson(v.proof);
    } catch {
      return;
    }
    this.tx(() => {
      const res = this.db
        .prepare(
          "UPDATE fix_write_effect SET status='completed',proof=?,summary=?,at=? WHERE id=? AND status='outcome_unknown'",
        )
        .run(proof, "只读对账：" + summary, this.stamp(), row.id);
      if (res.changes) this.bump(s.taskId);
    });
  }
  private track<T>(p: Promise<T>) {
    this.readers.add(p);
    void p.then(
      () => this.readers.delete(p),
      () => this.readers.delete(p),
    );
    return p;
  }
  async close() {
    if (this.closed) return;
    this.closing = true;
    await Promise.allSettled([...this.readers]);
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
