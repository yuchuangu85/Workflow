import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, openDatabase, schemaVersion } from "@jira/core-storage";
import type { Db } from "@jira/core-storage";

function extractDesignSql(markdown: string): string {
  const blocks: Array<{ section: string; sql: string }> = [];
  let section = "";
  let fence: { marker: string; length: number; sql: boolean; lines: string[] } | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.marker
        && delimiter[1].length >= fence.length && delimiter[2].trim() === "") {
        if (fence.sql) blocks.push({ section, sql: fence.lines.join("\n") });
        fence = undefined;
      } else if (fence.sql) {
        fence.lines.push(line);
      }
    } else if (delimiter) {
      fence = {
        marker: delimiter[1][0], length: delimiter[1].length,
        sql: delimiter[2].trim().toLowerCase() === "sql", lines: [],
      };
    } else if (/^#{1,3}\s/.test(line)) {
      section = line;
    }
  }
  if (fence) throw new Error("Unclosed architecture code fence");
  if (blocks.length !== 1 || !/^### 3\.3\s/.test(blocks[0].section) || !blocks[0].sql.trim()) {
    throw new Error("Expected exactly one nonempty SQL block under architecture section 3.3");
  }
  return blocks[0].sql;
}

const designSql = extractDesignSql(readFileSync(resolve(
  __dirname, "../../../docs/architecture/conversation-agent-architecture.md",
), "utf8"));
const now = "2026-10-28T00:00:00.000Z";
const rows = {
  conversation_session: {
    id: "conversation-a", ticket_key: "MX-A", title: "Design fixture", mode: "ask",
    status: "active", created_at: now, updated_at: now,
  },
  conversation_turn: {
    id: "turn-a", conversation_id: "conversation-a", seq: 1,
    client_request_id: "request-a", request_hash: "request-hash-a", run_id: "run-a",
    runtime_id: "fixture-runtime", profile_snapshot_json: "{}",
    capability_snapshot_json: "{}", policy_snapshot_json: "{}", status: "queued", created_at: now,
  },
  conversation_message: {
    id: "message-a", conversation_id: "conversation-a", turn_id: "turn-a", run_id: "run-a",
    ordinal: 1, role: "assistant", status: "settled", content_json: "{}", created_at: now, updated_at: now,
  },
  conversation_event: {
    event_id: "event-a", conversation_id: "conversation-a", turn_id: "turn-a", run_id: "run-a",
    message_id: "message-a", seq: 1, schema_version: 1, type: "message.created", payload_json: "{}", at: now,
  },
  conversation_citation: {
    id: "citation-a", conversation_id: "conversation-a", turn_id: "turn-a", run_id: "run-a",
    message_id: "message-a", repo_id: "repo-a", revision: "revision-a", path: "src/example.ts",
    start_line: 1, end_line: 2, snippet_hash: "snippet-hash", source: "source.read",
  },
  conversation_artifact: {
    id: "artifact-a", conversation_id: "conversation-a", turn_id: "turn-a", run_id: "run-a",
    message_id: "message-a", kind: "patch_proposal", storage_ref: "fixture:proposal",
    sha256: "a".repeat(64), byte_length: 12, created_at: now,
  },
  conversation_workflow_link: {
    id: "link-a", conversation_id: "conversation-a", origin_turn_id: "turn-a", origin_run_id: "run-a",
    workflow_run_id: "external-workflow-a", origin_command_id: "external-command-a", created_at: now,
  },
  conversation_interaction_projection: {
    id: "projection-a", conversation_id: "conversation-a", turn_id: "turn-a", run_id: "run-a",
    message_id: "message-a", subject_ref: "workflow:external-workflow-a", node_execution_id: "external-node-a",
    interaction_id: "external-interaction-a", interaction_kind: "VERIFY", observed_revision: 0,
    observed_status: "pending", observed_payload_hash: "payload-a", response_schema_json: '{"type":"object"}',
    source_event_id: "external-event-a", observed_at: now,
  },
  conversation_command_outbox: {
    id: "outbox-a", conversation_id: "conversation-a", turn_id: "turn-a", run_id: "run-a",
    event_id: "event-a", command_id: "command-a", operation: "workflow.start", operation_version: 1,
    subject_ref: "workflow:external-workflow-a", expected_revision: 0, delegation_ref: "external-delegation-a",
    payload_json: "{}", payload_hash: "intent-hash-a",
    created_at: now, updated_at: now,
  },
};
type Table = keyof typeof rows;
type Values = Record<string, SQLInputValue>;
let db: Db;

