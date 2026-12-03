import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  TypedError,
  type TaskDeliveryEffect,
  type TaskDeliveryPreview,
  type TaskDeliveryReceipt,
  type TaskDeliveryView,
  type TaskReleaseObservation,
} from "@jira/shared-ipc";
import { hashText } from "./jira-fix-write-policy";
import { checkFixGitAuthor } from "./jira-fix-write-git";
import type { TaskJiraRepair } from "./task-jira-repair";
import type { createTaskDeliveryAdapters } from "./task-delivery-adapters";
import type {
  createTaskReleaseRuntime,
  TaskReleaseContext,
  TaskReleaseInput,
} from "./task-release";

const effects = ["commit", "record", "comment", "transition"] as const;
const digest = (value: unknown) => hashText(JSON.stringify(value));
const id = /^[\w.:-]{1,200}$/;
const hash = /^[a-f0-9]{64}$/;
const oid = /^[a-f0-9]{40}$/;
const ttl = 90_000;
const conflict = (message: string): never => {
  throw new TypedError("E_CONFLICT", message);
};
const expired = (): never => {
  throw new TypedError("E_GATE_REQUIRED", "操作预览或批准已失效；未获得发送许可");
};

type Source = ReturnType<TaskJiraRepair["deliverySource"]>;
type Entry = {
  operation: string;
  task: string;
  plan: string;
  ticket: string;
  repo: string;
  effect: TaskDeliveryEffect;
  binding: string;
  policy: string;
  status: "unknown" | "completed";
  receipt: string | null;
};
type Request = { taskId: string; planId: string; effect: TaskDeliveryEffect };
type Lease = { preview: TaskDeliveryPreview; binding: string; sourceBinding: string };
type Adapter = ReturnType<typeof createTaskDeliveryAdapters>;
type ReleaseRuntime = ReturnType<typeof createTaskReleaseRuntime>;
type ReleaseEntry = {
  context: string;
  accepted: number;
  target_seen: number;
  observation: string | null;
};
export interface TaskDeliveryApproval extends TaskDeliveryPreview {
  ticketKey: string;
  signal: AbortSignal;
}
interface Options {
  file: string;
  source: TaskJiraRepair["deliverySource"];
  adapters: Adapter;
  release?: ReleaseRuntime;
  confirm?: (approval: TaskDeliveryApproval) => Promise<boolean>;
  onChanged?: (taskId: string) => void;
  now?: () => number;
}

// Shared by both entry points, in the same SQLite database and in each admission transaction.
export function setupTaskDeliveryLedger(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS task_delivery_step (
    operation TEXT PRIMARY KEY, task TEXT NOT NULL, plan TEXT NOT NULL, ticket TEXT NOT NULL,
    repo TEXT NOT NULL, effect TEXT NOT NULL, binding TEXT NOT NULL, policy TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('unknown','completed')), receipt TEXT,
    UNIQUE(ticket,effect), UNIQUE(task,effect)
  );
  CREATE INDEX IF NOT EXISTS task_delivery_barrier ON task_delivery_step(status,ticket,repo);
  CREATE TABLE IF NOT EXISTS task_delivery_command (
    command TEXT PRIMARY KEY, sig TEXT NOT NULL, approved INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_release_progress (
    operation TEXT PRIMARY KEY REFERENCES task_delivery_step(operation), context TEXT NOT NULL,
    accepted INTEGER NOT NULL DEFAULT 0 CHECK(accepted IN (0,1)),
    target_seen INTEGER NOT NULL DEFAULT 0 CHECK(target_seen IN (0,1)), observation TEXT
  );`);
  // Additive, preserving existing Phase 4 receipts and any early release progress rows.
  if (
    !db
      .prepare("PRAGMA table_info(task_release_progress)")
      .all()
      .some((c) => c.name === "target_seen")
  ) {
    db.exec(
      "ALTER TABLE task_release_progress ADD COLUMN target_seen INTEGER NOT NULL DEFAULT 0 CHECK(target_seen IN (0,1))",
    );
  }
}

export function hasTaskDeliveryBarrier(db: DatabaseSync, ticket: string, repo: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM task_delivery_step WHERE
    ticket=? OR (status='unknown' AND repo=?) LIMIT 1`,
    )
    .get(ticket, repo);
}

