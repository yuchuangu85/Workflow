import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TypedError } from "@jira/shared-ipc";
import type {
  ConversationAnswer,
  ConversationMode,
  ConversationReceipt,
  FixSnapshot,
} from "@jira/shared-ipc";
import {
  JiraFixConversationService,
  type ConversationAnswerInput,
} from "../src/jira-fix-conversation-service";

const controller = { id: "local", capabilities: ["read", "control"], human: false };
const reader = { ...controller, capabilities: ["read"] };
const approver = { ...controller, capabilities: ["read", "control", "approve"] };
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const snap: FixSnapshot = {
  schemaVersion: 1,
  taskId: "fix-test",
  agentRunId: "run-test",
  ticketKey: "MX-12",
  phase: "analyzed",
  updatedAt: "2026-11-19T00:00:00Z",
  revision: 5,
  highWatermark: 5,
  report: "日志定位为渲染线程。",
  summary: "渲染线程",
  evidence: [{ id: "e1", sha256: sha("observed") }],
};
const good: ConversationAnswer = {
  text: "已有报告定位到渲染线程。",
  citations: [
    { kind: "report", id: "report", sha256: sha(snap.report!), quote: "渲染线程" },
    { kind: "evidence", id: "e1", sha256: sha("observed") },
  ],
};