function insert(table: Table, overrides: Values = {}): void {
  const values: Values = { ...rows[table], ...overrides };
  const columns = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...Object.values(values));
}

function schemaObjects() {
  return db.prepare("SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema ORDER BY name").all();
}

function approvals() {
  return db.prepare("SELECT * FROM approval ORDER BY id").all();
}

function seedMessages(): void {
  insert("conversation_session");
  insert("conversation_session", { id: "conversation-b", ticket_key: "MX-B" });
  insert("conversation_turn");
  insert("conversation_turn", {
    id: "turn-b", conversation_id: "conversation-b", run_id: "run-b",
  });
  insert("conversation_turn", {
    id: "turn-c", run_id: "run-c", seq: 2, client_request_id: "request-c",
  });
  insert("conversation_message");
  insert("conversation_message", {
    id: "message-b", conversation_id: "conversation-b", turn_id: "turn-b", run_id: "run-b",
  });
  insert("conversation_message", { id: "message-c", turn_id: "turn-c", run_id: "run-c" });
}

describe("architecture SQL fence extraction", () => {
  it("ignores other fenced examples, embedded SQL markers and shorter closing fences", () => {
    expect(extractDesignSql([
      "~~~text", "### 3.3 not a heading", "```sql", "not SQL", "```", "~~~",
      "### 3.3 Storage", "~~~~sql", "SELECT 1;", "~~~", "~~~~",
    ].join("\r\n"))).toBe("SELECT 1;\n~~~");
    expect(extractDesignSql("### 3.3 Storage\n```sql\nSELECT 1;\n```\n")).toBe("SELECT 1;");
  });

  it.each([
    "### 3.3 Storage\n~~~sql\nSELECT 1;",
    "### 3.3 Storage\n~~~text\nSELECT 1;\n~~~",
    "### 3.4 Other\n~~~sql\nSELECT 1;\n~~~",
    "### 3.3 Storage\n~~~sql\n\n~~~",
    "### 3.3 Storage\n~~~sql\nSELECT 1;\n~~~\n~~~sql\nSELECT 2;\n~~~",
  ])("rejects missing, misplaced, ambiguous or incomplete SQL: %s", (markdown) => {
    expect(() => extractDesignSql(markdown)).toThrow();
  });
});