function parse(raw: unknown, extra: string[] = []): Request & Record<string, unknown> {
  const input = raw as Record<string, unknown> | null;
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !["taskId", "planId", "effect", ...extra].includes(k)) ||
    ![input.taskId, input.planId].every((v) => typeof v === "string" && id.test(v)) ||
    !effects.includes(input.effect as TaskDeliveryEffect)
  ) {
    throw new TypedError("E_VALIDATION", "任务、方案或操作无效");
  }
  return input as Request & Record<string, unknown>;
}

export class TaskJiraDelivery {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly leases = new Map<string, Lease>();
  private readonly flights = new Map<string, Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private closing = false;

  constructor(private readonly options: Options) {
    this.db = new DatabaseSync(options.file);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    setupTaskDeliveryLedger(this.db);
    this.now = options.now ?? Date.now;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private rows(task: string): Entry[] {
    return this.db
      .prepare("SELECT * FROM task_delivery_step WHERE task=? ORDER BY rowid")
      .all(task) as Entry[];
  }

  started(task: string): boolean {
    return this.rows(task).length !== 0;
  }

  private releaseEntry(operation: string): ReleaseEntry | undefined {
    return this.db
      .prepare(
        "SELECT context,accepted,target_seen,observation FROM task_release_progress WHERE operation=?",
      )
      .get(operation) as ReleaseEntry | undefined;
  }

  view(task: string): TaskDeliveryView | undefined {
    const rows = this.rows(task);
    if (!rows.length) return;
    return {
      planId: rows[0]!.plan,
      repositoryId: rows[0]!.repo,
      steps: Object.fromEntries(
        rows.map((row) => {
          const release =
            row.effect === "transition" ? this.releaseEntry(row.operation) : undefined;
          const observation = release?.observation
            ? (JSON.parse(release.observation) as TaskReleaseObservation)
            : undefined;
          return [
            row.effect,
            {
              status:
                row.status === "unknown" &&
                (release?.accepted === 1 ||
                  release?.target_seen === 1 ||
                  observation?.targetReached)
                  ? "partial"
                  : row.status,
              operationId: row.operation,
              ...(row.receipt ? { receipt: JSON.parse(row.receipt) as TaskDeliveryReceipt } : {}),
              ...(observation ? { observation } : {}),
            },
          ];
        }),
      ),
    };
  }

  private requireOwner() {
    if (this.closing || !this.options.confirm)
      throw new TypedError("E_PERMISSION", "第四期仅支持可原生确认的桌面 owner");
  }

  private checkBarrier(req: Request, s: Source) {
    // No new command, task, policy, or process may release an ambiguous operation.
    const {
      ticketKey,
      review: { repositoryId },
    } = s;
    if (
      this.db
        .prepare(
          `SELECT 1 FROM task_delivery_step WHERE
      ((task=? OR ticket=?) AND effect=?) OR (status='unknown' AND (task=? OR ticket=? OR repo=?)) LIMIT 1`,
        )
        .get(req.taskId, ticketKey, req.effect, req.taskId, ticketKey, repositoryId)
    ) {
      conflict("操作已发送或有待对账回执；不会重发");
    }
    if (
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fix_write_effect'")
        .get() &&
      this.db
        .prepare(
          `SELECT 1 FROM fix_write_effect WHERE
          (status IN ('outcome_unknown','executing','planned') AND (task=? OR ticket=? OR repo=?)) OR
          (ticket=? AND kind IN ('commit','record','comment') AND attempted=1) LIMIT 1`,
        )
        .get(req.taskId, ticketKey, repositoryId, ticketKey)
    ) {
      conflict("工单或仓库已有旧写入流水；第四期不会绕过旧账本");
    }
  }

  private async prepare(req: Request, readOnly = false, releaseContext?: TaskReleaseContext) {
    const source = this.options.source(req.taskId, req.planId);
    const { engine, review, plan, ticketKey } = source;
    const adapters = this.options.adapters;
    const policyInput = { ...source, paths: source.scope };
    const policyEffect = req.effect === "transition" ? "comment" : req.effect;
    const policy = adapters.policy(policyInput, policyEffect);
    const validators = (
      items: ReadonlyArray<{ command: string; args: string[]; timeoutMs?: number }>,
    ) => items.map((v) => [v.command, v.args, v.timeoutMs ?? null]);
    if (digest(validators(source.verification)) !== digest(validators(policy.p.verification))) {
      conflict("第四期策略的验证命令与原始验证不一致");
    }
    if (!readOnly) this.checkBarrier(req, source);
    const rows = this.rows(req.taskId);
    if (rows.some((row) => row.plan !== req.planId || row.policy !== policy.binding)) {
      conflict("此任务的写账本绑定到原修复方案和原写入策略");
    }
    const operation = "delivery-" + digest([req.taskId, review.binding, req.effect]);
    const prior = (effect: TaskDeliveryEffect) =>
      rows.find((row) => row.effect === effect && row.status === "completed");
    const commitRow = prior("commit");
    if (req.effect !== "commit" && !commitRow?.receipt)
      throw new TypedError("E_TASK_STATE", "先完成并核对本地提交");
    if (req.effect === "commit") checkFixGitAuthor(policy.p.author);
    const inspected = await engine.inspectDelivery(
      review,
      `phase3-${req.planId}`,
      req.effect === "commit" ? operation : commitRow!.operation,
      !readOnly && req.effect === "commit",
    );
    if (
      !inspected ||
      inspected.proof.workspaceId !== source.workspaceId ||
      !inspected.proof.verification.length
    ) {
      throw new TypedError("E_CONFLICT", "找不到与原方案匹配的宿主隔离验证凭证");
    }
    const proof = inspected.proof;
    const baseText = `工单：${ticketKey} · 任务：${req.taskId}\n操作回执：${operation}\n`;
    const current = () => {
      const fresh = this.options.source(req.taskId, req.planId);
      if (
        fresh.review.binding !== review.binding ||
        fresh.config !== source.config ||
        fresh.workspaceId !== proof.workspaceId ||
        adapters.policy({ ...fresh, paths: fresh.scope }, policyEffect).binding !== policy.binding
      ) {
        expired();
      }
    };
    let body: string;
    let reviewText: string;
    let send: (guard: () => void) => Promise<TaskDeliveryReceipt | undefined>;
    let probe: () => Promise<TaskDeliveryReceipt | undefined>;
    if (req.effect === "commit") {
      if (!readOnly && inspected.commit) conflict("隔离工作区已有提交；只能进行对账");
      body = reviewText =
        baseText +
        `仅在隔离工作区 ${proof.workspaceId} 创建本地提交。\n` +
        `父提交：${review.baseHead}\n验证通过的 Git tree：${proof.tree}\n补丁 SHA-256：${review.patchSha256}\n` +
        `提交作者：${policy.p.author.name} <${policy.p.author.email}>\n范围：\n${review.files.join("\n")}\n` +
        "不改源仓库、不推送、不记录、不评论、不走单。";
      const commitReceipt = (
        v: { commitSha: string; parent: string; tree: string; operationId: string } | null,
      ) =>
        v &&
        v.operationId === operation &&
        oid.test(v.commitSha) &&
        v.parent === review.baseHead &&
        v.tree === proof.tree
          ? { commitSha: v.commitSha, parent: v.parent, tree: v.tree }
          : undefined;
      send = async (guard) =>
        commitReceipt(await engine.commit(review, proof, operation, guard, policy.p.author));
      probe = async () => commitReceipt(inspected.commit);
    } else {
      const recordedCommit = JSON.parse(commitRow!.receipt!) as TaskDeliveryReceipt;
      const actual = inspected.commit;
      if (
        !actual ||
        actual.commitSha !== recordedCommit.commitSha ||
        actual.parent !== recordedCommit.parent ||
        actual.tree !== recordedCommit.tree
      ) {
        throw new TypedError("E_CONFLICT", "隔离提交已变化，无法核对原回执");
      }
      const commitSha = actual.commitSha;
      const input = {
        taskId: req.taskId,
        ticketKey,
        operationId: operation,
        commitSha,
        summary: plan.summary,
        tree: proof.tree,
      };
      const withCommit = <T extends object>(result: T | undefined) =>
        result ? { ...result, commitSha } : undefined;
      if (req.effect === "record") {
        const record = adapters.record(input);
        if (!readOnly && record.probe()) conflict("精确记录已存在但缺少宿主批准回执；不会覆盖");
        body = record.body;
        reviewText =
          baseText + `仅向宿主管理的修复记录 ${record.recordId} 写入以下内容：\n\n${body}`;
        send = async (guard) => withCommit(record.send(guard));
        probe = async () => withCommit(record.probe());
      } else {
        const recordRow = prior("record");
        if (!recordRow?.receipt) throw new TypedError("E_TASK_STATE", "先独立保存并核对修复记录");
        const recordProof = adapters.record({ ...input, operationId: recordRow.operation }).probe();
        const stored = JSON.parse(recordRow.receipt) as TaskDeliveryReceipt;
        if (
          !recordProof ||
          recordProof.recordId !== stored.recordId ||
          recordProof.recordSha256 !== stored.recordSha256 ||
          stored.commitSha !== commitSha
        ) {
          throw new TypedError("E_CONFLICT", "修复记录已变化，无法核对原回执");
        }
        if (req.effect === "transition") {
          const release = this.options.release;
          if (!release) throw new TypedError("E_PERMISSION", "第五期走单未配置");
          const saved = prior("comment");
          if (!saved?.receipt) throw new TypedError("E_TASK_STATE", "先完成并核对 Jira 评论");
          const commentReceipt = JSON.parse(saved.receipt) as TaskDeliveryReceipt;
          const { commentId, bodySha256 } = commentReceipt;
          if (
            !commentId ||
            !/^\d{1,64}$/.test(commentId) ||
            !bodySha256 ||
            !hash.test(bodySha256) ||
            commentReceipt.commitSha !== commitSha
          ) {
            conflict("Jira 评论回执未绑定本次真实提交");
          }
          const verifyRecord = () => {
            if (!adapters.record({ ...input, operationId: recordRow.operation }).probe())
              conflict("修复记录已变化，走单尚未核验完成");
          };
          const releaseInput: TaskReleaseInput = {
            phase4Policy: policy,
            taskId: req.taskId,
            planId: req.planId,
            ticketKey,
            repositoryId: review.repositoryId,
            commitSha,
            operationId: operation,
            recordId: recordProof.recordId,
            recordSha256: recordProof.recordSha256,
            commentId: commentId!,
            bodySha256: bodySha256!,
            verifyComment: () =>
              adapters.verifyStoredComment(
                { ...input, operationId: saved.operation },
                policy,
                commentId!,
                bodySha256!,
              ),
          };
          const prepared = !readOnly ? await release.prepare(releaseInput) : undefined;
          const context = prepared?.context ?? releaseContext;
          if (!context)
            throw new TypedError("E_CONFLICT", "缺少原始走单授权账本；不能重建发送许可");
          return {
            mode: "release" as const,
            source,
            operation,
            context,
            policyBinding: policy.binding,
            binding: digest([
              req.taskId,
              req.planId,
              req.effect,
              source.config,
              review.binding,
              proof,
              operation,
              policy.binding,
              context,
              rows.filter((r) => r.effect !== "transition"),
            ]),
            reviewText: baseText + (prepared?.reviewText ?? ""),
            current,
            checkEvidence: prepared?.guard,
            send: prepared?.send,
            observe: async (acknowledged: boolean) => {
              verifyRecord();
              return release.observe(releaseInput, context, acknowledged);
            },
          };
        }
        const comment = await adapters.comment(input, policy, readOnly);
        body = comment.body;
        reviewText =
          baseText +
          `仅向 ${policy.p.site}/browse/${ticketKey} 添加 Jira 评论（当前项目模板），发送后读回。\n账号：${policy.p.writeAccountId}\n\n${body}`;
        send = async (guard) => withCommit(await comment.send(guard));
        probe = async () => withCommit(await comment.probe());
      }
    }
    const binding = digest([
      req.taskId,
      req.planId,
      req.effect,
      source.config,
      review.binding,
      proof,
      operation,
      policy.binding,
      body,
      reviewText,
      rows.filter((r) => effects.indexOf(r.effect) < effects.indexOf(req.effect)),
    ]);
    return {
      mode: "delivery" as const,
      source,
      operation,
      binding,
      policyBinding: policy.binding,
      reviewText,
      current,
      send,
      probe,
    };
  }

  async preview(raw: unknown): Promise<TaskDeliveryPreview> {
    this.requireOwner();
    const req = parse(raw, ["template"]);
    if (
      req.effect === "comment" ? req.template !== "current-project" : req.template !== undefined
    ) {
      throw new TypedError(
        "E_VALIDATION",
        "发送 Jira 评论前必须明确选择当前项目模板；此提交链不代办非项目归属评论",
      );
    }
    const prepared = await this.prepare(req);
    this.requireOwner();
    for (const [key, lease] of this.leases)
      if (lease.preview.expiresAt <= this.now()) this.leases.delete(key);
    if (this.leases.size >= 128) conflict("待确认预览过多，请稍后重试");
    const preview = {
      taskId: req.taskId,
      planId: req.planId,
      effect: req.effect,
      intentHash: digest([prepared.binding, randomUUID()]),
      expiresAt: this.now() + (req.effect === "transition" ? 120_000 : ttl),
      reviewText: prepared.reviewText,
    };
    this.leases.set(preview.intentHash, {
      preview,
      binding: prepared.binding,
      sourceBinding: this.sourceBinding(prepared.source),
    });
    return { ...preview };
  }

  async execute(raw: unknown): Promise<{ approved: boolean }> {
    this.requireOwner();
    const req = parse(raw, ["commandId", "intentHash"]);
    const { commandId, intentHash } = req;
    if (
      typeof commandId !== "string" ||
      !id.test(commandId) ||
      typeof intentHash !== "string" ||
      !hash.test(intentHash)
    )
      throw new TypedError("E_VALIDATION", "预览或命令标识无效");
    const sig = digest([req.taskId, req.planId, req.effect, intentHash]);
    const stored = this.db
      .prepare("SELECT sig,approved FROM task_delivery_command WHERE command=?")
      .get(commandId);
    if (stored) {
      if (stored.sig !== sig) conflict("同一命令标识不能更换操作");
      return { approved: stored.approved === 1 };
    }
    const lease = this.leases.get(intentHash);
    if (
      !lease ||
      lease.preview.taskId !== req.taskId ||
      lease.preview.planId !== req.planId ||
      lease.preview.effect !== req.effect ||
      lease.preview.expiresAt <= this.now()
    )
      return expired();
    if (this.flights.has(req.taskId)) conflict("当前任务有第四期操作执行中");
    this.leases.delete(intentHash);
    const work = Promise.resolve().then(() => this.run(req, lease, commandId, sig));
    this.flights.set(req.taskId, work);
    try {
      return await work;
    } finally {
      this.flights.delete(req.taskId);
    }
  }

  private sourceBinding(source: Source) {
    return digest([source.ticketKey, source.review.binding, source.config, source.workspaceId]);
  }

  private async run(req: Request, lease: Lease, command: string, sig: string) {
    const checkLease = () => {
      if (this.closing || lease.preview.expiresAt <= this.now()) expired();
    };
    // Show precisely the frozen preview. Full verified Git and remote preconditions are
    // checked immediately after consent and before consuming the send permit.
    const before = this.options.source(req.taskId, req.planId);
    this.checkBarrier(req, before);
    if (this.sourceBinding(before) !== lease.sourceBinding) expired();
    checkLease();
    const signal = AbortSignal.any([
      this.shutdown.signal,
      AbortSignal.timeout(lease.preview.expiresAt - this.now()),
    ]);
    const approved = await this.options.confirm!({
      ...lease.preview,
      ticketKey: before.ticketKey,
      signal,
    });
    if (!approved || signal.aborted) {
      this.db.prepare("INSERT INTO task_delivery_command VALUES (?,?,0)").run(command, sig);
      return { approved: false };
    }
    checkLease();
    // Consent expires with the preview; post-consent release verification has a separate budget.
    // The exact approval and independent signed proof must still match at the wire.
    const sendDeadline =
      req.effect === "transition" ? this.now() + 180_000 : lease.preview.expiresAt;
    const actual = await this.prepare(req);
    if (actual.binding !== lease.binding || actual.reviewText !== lease.preview.reviewText)
      expired();
    const guard = () => {
      if (this.closing || sendDeadline <= this.now()) expired();
      actual.current();
    };
    this.tx(() => {
      guard();
      if (actual.mode === "release") actual.checkEvidence!();
      this.checkBarrier(req, actual.source);
      this.db.prepare("INSERT INTO task_delivery_command VALUES (?,?,1)").run(command, sig);
      this.db
        .prepare("INSERT INTO task_delivery_step VALUES (?,?,?,?,?,?,?,?,'unknown',NULL)")
        .run(
          actual.operation,
          req.taskId,
          req.planId,
          actual.source.ticketKey,
          actual.source.review.repositoryId,
          req.effect,
          actual.binding,
          actual.policyBinding,
        );
      if (actual.mode === "release") {
        this.db
          .prepare("INSERT INTO task_release_progress(operation,context) VALUES (?,?)")
          .run(actual.operation, JSON.stringify(actual.context));
      }
    });
    // Claim before any send. A process crash or exception deliberately leaves the same unknown row.
    const sendGuard = () => {
      guard();
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM task_delivery_step WHERE operation=? AND binding=? AND status='unknown'",
          )
          .get(actual.operation, actual.binding)
      )
        expired();
    };
    if (actual.mode === "release") {
      try {
        await actual.send!(sendGuard, () => {
          // This callback is downstream of a successful Jira POST. Do not depend on a subsequent GET.
          const result = this.db
            .prepare("UPDATE task_release_progress SET accepted=1 WHERE operation=?")
            .run(actual.operation);
          if (result.changes !== 1)
            throw new TypedError("E_CONFLICT", "无法保存 Jira 走单响应凭证");
        });
      } catch {
        /* No new POST is allowed, with or without an acknowledgement. */
      }
      try {
        await this.observeRelease(actual);
      } catch {
        /* Retain unknown/partial if a readback or its persistence fails. */
      }
    } else {
      try {
        const receipt = await actual.send(sendGuard);
        if (receipt) this.complete(actual.operation, receipt);
      } catch {
        /* Without authoritative readback, this operation can only be probed. */
      }
    }
    this.options.onChanged?.(req.taskId);
    return { approved: true };
  }

  private complete(operation: string, receipt: TaskDeliveryReceipt) {
    this.db
      .prepare(
        "UPDATE task_delivery_step SET status='completed',receipt=? WHERE operation=? AND status='unknown'",
      )
      .run(JSON.stringify(receipt), operation);
  }

  private async observeRelease(
    actual: Extract<Awaited<ReturnType<TaskJiraDelivery["prepare"]>>, { mode: "release" }>,
  ) {
    const accepted = this.releaseEntry(actual.operation)?.accepted === 1;
    const { observation, receipt } = await actual.observe(accepted);
    this.tx(() => {
      this.db
        .prepare(
          `UPDATE task_release_progress SET observation=?,
        target_seen=MAX(target_seen,?) WHERE operation=?`,
        )
        .run(JSON.stringify(observation), observation.targetReached ? 1 : 0, actual.operation);
      if (
        accepted &&
        receipt &&
        observation.jiraAcknowledged &&
        observation.targetReached &&
        observation.launcherLabel &&
        observation.labelsPreserved &&
        observation.syncToMain &&
        observation.assigneePreserved &&
        observation.commentVerified &&
        observation.testIssueVerified &&
        receipt.statusId === observation.statusId &&
        receipt.statusName === observation.statusName
      ) {
        this.complete(actual.operation, receipt);
      }
    });
  }

  async reconcile(raw: unknown): Promise<TaskDeliveryView> {
    this.requireOwner();
    const req = parse(raw);
    const row = this.rows(req.taskId).find((r) => r.effect === req.effect && r.plan === req.planId);
    if (!row) throw new TypedError("E_NOT_FOUND", "没有该操作的发送账本");
    if (row.status === "completed") return this.view(req.taskId)!;
    if (this.flights.has(req.taskId)) conflict("操作尚未结束，请稍后对账");
    const work = Promise.resolve().then(async () => {
      const saved = row.effect === "transition" ? this.releaseEntry(row.operation) : undefined;
      const actual = await this.prepare(
        req,
        true,
        saved ? (JSON.parse(saved.context) as TaskReleaseContext) : undefined,
      );
      if (actual.operation !== row.operation || actual.binding !== row.binding)
        conflict("对账材料不再匹配原批准操作");
      if (actual.mode === "release") {
        await this.observeRelease(actual);
        this.options.onChanged?.(req.taskId);
      } else {
        const receipt = await actual.probe();
        if (receipt) {
          this.complete(row.operation, receipt);
          this.options.onChanged?.(req.taskId);
        }
      }
      return this.view(req.taskId)!;
    });
    this.flights.set(req.taskId, work);
    try {
      return await work;
    } finally {
      this.flights.delete(req.taskId);
    }
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    this.shutdown.abort();
    await Promise.allSettled(this.flights.values());
    this.leases.clear();
    this.db.close();
  }
}