describe("local conversation receipt and turn ownership", () => {
  let root: string, file: string, service: JiraFixConversationService;
  const answer = vi.fn<(v: ConversationAnswerInput) => Promise<ConversationAnswer>>();
  const snapshot = vi.fn<() => FixSnapshot>();
  const profile = vi.fn<(v: ConversationMode) => string>();
  function open(f = file) {
    service = new JiraFixConversationService({ file: f, answer, snapshot, profile });
  }
  const create = (commandId = "create", mode: ConversationMode = "evidence") =>
    service.create({ commandId, mode, taskId: snap.taskId }, controller);
  const view = (r: { conversationId: string }) =>
    service.get({ conversationId: r.conversationId }, reader);
  const request = (r: { conversationId: string }, q: string, cmd: string, history = false) => ({
    conversationId: r.conversationId,
    commandId: cmd,
    expectedRevision: view(r).session.revision,
    question: q,
    useHistory: history,
  });
  async function settled(r: ConversationReceipt) {
    await vi.waitFor(() => expect(view(r).session.activeTurnId).toBeUndefined(), {
      interval: 1,
      timeout: 1000,
    });
    return view(r);
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fix-conversation-"));
    file = path.join(root, "chat.sqlite");
    answer.mockReset().mockResolvedValue(good);
    snapshot.mockReset().mockImplementation(() => structuredClone(snap));
    profile.mockReset().mockImplementation((mode) => "bound-" + mode);
    open();
  });
  afterEach(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("persists acceptance before inference; identical retries share one turn and its original revision", async () => {
    const created = create(),
      input = request(created, "日志指向哪里？", "ask");
    let finish!: (a: ConversationAnswer) => void;
    answer.mockImplementationOnce(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
    const accepted = service.send(input, controller);
    expect(answer).not.toHaveBeenCalled(); // async work is not a prerequisite to returning the durable receipt
    expect(service.send(input, controller)).toEqual(accepted);
    expect(view(created).turns[0]).toMatchObject({ turnId: accepted.turnId, status: "running" });
    expect(() => service.send({ ...input, commandId: "second" }, controller)).toThrow(/状态|变化/);
    expect(() => service.send({ ...input, question: "改变问题" }, controller)).toThrow(/其他输入/);
    expect(() =>
      service.archive(
        {
          conversationId: created.conversationId,
          commandId: "archive",
          expectedRevision: accepted.acceptedRevision,
        },
        controller,
      ),
    ).toThrow();
    await Promise.resolve();
    finish(good);
    const done = await settled(accepted);
    expect(done.turns[0]).toMatchObject({ status: "completed", answer: good });
    await service.close();
    open();
    expect(create()).toEqual(created);
    expect(service.send(input, controller)).toEqual(accepted);
    expect(view(created)).toEqual(done);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("reopens an in-flight SQLite crash image as interrupted and requires an explicit new context", async () => {
    let finish!: (v: ConversationAnswer) => void;
    answer.mockImplementationOnce(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
    const created = create(),
      input = request(created, "当前结论？", "ask"),
      first = service.send(input, controller);
    await Promise.resolve();
    const copy = path.join(root, "crash.sqlite"),
      db = new DatabaseSync(file);
    try {
      db.prepare("VACUUM INTO ?").run(copy);
    } finally {
      db.close();
    }
    await service.close();
    finish(good);
    open(copy);
    expect(view(created).turns[0].status).toBe("interrupted");
    expect(view(created).session.requiresHistory).toBe(true);
    expect(service.send(input, controller)).toEqual(first);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(() => service.send(request(created, "展开", "more"), controller)).toThrow();
    const next = service.send(request(created, "展开", "more", true), controller);
    await settled(next);
    expect(answer.mock.calls[1][0].history).toEqual([]);
    expect(view(created).turns.map((t) => t.status)).toEqual(["interrupted", "completed"]);
  });

  it("separates actor ownership, approval authority and archived history from the lifetime of the Jira task", async () => {
    const c = create("create", "local-model"),
      payload = request(c, "结论", "model");
    expect(() => service.send(payload, controller)).toThrow(/approve/);
    expect(() =>
      service.get({ conversationId: c.conversationId }, { ...controller, id: "other" }),
    ).toThrow(/不可访问/);
    expect(service.list({ taskId: snap.taskId }, { ...reader, id: "other" }).sessions).toEqual([]);
    expect(() => service.create({ commandId: "read-only", taskId: snap.taskId }, reader)).toThrow(
      /权限/,
    );
    await settled(service.send(payload, approver));
    expect(() => service.send(payload, controller)).toThrow(/approve/);
    const n = snapshot.mock.calls.length;
    const req = {
      conversationId: c.conversationId,
      commandId: "archive",
      expectedRevision: view(c).session.revision,
    };
    const archived = service.archive(req, controller);
    expect(service.archive(req, controller)).toEqual(archived);
    expect(view(c).session.archived).toBe(true);
    expect(snapshot).toHaveBeenCalledTimes(n);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(() => service.send(request(c, "继续", "new", true), approver)).toThrow();
    expect(() =>
      service.archive({ ...req, expectedRevision: req.expectedRevision + 1 }, controller),
    ).toThrow(/其他输入/);
  });

  it("can discuss a still-running task without projecting authorization handles into an answer provider", async () => {
    snapshot.mockReturnValue({
      ...snap,
      phase: "needs_permission",
      canCancel: true,
      pending: {
        requestId: "request-1",
        revision: 1,
        kind: "permission",
        prompt: "Private approval prompt",
        intentHash: sha("private binding"),
        expiresAt: new Date(Date.now() + 1000).toISOString(),
        humanOnly: true,
        canRespond: true,
        confirmation: "owner-native",
      },
    });
    const c = create();
    await settled(service.send(request(c, "当前阶段？", "check"), controller));
    expect(answer.mock.calls[0][0].snapshot.phase).toBe("needs_permission");
    expect(answer.mock.calls[0][0].snapshot).not.toHaveProperty("pending");
    expect(answer.mock.calls[0][0].snapshot).not.toHaveProperty("canCancel");
  });

  it("retains the exact public task revision for each turn and never infers it for older rows", async () => {
    const c = create();
    const a = service.send(request(c, "阶段？", "one"), controller);
    await settled(a);
    snapshot.mockReturnValue({ ...snap, revision: 12 });
    await settled(service.send(request(c, "进展？", "two", true), controller));
    expect(view(c).turns.map((t) => t.taskRevision)).toEqual([5, 12]);
    await service.close();
    const db = new DatabaseSync(file);
    try {
      db.exec("ALTER TABLE conversation_turn DROP COLUMN task_revision");
    } finally {
      db.close();
    }
    open();
    expect(view(c).turns.every((t) => t.taskRevision === undefined)).toBe(true);
    await settled(service.send(request(c, "新证据？", "three", true), controller));
    expect(view(c).turns.map((t) => t.taskRevision)).toEqual([undefined, undefined, 12]);
  });
  it.each([false, true])(
    "never publishes a non-durable answer, retries only interruption (persistent failure: %s)",
    async (all) => {
      const c = create(),
        p = request(c, "证据？", "ask"),
        db = new DatabaseSync(file);
      let finish!: (a: ConversationAnswer) => void;
      answer.mockImplementationOnce(
        () =>
          new Promise((r) => {
            finish = r;
          }),
      );
      const accepted = service.send(p, controller);
      await Promise.resolve();
      try {
        db.exec(`CREATE TRIGGER inject_write_failure BEFORE UPDATE ON conversation_turn
        WHEN ${all ? "1" : "NEW.status='completed'"} BEGIN SELECT RAISE(ABORT,'secret-failure-fixture'); END`);
        finish(good);
        await new Promise((r) => setTimeout(r, 10));
        if (all) {
          expect(() => view(c)).toThrow(/无法确认/);
          expect(() => service.list({ taskId: snap.taskId }, reader)).toThrow(/无法确认/);
        } else
          expect(view(c).turns[0]).toMatchObject({
            status: "interrupted",
            error: "回合结果未能持久化；未重放",
          });
        db.exec("DROP TRIGGER inject_write_failure");
        const recovered = view(c);
        expect(recovered.turns[0].status).toBe("interrupted");
        expect(recovered.turns[0].answer).toBeUndefined();
        expect(recovered.session.activeTurnId).toBeUndefined();
        expect(service.send(p, controller)).toEqual(accepted);
        expect(answer).toHaveBeenCalledTimes(1);
      } finally {
        db.close();
      }
    },
  );
  it("reports only fixed typed failure categories, never error text from the provider", async () => {
    const c = create(),
      cases = [
        ["E_PERMISSION", "原生授权"],
        ["E_CONFLICT", "绑定的提供方"],
        ["E_VALIDATION", "未通过验证"],
        ["E_SERVER", "不可用或不支持"],
      ] as const;
    for (const [idx, [code, label]] of cases.entries()) {
      answer.mockRejectedValueOnce(new TypedError(code, "provider-secret /Users/sensitive/file"));
      await settled(service.send(request(c, "什么证据？", "q-" + idx, idx > 0), controller));
      const error = view(c).turns.at(-1)!.error;
      expect(error).toContain(label);
      expect(error).not.toMatch(/provider-secret|sensitive/);
    }
  });
  it("pins model and business run identity; a rotation before or during execution cannot pass off an answer", async () => {
    const created = create("c", "local-model"),
      req = request(created, "证据", "s");
    profile.mockReturnValueOnce("new");
    expect(() => service.send(req, approver)).toThrow();
    snapshot.mockReturnValueOnce({ ...snap, agentRunId: "different" });
    expect(() => service.send(req, approver)).toThrow();
    answer.mockImplementationOnce(async () => {
      profile.mockReturnValue("rotated");
      return good;
    });
    const r = service.send(req, approver);
    const result = await settled(r);
    expect(result.turns[0]).toMatchObject({ status: "failed" });
    expect(result.turns[0].answer).toBeUndefined();
  });

  it("rejects sensitive user inputs before storage, validates references and redacts provider errors", async () => {
    const c = create();
    for (const q of [
      "password=private-material",
      "/Users/private-login/keys",
      "C:\\private\\secret",
      "token:abcxyz",
      "Bearer fixture-secret-value",
      "\u001b[31m",
      "file:///etc/passwd",
    ])
      expect(() => service.send(request(c, q, "denied"), controller)).toThrow();
    expect(view(c).turns).toEqual([]);
    answer
      .mockRejectedValueOnce(new Error("private-material /Users/private-login/keys"))
      .mockResolvedValueOnce({
        ...good,
        citations: [{ kind: "report", id: "report", sha256: sha("forged") }],
      })
      .mockResolvedValueOnce({
        ...good,
        citations: [{ kind: "evidence", id: "different", sha256: snap.evidence[0].sha256 }],
      })
      .mockResolvedValueOnce({
        ...good,
        citations: [{ kind: "evidence", ...snap.evidence[0], quote: "private-material" }],
      })
      .mockResolvedValueOnce({ ...good, text: "credential=private-material" })
      .mockResolvedValueOnce({ ...good, act: { write: true } } as ConversationAnswer);
    for (let i = 0; i < 6; i++) {
      const sent = service.send(request(c, "报告？", "send-" + i, i > 0), controller);
      await settled(sent);
    }
    expect(view(c).turns.every((t) => t.status === "failed" && t.answer === undefined)).toBe(true);
    await service.close();
    const db = fs.readFileSync(file);
    expect(db.includes("private-material")).toBe(false);
    expect(db.includes("private-login")).toBe(false);
  });

  it("supports stable bounded pages under interleaved creation and uses a bounded explicit history, never a native thread", async () => {
    const first = create("a"),
      second = create("b"),
      third = create("c");
    const p1 = service.list({ taskId: snap.taskId, limit: 2 }, reader);
    expect(p1.sessions.map((s) => s.conversationId)).toEqual([
      third.conversationId,
      second.conversationId,
    ]);
    create("d");
    expect(
      service
        .list({ taskId: snap.taskId, limit: 2, before: p1.nextBefore }, reader)
        .sessions.map((s) => s.conversationId),
    ).toEqual([first.conversationId]);
    for (let n = 1; n <= 11; n++) {
      await settled(service.send(request(first, "证据？", "turn-" + n, n > 1), controller));
    }
    const last = answer.mock.calls.at(-1)![0];
    expect(last.history.map((t) => t.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    expect(last).not.toHaveProperty("threadId");
    expect(last).not.toHaveProperty("actor");
    const page = service.get({ conversationId: first.conversationId, limit: 3 }, reader);
    expect(page.turns.map((t) => t.seq)).toEqual([9, 10, 11]);
    await settled(service.send(request(first, "证据？", "newest", true), controller));
    expect(
      service
        .get({ conversationId: first.conversationId, limit: 3, before: page.nextBefore }, reader)
        .turns.map((t) => t.seq),
    ).toEqual([6, 7, 8]);
    for (const n of [0, -1, 21, Infinity]) {
      expect(() =>
        service.get({ conversationId: first.conversationId, limit: n }, reader),
      ).toThrow();
      expect(() => service.list({ taskId: snap.taskId, limit: n }, reader)).toThrow();
    }
  });
});