// These isolated DDL checks do not install a migration or implement service authorization,
// command receiver deduplication, dispatch, or access to external artifacts and interactions.
describe.each(["empty SQLite", "actual core migrations"] as const)("conversation architecture DDL only on %s", (storage) => {
  let originalVersion: number;
  let originalSchema: ReturnType<typeof schemaObjects>;
  let originalApprovals: ReturnType<typeof approvals> | undefined;

  beforeEach(() => {
    if (storage === "actual core migrations") {
      db = openDatabase(":memory:");
      for (const [suffix, attempt] of [["a", 2], ["b", 4]] as const) {
        const ticket = `MX-${suffix.toUpperCase()}`;
        db.prepare("INSERT INTO ticket (key, title, updated_at) VALUES (?, ?, ?)").run(ticket, ticket, now);
        db.prepare(`INSERT INTO task_session (id, ticket_key, phase, output_json, created_at, updated_at)
          VALUES (?, ?, 'REVIEWING', ?, ?, ?)`)
          .run(`task-${suffix}`, ticket, JSON.stringify({ effectAttempt: attempt }), now, now);
        db.prepare(`INSERT INTO approval
          (id, task_id, kind, status, approver_note, created_at, payload_json, payload_hash, ticket_key, expires_at)
          VALUES (?, ?, 'apply_patch', 'pending', 'preserve core authority', ?, ?, ?, ?, ?)`)
          .run(`approval-${suffix}`, `task-${suffix}`, now, JSON.stringify({ attempt }), `payload-${suffix}`,
            ticket, "2026-10-29T00:00:00.000Z");
      }
      originalApprovals = approvals();
    } else {
      db = new DatabaseSync(":memory:");
      expect(schemaObjects()).toEqual([]);
      originalApprovals = undefined;
    }
    originalVersion = schemaVersion(db);
    originalSchema = schemaObjects();
    db.exec(designSql);
    seedMessages();
  });

  afterEach(() => {
    try {
      expect(db.prepare("PRAGMA foreign_keys").get()).toMatchObject({ foreign_keys: 1 });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("executes standalone or beside core without adding core indexes, changing approval data or schemaVersion", () => {
    expect(originalVersion).toBe(storage === "actual core migrations" ? MIGRATIONS.length : 0);
    expect(schemaVersion(db)).toBe(originalVersion);
    const schema = schemaObjects();
    for (const object of originalSchema) expect(schema).toContainEqual(object);
    const added = schema.filter((object) => !originalSchema.some((old) => old.name === object.name));
    expect(added.filter((object) => object.type === "table").map((object) => object.name).sort())
      .toEqual(Object.keys(rows).sort());
    expect(added.filter((object) => object.sql !== null).every((object) =>
      String(object.name).startsWith("conversation_"))).toBe(true);
    expect(added.every((object) => Object.hasOwn(rows, String(object.tbl_name)))).toBe(true);
    for (const table of [
      "conversation_event", "conversation_citation", "conversation_artifact", "conversation_workflow_link",
      "conversation_interaction_projection", "conversation_command_outbox",
    ] as const) insert(table);
    if (originalApprovals) {
      expect(approvals()).toEqual(originalApprovals);
    } else {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('ticket', 'task_session', 'approval')").all())
        .toEqual([]);
    }
    expect(schemaVersion(db)).toBe(originalVersion);
    expect(schemaObjects()).toEqual(schema);
    expect(db.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
  });

  it("keeps every foreign key inside conversation tables and projections linked only to local messages", () => {
    for (const table of Object.keys(rows)) {
      const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${table})`).all();
      expect(foreignKeys.every((key) => Object.hasOwn(rows, String(key.table)))).toBe(true);
      if (table === "conversation_session") expect(foreignKeys).toEqual([]);
      if (table === "conversation_interaction_projection") {
        expect(foreignKeys).toHaveLength(4);
        expect(foreignKeys.every((key) => key.table === "conversation_message")).toBe(true);
      }
    }
  });

  it("stores and cleans up opaque external references without their tables or records; this grants no application authority", () => {
    insert("conversation_session", { id: "conversation-unfetched", ticket_key: "MX-NEVER-FETCHED" });
    for (const table of [
      "conversation_event", "conversation_citation", "conversation_artifact", "conversation_workflow_link",
      "conversation_interaction_projection",
    ] as const) insert(table);
    insert("conversation_command_outbox", {
      interaction_projection_id: "projection-a", interaction_id: "external-interaction-a",
    });
    if (storage === "actual core migrations") {
      db.exec("DELETE FROM approval; DELETE FROM task_session; DELETE FROM ticket;");
      for (const table of ["ticket", "task_session", "approval"]) {
        expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      }
    }
    expect(db.prepare("SELECT ticket_key FROM conversation_session WHERE id = 'conversation-a'").get())
      .toEqual({ ticket_key: "MX-A" });
    expect(db.prepare("SELECT source_event_id FROM conversation_interaction_projection").get())
      .toEqual({ source_event_id: "external-event-a" });
    for (const table of [
      "conversation_command_outbox", "conversation_interaction_projection", "conversation_workflow_link",
      "conversation_citation", "conversation_artifact", "conversation_event", "conversation_message",
      "conversation_turn", "conversation_session",
    ] as const) {
      db.exec(`DELETE FROM ${table}`);
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
    }
  });

  it("uniquely binds clientRequestId per conversation, regardless of request hash", () => {
    for (const request_hash of ["request-hash-a", "different-request-hash"]) {
      expect(() => insert("conversation_turn", {
        id: "duplicate-turn", run_id: "duplicate-run", seq: 3, request_hash,
      })).toThrow(/UNIQUE constraint failed: conversation_turn\.conversation_id, conversation_turn\.client_request_id/);
    }
    expect(db.prepare("SELECT id, run_id, request_hash FROM conversation_turn WHERE conversation_id = ? AND client_request_id = ?")
      .all("conversation-a", "request-a"))
      .toEqual([{ id: "turn-a", run_id: "run-a", request_hash: "request-hash-a" }]);
    expect(() => insert("conversation_turn", {
      id: "duplicate-seq", run_id: "new-run", client_request_id: "new-request",
    })).toThrow(/UNIQUE constraint failed: conversation_turn\.conversation_id, conversation_turn\.seq/);
    expect(() => insert("conversation_turn", {
      id: "duplicate-run", seq: 3, client_request_id: "new-request",
    })).toThrow(/UNIQUE constraint failed: conversation_turn\.run_id/);
    // seedMessages also inserts request-a in conversation-b; SQL uniqueness is not an SDK/ack implementation.
  });

  it.each(["running", "cancel_requested"])("allows multiple queued turns but only one active %s turn", (status) => {
    db.prepare("UPDATE conversation_turn SET status = ? WHERE id = 'turn-a'").run(status);
    for (const next of ["running", "cancel_requested"]) {
      expect(() => db.prepare("UPDATE conversation_turn SET status = ? WHERE id = 'turn-c'").run(next))
        .toThrow(/UNIQUE constraint failed: conversation_turn\.conversation_id/);
    }
    insert("conversation_turn", {
      id: "turn-d", run_id: "run-d", seq: 3, client_request_id: "request-d",
    });
    db.prepare("UPDATE conversation_turn SET status = 'running' WHERE id = 'turn-b'").run();
    expect(db.prepare("SELECT COUNT(*) AS count FROM conversation_turn WHERE conversation_id = 'conversation-a' AND status = 'queued'")
      .get()).toMatchObject({ count: 2 });
    db.prepare("UPDATE conversation_turn SET status = 'completed', ended_at = ? WHERE id = 'turn-a'").run(now);
    db.prepare("UPDATE conversation_turn SET status = 'running' WHERE id = 'turn-c'").run();
  });

  it("rejects duplicate eventId globally and duplicate sequence within a conversation", () => {
    insert("conversation_event");
    expect(() => insert("conversation_event", {
      turn_id: "turn-c", run_id: "run-c", message_id: "message-c", seq: 2,
    })).toThrow(/UNIQUE constraint failed: conversation_event\.event_id/);
    expect(() => insert("conversation_event", {
      conversation_id: "conversation-b", turn_id: "turn-b", run_id: "run-b", message_id: "message-b",
    })).toThrow(/UNIQUE constraint failed: conversation_event\.event_id/);
    expect(() => insert("conversation_event", { event_id: "event-duplicate-seq" }))
      .toThrow(/UNIQUE constraint failed: conversation_event\.conversation_id, conversation_event\.seq/);
    insert("conversation_event", {
      event_id: "event-b", conversation_id: "conversation-b", turn_id: "turn-b", run_id: "run-b", message_id: "message-b",
    });
  });

  it("requires exact turn/run/message ownership and the documented session-level event exception", () => {
    insert("conversation_event", {
      type: "conversation.created", turn_id: null, run_id: null, message_id: null,
    });
    insert("conversation_event", { event_id: "event-turn", seq: 2, message_id: null, type: "turn.queued" });
    for (const fields of [
      { turn_id: null, run_id: null, message_id: null },
      { turn_id: null }, { run_id: null }, { type: "conversation.archived" },
    ] as Values[]) {
      expect(() => insert("conversation_event", { event_id: "invalid-event", seq: 3, ...fields }))
        .toThrow(/CHECK constraint failed/);
    }
    for (const fields of [
      { conversation_id: "conversation-b" }, { turn_id: "turn-c" },
      { run_id: "run-c" }, { message_id: "message-b" }, { message_id: "message-c" },
    ] as Values[]) {
      expect(() => insert("conversation_event", { event_id: "foreign-event", seq: 3, ...fields }))
        .toThrow(/FOREIGN KEY constraint failed/);
    }
  });

  it("rejects messages whose conversation, turn and run come from different valid parents", () => {
    for (const fields of [
      { conversation_id: "conversation-b" }, { turn_id: "turn-c" }, { run_id: "run-c" },
    ] as Values[]) {
      expect(() => insert("conversation_message", { id: "mixed-message", ordinal: 2, ...fields }))
        .toThrow(/FOREIGN KEY constraint failed/);
    }
    insert("conversation_message", { id: "message-next", ordinal: 2 });
    expect(() => insert("conversation_message", { id: "duplicate-ordinal", ordinal: 2 }))
      .toThrow(/UNIQUE constraint failed/);
  });

  it.each(["conversation_citation", "conversation_artifact"] as const)("locks %s to its exact message envelope", (table) => {
    for (const fields of [
      { conversation_id: "conversation-b" }, { turn_id: "turn-c" }, { run_id: "run-c" },
      { message_id: "message-b" }, { message_id: "message-c" },
    ] as Values[]) {
      expect(() => insert(table, fields)).toThrow(/FOREIGN KEY constraint failed/);
    }
    insert(table);
  });

  it("stores new nonempty artifact kinds as platform references or display snapshots, not permission to read them", () => {
    for (const kind of ["verification_evidence", "resource_manifest", "custom.module.artifact"]) {
      insert("conversation_artifact", { id: kind, kind, storage_ref: `platform-artifact:${kind}` });
      expect(db.prepare("SELECT kind, storage_ref FROM conversation_artifact WHERE id = ?").get(kind))
        .toEqual({ kind, storage_ref: `platform-artifact:${kind}` });
    }
    expect(() => insert("conversation_artifact", { kind: "" })).toThrow(/CHECK constraint failed/);
    expect(() => insert("conversation_artifact", { kind: null })).toThrow(/NOT NULL constraint failed/);
  });

  it("links opaque workflow runs once per conversation while enforcing exact local origin turn/run ownership", () => {
    insert("conversation_workflow_link");
    insert("conversation_workflow_link", { id: "link-other-workflow", workflow_run_id: "external-workflow-b" });
    insert("conversation_workflow_link", {
      id: "link-b", conversation_id: "conversation-b", origin_turn_id: "turn-b", origin_run_id: "run-b",
    });
    expect(() => insert("conversation_workflow_link", { id: "duplicate-link", origin_command_id: "another-command" }))
      .toThrow(/UNIQUE constraint failed: conversation_workflow_link\.conversation_id, conversation_workflow_link\.workflow_run_id/);
    for (const fields of [
      { conversation_id: "conversation-b" }, { origin_turn_id: "turn-c" }, { origin_run_id: "run-c" },
      { origin_turn_id: "absent-turn" },
    ] as Values[]) {
      expect(() => insert("conversation_workflow_link", { id: "mixed-origin", workflow_run_id: "mixed-origin", ...fields }))
        .toThrow(/FOREIGN KEY constraint failed/);
    }
    for (const fields of [{ workflow_run_id: "" }, { origin_command_id: "" }]) {
      expect(() => insert("conversation_workflow_link", { id: "empty-reference", ...fields }))
        .toThrow(/CHECK constraint failed/);
    }
    expect(db.prepare("SELECT workflow_run_id, origin_command_id FROM conversation_workflow_link WHERE id = 'link-a'").get())
      .toEqual({ workflow_run_id: "external-workflow-a", origin_command_id: "external-command-a" });
  });

  it.each(["VERIFY", "resource_selection", "feedback", "security_approval"])(
    "stores %s observations without requiring approval authority or granting authorization", (interaction_kind) => {
      const observation = {
        ...rows.conversation_interaction_projection, interaction_kind,
        node_execution_id: null, observed_payload_hash: null,
      };
      insert("conversation_interaction_projection", observation);
      expect(db.prepare("SELECT * FROM conversation_interaction_projection").get()).toEqual(observation);
      insert("conversation_event");
      insert("conversation_command_outbox", {
        operation: "interaction.respond", interaction_projection_id: observation.id,
        interaction_id: observation.interaction_id, expected_revision: observation.observed_revision,
      });
      expect(db.prepare("SELECT interaction_projection_id, interaction_id, expected_revision FROM conversation_command_outbox").get())
        .toEqual({ interaction_projection_id: "projection-a", interaction_id: "external-interaction-a", expected_revision: 0 });
      if (originalApprovals) expect(approvals()).toEqual(originalApprovals);
    },
  );

  it("locks interaction observations to exact local messages and keeps distinct observed revisions", () => {
    for (const fields of [
      { conversation_id: "conversation-b" }, { turn_id: "turn-c" }, { run_id: "run-c" },
      { message_id: "message-b" }, { message_id: "message-c" }, { message_id: "absent-message" },
    ] as Values[]) {
      expect(() => insert("conversation_interaction_projection", fields)).toThrow(/FOREIGN KEY constraint failed/);
    }
    insert("conversation_interaction_projection");
    expect(() => insert("conversation_interaction_projection", { id: "duplicate-observation" }))
      .toThrow(/UNIQUE constraint failed/);
    insert("conversation_interaction_projection", { id: "projection-next", observed_revision: 1, observed_status: "resolved" });
    expect(db.prepare("SELECT observed_revision, observed_status FROM conversation_interaction_projection ORDER BY observed_revision").all())
      .toEqual([{ observed_revision: 0, observed_status: "pending" }, { observed_revision: 1, observed_status: "resolved" }]);
    for (const fields of [
      { subject_ref: "" }, { interaction_id: "" }, { interaction_kind: "" }, { observed_revision: -1 },
    ] as Values[]) {
      expect(() => insert("conversation_interaction_projection", { id: "invalid-observation", ...fields }))
        .toThrow(/CHECK constraint failed/);
    }
    for (const field of ["subject_ref", "interaction_id", "interaction_kind", "observed_revision",
      "observed_status", "response_schema_json", "source_event_id"]) {
      expect(() => insert("conversation_interaction_projection", { id: "missing-observation-field", [field]: null }))
        .toThrow(/NOT NULL constraint failed/);
    }
  });

  it("uniquely stores commandId globally despite changed envelope, operation/version, subject, delegation or payload; not receiver deduplication", () => {
    insert("conversation_event");
    insert("conversation_event", {
      event_id: "event-b", conversation_id: "conversation-b", turn_id: "turn-b", run_id: "run-b", message_id: "message-b",
    });
    insert("conversation_command_outbox");
    for (const fields of [
      {}, { operation: "interaction.respond" }, { operation_version: 2 },
      { payload_hash: "changed", payload_json: '{"different":true}' },
      { subject_ref: "resource:external-resource" }, { expected_revision: 1 }, { delegation_ref: "other-delegation" },
      { conversation_id: "conversation-b", turn_id: "turn-b", run_id: "run-b", event_id: "event-b" },
    ] as Values[]) {
      expect(() => insert("conversation_command_outbox", { id: "duplicate-command", ...fields }))
        .toThrow(/UNIQUE constraint failed: conversation_command_outbox\.command_id/);
    }
    expect(db.prepare("SELECT command_id, operation, operation_version, payload_hash FROM conversation_command_outbox").all())
      .toEqual([{ command_id: "command-a", operation: "workflow.start", operation_version: 1, payload_hash: "intent-hash-a" }]);
  });

  it("stores versioned operations across modules, not a three-task-command enum or application catalog admission", () => {
    insert("conversation_event");
    const operations = ["workflow.start", "interaction.respond", "analysis.export", "resource.select", "custom.module.operation"];
    for (const [index, operation] of operations.entries()) {
      insert("conversation_command_outbox", {
        id: operation, command_id: `command-${index}`, operation, operation_version: index + 1,
        subject_ref: null, expected_revision: null, delegation_ref: null,
      });
      expect(db.prepare(`SELECT operation, operation_version, subject_ref, expected_revision, delegation_ref,
        interaction_projection_id, interaction_id FROM conversation_command_outbox WHERE id = ?`).get(operation))
        .toEqual({
          operation, operation_version: index + 1, subject_ref: null, expected_revision: null,
          delegation_ref: null, interaction_projection_id: null, interaction_id: null,
        });
    }
    for (const fields of [
      { command_id: "" }, { operation: "" }, { operation_version: 0 }, { operation_version: -1 },
      { payload_hash: "" }, { expected_revision: -1 },
    ] as Values[]) {
      expect(() => insert("conversation_command_outbox", fields)).toThrow(/CHECK constraint failed/);
    }
    for (const field of ["command_id", "operation", "operation_version", "payload_hash"]) {
      expect(() => insert("conversation_command_outbox", { [field]: null })).toThrow(/NOT NULL constraint failed/);
    }
  });

  it("rejects outbox intents with mixed local conversation/turn/run/event envelopes", () => {
    insert("conversation_event");
    insert("conversation_event", { event_id: "event-c", turn_id: "turn-c", run_id: "run-c", message_id: "message-c", seq: 2 });
    insert("conversation_event", {
      event_id: "event-b", conversation_id: "conversation-b", turn_id: "turn-b", run_id: "run-b", message_id: "message-b",
    });
    insert("conversation_event", {
      event_id: "event-session", seq: 3, type: "conversation.created", turn_id: null, run_id: null, message_id: null,
    });
    for (const fields of [
      { conversation_id: "conversation-b" }, { turn_id: "turn-c" }, { run_id: "run-c" },
      { turn_id: "turn-c", run_id: "run-c" }, { event_id: "event-c" }, { event_id: "absent-event" },
      { event_id: "event-session" }, { conversation_id: "conversation-b", turn_id: "turn-b", run_id: "run-b" },
    ] as Values[]) {
      expect(() => insert("conversation_command_outbox", fields)).toThrow(/FOREIGN KEY constraint failed/);
    }
    insert("conversation_command_outbox");
  });

  it("checks optional local projection/id/revision triples without cross-conversation or cross-version mixing", () => {
    insert("conversation_event");
    insert("conversation_interaction_projection");
    insert("conversation_interaction_projection", { id: "projection-next", observed_revision: 1 });
    insert("conversation_interaction_projection", { id: "projection-other-interaction", interaction_id: "other-interaction" });
    insert("conversation_interaction_projection", {
      id: "projection-b", conversation_id: "conversation-b", turn_id: "turn-b", run_id: "run-b", message_id: "message-b",
    });
    const response = {
      operation: "interaction.respond", interaction_projection_id: "projection-a", interaction_id: "external-interaction-a",
      expected_revision: 0,
    };
    for (const fields of [
      { interaction_projection_id: null }, { interaction_id: null }, { expected_revision: null },
      { interaction_projection_id: null, interaction_id: null, expected_revision: -1 },
    ] as Values[]) {
      expect(() => insert("conversation_command_outbox", { ...response, ...fields })).toThrow(/CHECK constraint failed/);
    }
    for (const fields of [
      { interaction_projection_id: "absent-projection" }, { interaction_id: "other-interaction" },
      { expected_revision: 1 }, { interaction_projection_id: "projection-next" },
      { interaction_projection_id: "projection-other-interaction" }, { interaction_projection_id: "projection-b" },
    ] as Values[]) {
      expect(() => insert("conversation_command_outbox", { ...response, ...fields })).toThrow(/FOREIGN KEY constraint failed/);
    }
    insert("conversation_command_outbox", response);
    insert("conversation_command_outbox", {
      ...response, id: "outbox-next", command_id: "command-next", interaction_projection_id: "projection-next", expected_revision: 1,
    });
    expect(() => db.prepare("UPDATE conversation_interaction_projection SET observed_revision = 2 WHERE id = 'projection-a'").run())
      .toThrow(/FOREIGN KEY constraint failed/);
    expect(db.prepare("SELECT interaction_projection_id, expected_revision FROM conversation_command_outbox ORDER BY expected_revision").all())
      .toEqual([
        { interaction_projection_id: "projection-a", expected_revision: 0 },
        { interaction_projection_id: "projection-next", expected_revision: 1 },
      ]);
  });

  it("allows a response to a prior turn's observation in the same conversation; subject and permission checks remain in services", () => {
    insert("conversation_event", { turn_id: "turn-c", run_id: "run-c", message_id: "message-c" });
    insert("conversation_interaction_projection");
    insert("conversation_command_outbox", {
      turn_id: "turn-c", run_id: "run-c",
      operation: "interaction.respond", interaction_projection_id: "projection-a", interaction_id: "external-interaction-a",
    });
    expect(db.prepare("SELECT turn_id FROM conversation_command_outbox").get()).toEqual({ turn_id: "turn-c" });
  });

  it("checks all six outbox statuses, claim owner/time and acceptance receipts, not CAS ownership, dispatch or completed effects", () => {
    insert("conversation_event");
    for (const fields of [
      { status: "claimed" }, { status: "claimed", claimed_by: "dispatcher-a" },
      { status: "claimed", claimed_at: now }, { status: "accepted" }, { status: "accepted", receipt_ref: null },
      { claim_version: -1 }, { status: "outcome_unknown" }, { status: "retry-anyway" },
    ] as Values[]) {
      expect(() => insert("conversation_command_outbox", fields)).toThrow(/CHECK constraint failed/);
    }
    insert("conversation_command_outbox");
    expect(db.prepare("SELECT status, claim_version, claimed_by, claimed_at, receipt_ref FROM conversation_command_outbox").get())
      .toEqual({ status: "pending", claim_version: 0, claimed_by: null, claimed_at: null, receipt_ref: null });
    expect(() => db.prepare("UPDATE conversation_command_outbox SET status = 'accepted'").run())
      .toThrow(/CHECK constraint failed/);
    db.prepare(`UPDATE conversation_command_outbox SET status = 'claimed',
      claimed_by = 'dispatcher-a', claimed_at = ?, claim_version = 1`).run(now);
    expect(db.prepare("SELECT status, claimed_by, claimed_at, claim_version FROM conversation_command_outbox").get())
      .toEqual({ status: "claimed", claimed_by: "dispatcher-a", claimed_at: now, claim_version: 1 });
    expect(() => db.prepare("UPDATE conversation_command_outbox SET claimed_by = NULL").run())
      .toThrow(/CHECK constraint failed/);
    expect(() => db.prepare("UPDATE conversation_command_outbox SET claimed_at = NULL").run())
      .toThrow(/CHECK constraint failed/);
    db.prepare("UPDATE conversation_command_outbox SET status = 'accepted', receipt_ref = 'external-receipt-a'").run();
    expect(db.prepare("SELECT status, receipt_ref, claim_version FROM conversation_command_outbox").get())
      .toEqual({ status: "accepted", receipt_ref: "external-receipt-a", claim_version: 1 });
    expect(() => db.prepare("UPDATE conversation_command_outbox SET receipt_ref = NULL").run())
      .toThrow(/CHECK constraint failed/);
    for (const status of ["pending", "rejected", "authorization_required", "reconcile_required"]) {
      db.prepare("UPDATE conversation_command_outbox SET status = ?, receipt_ref = NULL").run(status);
      expect(db.prepare("SELECT status, receipt_ref FROM conversation_command_outbox").get())
        .toEqual({ status, receipt_ref: null });
    }
  });

  it("accepts cancel_requested and checks terminal timestamps, not a full transition state machine", () => {
    const update = db.prepare("UPDATE conversation_turn SET status = ?, ended_at = ? WHERE id = 'turn-a'");
    update.run("running", null);
    update.run("cancel_requested", null);
    expect(db.prepare("SELECT status, ended_at FROM conversation_turn WHERE id = 'turn-a'").get())
      .toEqual({ status: "cancel_requested", ended_at: null });
    expect(() => update.run("cancel_pending", null)).toThrow(/CHECK constraint failed/);
    for (const terminal of ["completed", "failed", "cancelled"]) {
      expect(() => update.run(terminal, null)).toThrow(/CHECK constraint failed/);
      update.run(terminal, now);
    }
    // This succeeds: transition history and confirmation of stopped execution require application guards.
    update.run("queued", null);
    update.run("interrupted", null);
    expect(db.prepare("SELECT status, ended_at FROM conversation_turn WHERE id = 'turn-a'").get())
      .toEqual({ status: "interrupted", ended_at: null });
  });
});
