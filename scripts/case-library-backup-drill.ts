import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CaseDao,
  openDatabase,
  type Db,
  type CaseSummaryInput,
} from "../packages/core-storage/src/index";
import { createDataBackupHandlers } from "../packages/app-main/src/data-backup-handlers";

const SCHEMA = "mx.case-library-backup-drill.v1" as const;
const FIXED_NOW = "2026-09-17T00:00:00.000Z";
const TEST_FAILURE_ENV = "MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE";
const TEST_FAILURE_MESSAGE_ENV = "MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE_MESSAGE";
const TEST_FAILURE_KIND_ENV = "MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE_KIND";
const TEST_FAILURE_STAGES = {
  setup: "setup",
  open: "open",
  execute: "execute",
  cleanup: "cleanup",
  beforeOpen: "before-open",
  afterFixtures: "after-fixtures",
  duringCleanup: "during-cleanup",
} as const;
type FailureStage = "setup" | "open" | "execute" | "cleanup";
type FailureCode =
  | "BACKUP_DRILL_SETUP_FAILED"
  | "BACKUP_DRILL_OPEN_FAILED"
  | "BACKUP_DRILL_EXECUTION_FAILED"
  | "BACKUP_DRILL_CLEANUP_FAILED";
const FAILURE_DETAILS: Record<FailureStage, { code: FailureCode; message: string }> = {
  setup: {
    code: "BACKUP_DRILL_SETUP_FAILED",
    message: "The local backup drill failed during setup.",
  },
  open: {
    code: "BACKUP_DRILL_OPEN_FAILED",
    message: "The local backup drill failed while opening isolated storage.",
  },
  execute: {
    code: "BACKUP_DRILL_EXECUTION_FAILED",
    message: "The local backup drill failed during execution.",
  },
  cleanup: {
    code: "BACKUP_DRILL_CLEANUP_FAILED",
    message: "The local backup drill failed during cleanup.",
  },
};
const SENSITIVE_APPLICATION_DATA = "sensitive-application-data" as const;
const SECRET_VALUES = [
  "fixture-skill-api-key-6f9a",
  "fixture-agent-authorization-41cd",
  "fixture-report-bearer-c680",
  "fixture-vault-file-secret-b372",
  "fixture-backups-secret-239a",
  "fixture-external-log-secret-a814",
  "fixture-root-api-key-b954",
  "fixture-state-password-34ae",
] as const;
const EXPECTED_MANIFEST_PATHS = [
  "agents/fixture.json",
  "agents/preserved-collision.txt",
  "mcp-servers.json",
  "reports/fixture-safe.txt",
  "reports/preserved-collision.txt",
  "skills-state.json",
  "skills/fixture.json",
  "skills/preserved-collision.txt",
  "storage.db",
] as const;
const COLLISION_PATHS = [
  "agents/preserved-collision.txt",
  "reports/preserved-collision.txt",
  "skills/preserved-collision.txt",
] as const;
const SECOND_IMPORT_PRESERVED_PATHS = [
  "agents/fixture.json",
  "agents/preserved-collision.txt",
  "reports/fixture-safe.txt",
  "reports/preserved-collision.txt",
  "skills/fixture.json",
  "skills/preserved-collision.txt",
] as const;
const SUPPORTED_IMPORT_TABLES = [
  "ticket",
  "task_session",
  "analysis_report",
  "fix_plan",
  "patch_set",
  "commit_record",
  "verification",
  "approval",
  "pull_state",
  "filter_preset",
  "case_summary",
  "task_effect",
  "audit_event",
] as const;
const CASE_COLUMNS = [
  "id",
  "summary",
  "root_cause",
  "solution",
  "outcome",
  "tags",
  "created_at",
  "updated_at",
  "evidence_signature",
  "category",
  "route_decision",
  "quality",
  "source",
  "status",
  "hit_count",
  "last_hit_at",
  "weight",
  "review_required",
  "embedding",
] as const;

const SOURCE_CASES: readonly CaseSummaryInput[] = [
  {
    id: "case-builtin-active",
    summary: "Built-in verified route",
    rootCause: "A deterministic built-in root cause",
    solution: "Apply the built-in remediation",
    outcome: "verified",
    tags: ["builtin", "verified"],
    createdAt: "2026-01-10T01:00:00.000Z",
    updatedAt: "2026-09-16T02:00:00.000Z",
    evidenceSignature: "sig:builtin:active",
    category: "routing",
    routeDecision: { route: "builtin", confidence: 1, gates: ["G1", "G2"] },
    quality: 9,
    source: "builtin",
    status: "active",
    hitCount: 4,
    lastHitAt: "2026-09-16T03:00:00.000Z",
    weight: 1,
    reviewRequired: false,
    embedding: [0.25, -0.5, 1],
  },
  {
    id: "case-auto-review",
    summary: "Auto case awaiting review",
    rootCause: "Automated evidence changed",
    solution: "Review the changed source and rerun",
    outcome: "rejected",
    tags: ["auto", "review"],
    createdAt: "2026-02-11T04:00:00.000Z",
    updatedAt: "2026-08-20T05:00:00.000Z",
    evidenceSignature: "sig:auto:review",
    category: "governance",
    routeDecision: { route: "specialist", reason: "source_changed", retry: false },
    quality: 0,
    source: "auto",
    status: "needs_review",
    hitCount: 2,
    lastHitAt: "2026-08-18T00:00:00.000Z",
    weight: 0.5,
    reviewRequired: true,
    embedding: null,
  },
  {
    id: "case-manual-excluded",
    summary: "Manual case excluded by quality",
    rootCause: "The manual conclusion was contradicted",
    solution: "Exclude it from future retrieval",
    outcome: "aborted",
    tags: ["manual", "excluded"],
    createdAt: "2026-03-12T06:00:00.000Z",
    updatedAt: "2026-07-01T07:00:00.000Z",
    evidenceSignature: "sig:manual:excluded",
    category: "quality",
    routeDecision: { route: "none", contradictionIds: ["evidence-7"] },
    quality: -7,
    source: "manual",
    status: "excluded",
    hitCount: 0,
    lastHitAt: null,
    weight: 0,
    reviewRequired: true,
    embedding: [-1, 0, 1],
  },
  {
    id: "case-auto-other",
    summary: "Auto case with a non-standard outcome",
    rootCause: "A fallback route completed with warnings",
    solution: "Retain for governance accounting",
    outcome: "warning",
    tags: ["auto", "other-outcome"],
    createdAt: "2026-09-01T08:00:00.000Z",
    updatedAt: "2026-09-15T09:00:00.000Z",
    evidenceSignature: "sig:auto:other",
    category: "fallback",
    routeDecision: { route: "fallback", nested: { bounded: true } },
    quality: 3,
    source: "auto",
    status: "active",
    hitCount: 1,
    lastHitAt: FIXED_NOW,
    weight: 0.75,
    reviewRequired: false,
    embedding: [0.125],
  },
];

const LOCAL_EXTRA_CASE: CaseSummaryInput = {
  id: "case-local-extra",
  summary: "Target-only local case",
  rootCause: "This row exists only on the target",
  solution: "Preserve it while merging the backup",
  outcome: "verified",
  tags: ["local", "preserve"],
  createdAt: "2026-09-10T10:00:00.000Z",
  updatedAt: "2026-09-16T11:00:00.000Z",
  evidenceSignature: "sig:local:extra",
  category: "local",
  routeDecision: { route: "local-only" },
  quality: 5,
  source: "manual",
  status: "active",
  hitCount: 6,
  lastHitAt: "2026-09-16T12:00:00.000Z",
  weight: 0.8,
  reviewRequired: false,
  embedding: [0.8, 0.2],
};

interface BackupManifestFile {
  path: string;
  sha256: string;
  size: number;
  sensitivity?: typeof SENSITIVE_APPLICATION_DATA;
}
interface BackupManifest {
  format: string;
  version: number;
  createdAt: string;
  files: BackupManifestFile[];
  excluded: string[];
  sensitiveFiles: Array<{
    path: "storage.db";
    label: typeof SENSITIVE_APPLICATION_DATA;
  }>;
}
interface SqliteEvidence {
  integrity: "ok";
  foreignKeyViolations: number;
}
interface HashSnapshot {
  aggregateSha256: string;
  entries: Array<{ name: string; rows?: number; sha256: string }>;
}

export interface CaseLibraryBackupDrillEvidence {
  schema: typeof SCHEMA;
  status: "passed" | "failed";
  scope: "local-isolated";
  productionQualification: "not_run";
  fixedNow: typeof FIXED_NOW;
  checks?: {
    manifest: {
      status: "passed";
      fileCount: number;
      paths: string[];
      aggregateSha256: string;
      storageDatabaseSensitivity: typeof SENSITIVE_APPLICATION_DATA;
    };
    sqlite: { exported: SqliteEvidence; target: SqliteEvidence; repeat: SqliteEvidence };
    canonicalRestore: {
      status: "matched-export-and-idempotent";
      manifestFiles: {
        count: number;
        exportSha256: string;
        firstImportSha256: string;
        secondImportSha256: string;
      };
      supportedImportSurface: {
        kind: "supported-import-surface";
        count: number;
        tableNames: string[];
        exportSha256: string;
        firstImportSha256: string;
        secondImportSha256: string;
      };
    };
    caseSummary: {
      status: "passed";
      fields: string[];
      sourceRows: number;
      importedCanonicalRowSha256: string;
    };
    metrics: { status: "passed"; canonicalSha256: string; recentHitWindowDays: number };
    targetExtraData: {
      status: "preserved";
      caseId: string;
      ticketKey: string;
      jsonRecordId: string;
      firstImportSha256: string;
      secondImportSha256: string;
    };
    fileCollisions: {
      status: "preserved-and-skipped";
      paths: string[];
      firstImport: { preservedFiles: string[]; skippedFiles: string[] };
      secondImport: { preservedFiles: string[]; skippedFiles: string[] };
      localContentSha256: string;
    };
    repeatImport: { status: "idempotent"; canonicalStateSha256: string };
    negativeCases: {
      tampered: "rejected";
      missing: "rejected";
      unsafePath: "rejected";
      outsideAllowlist: "rejected";
      invalidDatabaseSensitivity: "rejected";
      missingSensitiveFilesRegistry: "rejected";
    };
    secrets: {
      status: "excluded-and-sanitized";
      plaintextValuesAbsent: number;
      sanitizedStructuredFiles: string[];
      excludedTextFiles: string[];
      vaultReferencePreserved: true;
    };
  };
  failure?: {
    code: FailureCode;
    stage: FailureStage;
    message: string;
  };
}

function sha256Buffer(value: Buffer | string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}
function sha256File(file: string): string {
  return sha256Buffer(fs.readFileSync(file));
}
function canonicalize(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return { $bufferHex: value.toString("hex") };
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}
function canonicalHash(value: unknown): string {
  return sha256Buffer(JSON.stringify(canonicalize(value)));
}
function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function seedImportedTables(db: Db): void {
  db.prepare(
    `INSERT INTO ticket (key, title, type, status, priority, assignee, reporter, project, components, labels, fix_versions, affects_versions, description_md, environment, url, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "MX-BACKUP",
    "Backup fixture ticket",
    "Bug",
    "Open",
    "High",
    "fixture-owner",
    "fixture-reporter",
    "MX",
    '["core"]',
    '["backup"]',
    "[]",
    "[]",
    "fixture description",
    "local",
    "https://example.invalid/MX-BACKUP",
    "2026-09-16T00:00:00.000Z",
    "2026-09-01T00:00:00.000Z",
  );
  db.prepare(
    `INSERT INTO task_session (id, ticket_key, phase, queue_state, workspace, source_repos, branch, created_at, updated_at, node_index, output_json, pending_json, last_error, queue_order, queued_at, waiting_resource) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "task-backup",
    "MX-BACKUP",
    "VERIFIED",
    "COMPLETED",
    "/workspace/fixture",
    '["repo"]',
    "fixture-branch",
    "2026-09-01T01:00:00.000Z",
    "2026-09-16T01:00:00.000Z",
    8,
    '{"ok":true}',
    null,
    null,
    null,
    null,
    null,
  );
  db.prepare(
    "INSERT INTO analysis_report (id, task_id, category, hypotheses, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    "analysis-backup",
    "task-backup",
    "runtime",
    '["fixture"]',
    '{"ref":"fixture"}',
    "2026-09-02T00:00:00.000Z",
  );
  db.prepare(
    "INSERT INTO fix_plan (id, task_id, strategy, file_changes, risk, test_plan, status, base_sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "plan-backup",
    "task-backup",
    "repair",
    '["fixture.ts"]',
    "low",
    "run tests",
    "approved",
    "base-fixture",
  );
  db.prepare("INSERT INTO patch_set (id, plan_id, diff_text, base_sha) VALUES (?, ?, ?, ?)").run(
    "patch-backup",
    "plan-backup",
    "diff --git fixture",
    "base-fixture",
  );
  db.prepare(
    "INSERT INTO commit_record (id, task_id, hash, message, branch, pushed, push_remote, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "commit-backup",
    "task-backup",
    "deadbeef",
    "fixture commit",
    "fixture-branch",
    0,
    null,
    "2026-09-03T00:00:00.000Z",
  );
  db.prepare(
    "INSERT INTO verification (id, task_id, checklist, status, finished_at) VALUES (?, ?, ?, ?, ?)",
  ).run("verification-backup", "task-backup", '["tests"]', "passed", "2026-09-04T00:00:00.000Z");
  db.prepare(
    `INSERT INTO approval (id, task_id, kind, status, approver_note, created_at, decided_at, payload_json, payload_hash, ticket_key, transition_id, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "approval-backup",
    "task-backup",
    "G4",
    "approved",
    "fixture approval",
    "2026-09-03T01:00:00.000Z",
    "2026-09-03T02:00:00.000Z",
    '{"approved":true}',
    "payload-fixture",
    "MX-BACKUP",
    "31",
    "2026-09-04T00:00:00.000Z",
    "2026-09-03T02:00:00.000Z",
  );
  db.prepare(
    "INSERT INTO pull_state (fingerprint, cursor, last_updated_at, total_fetched, finished) VALUES (?, ?, ?, ?, ?)",
  ).run("pull-backup", 17, "2026-09-16T00:00:00.000Z", 17, 1);
  db.prepare(
    "INSERT INTO filter_preset (id, name, logic, conditions, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(
    "filter-backup",
    "Backup filter",
    "AND",
    '[{"field":"status","op":"eq","value":"Open"}]',
    "2026-09-16T00:00:00.000Z",
  );
  db.prepare(
    "INSERT INTO task_effect (task_id, kind, attempt, operation_key, request_json, checkpoint_json, status, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "task-backup",
    "commit",
    0,
    "task-backup:0:commit",
    '{"fixture":true}',
    '{"phase":"before"}',
    "completed",
    '{"sha":"deadbeef"}',
  );
  db.prepare(
    "INSERT INTO audit_event (ts, actor, action, task_id, trace_id, payload, result) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "2026-09-05T00:00:00.000Z",
    "fixture",
    "backup.seed",
    "task-backup",
    "trace-backup",
    '{"fixture":true}',
    '{"ok":true}',
  );
}

function seedSourceWorkspace(root: string, db: Db): void {
  seedImportedTables(db);
  const cases = new CaseDao(db);
  for (const fixture of SOURCE_CASES) cases.upsert(fixture);
  writeJson(path.join(root, "mcp-servers.json"), {
    version: 1,
    servers: [
      {
        id: "source-server",
        enabled: true,
        transport: "stdio",
        command: "fixture-command",
        apiKey: SECRET_VALUES[6],
        nested: { token: "vault://fixture/source-token" },
      },
    ],
  });
  writeJson(path.join(root, "skills-state.json"), {
    version: 1,
    states: [{ id: "fixture-skill", enabled: true, password: SECRET_VALUES[7] }],
  });
  writeJson(path.join(root, "skills", "fixture.json"), {
    id: "fixture-skill",
    enabled: true,
    settings: { apiKey: SECRET_VALUES[0], endpoint: "https://example.invalid" },
  });
  writeJson(path.join(root, "agents", "fixture.json"), {
    id: "fixture-agent",
    version: 1,
    runtime: { Authorization: SECRET_VALUES[1], model: "fixture" },
  });
  for (const relativePath of COLLISION_PATHS) {
    const file = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `backup collision fixture for ${relativePath}\n`);
  }
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "reports", "fixture-safe.txt"),
    "deterministic safe report fixture\n",
  );
  fs.writeFileSync(
    path.join(root, "reports", "fixture-secret.txt"),
    `Authorization: Bearer ${SECRET_VALUES[2]}\n`,
  );
  fs.mkdirSync(path.join(root, "vault"), { recursive: true });
  fs.writeFileSync(path.join(root, "vault", "fixture.secret"), SECRET_VALUES[3]);
  fs.mkdirSync(path.join(root, "backups"), { recursive: true });
  fs.writeFileSync(path.join(root, "backups", "recursive.secret"), SECRET_VALUES[4]);
  fs.mkdirSync(path.join(root, "external-downloads"), { recursive: true });
  fs.writeFileSync(path.join(root, "external-downloads", "download.log"), SECRET_VALUES[5]);
}

function seedTargetExtra(root: string, db: Db): void {
  new CaseDao(db).upsert(LOCAL_EXTRA_CASE);
  db.prepare(
    `INSERT INTO ticket (key, title, type, status, priority, components, labels, fix_versions, affects_versions, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "MX-LOCAL",
    "Target-only local ticket",
    "Task",
    "Open",
    "Low",
    "[]",
    '["local"]',
    "[]",
    "[]",
    "2026-09-16T12:00:00.000Z",
    "2026-09-10T12:00:00.000Z",
  );
  writeJson(path.join(root, "mcp-servers.json"), {
    version: 1,
    servers: [{ id: "target-local-server", enabled: true, transport: "stdio", command: "local" }],
  });
  for (const relativePath of COLLISION_PATHS) {
    const file = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `local preserved collision for ${relativePath}\n`);
  }
}

function readManifest(backupRoot: string): BackupManifest {
  return JSON.parse(
    fs.readFileSync(path.join(backupRoot, "manifest.json"), "utf8"),
  ) as BackupManifest;
}
function verifyManifest(backupRoot: string): {
  fileCount: number;
  paths: string[];
  aggregateSha256: string;
  storageDatabaseSensitivity: typeof SENSITIVE_APPLICATION_DATA;
} {
  const manifest = readManifest(backupRoot);
  assert.equal(manifest.format, "mx-jira-agent-backup");
  assert.equal(manifest.version, 1);
  assert.ok(Number.isFinite(Date.parse(manifest.createdAt)));
  assert.deepEqual(
    manifest.files.map((file) => file.path),
    [...EXPECTED_MANIFEST_PATHS],
  );
  assert.equal(new Set(manifest.files.map((file) => file.path)).size, manifest.files.length);
  const databaseFile = manifest.files.find((file) => file.path === "storage.db");
  assert.deepEqual(databaseFile?.sensitivity, SENSITIVE_APPLICATION_DATA);
  assert.deepEqual(manifest.sensitiveFiles, [
    { path: "storage.db", label: SENSITIVE_APPLICATION_DATA },
  ]);
  assert.ok(
    manifest.files
      .filter((file) => file.path !== "storage.db")
      .every((file) => file.sensitivity === undefined),
  );
  assert.ok(manifest.excluded.some((entry) => entry.includes("vault/**")));
  assert.ok(manifest.excluded.some((entry) => entry.includes("backups/**")));
  assert.ok(manifest.excluded.some((entry) => entry.includes("外部日志")));
  for (const file of manifest.files) {
    const absolute = path.join(backupRoot, file.path);
    assert.ok(fs.statSync(absolute).isFile());
    assert.equal(fs.statSync(absolute).size, file.size);
    assert.equal(sha256File(absolute), file.sha256);
  }
  return {
    fileCount: manifest.files.length,
    paths: manifest.files.map((file) => file.path),
    aggregateSha256: canonicalHash(manifest.files),
    storageDatabaseSensitivity: SENSITIVE_APPLICATION_DATA,
  };
}
function sqliteEvidence(db: Db): SqliteEvidence {
  const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
  const foreignKeys = db.prepare("PRAGMA foreign_key_check").all();
  assert.equal(integrity.integrity_check, "ok");
  assert.equal(foreignKeys.length, 0);
  return { integrity: "ok", foreignKeyViolations: 0 };
}
function sqliteFileEvidence(file: string): SqliteEvidence {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return sqliteEvidence(db);
  } finally {
    db.close();
  }
}
function assertCaseColumns(db: Db): void {
  const columns = db.prepare("PRAGMA table_info(case_summary)").all() as Array<{ name: string }>;
  assert.deepEqual(
    columns.map((column) => column.name),
    [...CASE_COLUMNS],
  );
}
function rawCaseRows(db: Db, ids?: readonly string[]): Record<string, unknown>[] {
  const select = `SELECT ${CASE_COLUMNS.join(", ")} FROM case_summary`;
  if (!ids) return db.prepare(select + " ORDER BY id").all() as Record<string, unknown>[];
  const sortedIds = [...ids].sort();
  return db
    .prepare(`${select} WHERE id IN (${sortedIds.map(() => "?").join(", ")}) ORDER BY id`)
    .all(...sortedIds) as Record<string, unknown>[];
}
function importedCaseHash(db: Db): string {
  return canonicalHash(
    rawCaseRows(
      db,
      SOURCE_CASES.map((fixture) => fixture.id),
    ),
  );
}
function tableSnapshot(db: Db): HashSnapshot {
  const entries = SUPPORTED_IMPORT_TABLES.map((name) => {
    const columns = (
      db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>
    ).map((column) => column.name);
    assert.ok(columns.length > 0, `missing imported table: ${name}`);
    const rows = db
      .prepare(`SELECT ${columns.map((column) => `"${column}"`).join(", ")} FROM "${name}"`)
      .all() as Record<string, unknown>[];
    const normalizedRows = rows
      .map(canonicalize)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    return { name, rows: rows.length, sha256: canonicalHash({ columns, rows: normalizedRows }) };
  });
  return { entries, aggregateSha256: canonicalHash(entries) };
}
function manifestRestoreSnapshot(root: string, db: Db, manifest: BackupManifest): HashSnapshot {
  const databaseHash = tableSnapshot(db).aggregateSha256;
  const entries = manifest.files.map((file) => ({
    name: file.path,
    sha256: file.path === "storage.db" ? databaseHash : sha256File(path.join(root, file.path)),
  }));
  return { entries, aggregateSha256: canonicalHash(entries) };
}
function collisionStateHash(root: string): string {
  return canonicalHash(
    COLLISION_PATHS.map((relativePath) => ({
      relativePath,
      content: fs.readFileSync(path.join(root, relativePath), "utf8"),
    })),
  );
}
function extraStateHash(root: string, db: Db): string {
  const localTicket = db.prepare("SELECT * FROM ticket WHERE key = ?").get("MX-LOCAL");
  const localCase = rawCaseRows(db, [LOCAL_EXTRA_CASE.id]);
  const mcp = JSON.parse(fs.readFileSync(path.join(root, "mcp-servers.json"), "utf8")) as {
    servers: Array<{ id: string }>;
  };
  const localServer = mcp.servers.find((server) => server.id === "target-local-server");
  assert.ok(localTicket);
  assert.equal(localCase.length, 1);
  assert.ok(localServer);
  return canonicalHash({ localTicket, localCase, localServer });
}
function verifySecretBoundaries(backupRoot: string): void {
  const manifest = readManifest(backupRoot);
  assert.ok(manifest.files.every((file) => !file.path.startsWith("vault/")));
  assert.ok(manifest.files.every((file) => !file.path.startsWith("backups/")));
  assert.ok(manifest.files.every((file) => !file.path.startsWith("external-downloads/")));
  assert.ok(manifest.files.every((file) => file.path !== "reports/fixture-secret.txt"));
  assert.ok(manifest.excluded.some((entry) => entry.includes("reports/fixture-secret.txt")));
  for (const file of manifest.files) {
    const bytes = fs.readFileSync(path.join(backupRoot, file.path));
    for (const secret of SECRET_VALUES)
      assert.equal(bytes.includes(secret), false, `${file.path} leaked a fixture secret`);
  }
  const skill = JSON.parse(
    fs.readFileSync(path.join(backupRoot, "skills", "fixture.json"), "utf8"),
  ) as Record<string, unknown>;
  const agent = JSON.parse(
    fs.readFileSync(path.join(backupRoot, "agents", "fixture.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.deepEqual(skill.settings, { endpoint: "https://example.invalid" });
  assert.deepEqual(agent.runtime, { model: "fixture" });
  const mcp = JSON.parse(fs.readFileSync(path.join(backupRoot, "mcp-servers.json"), "utf8")) as {
    servers: Array<Record<string, unknown>>;
  };
  assert.equal("apiKey" in mcp.servers[0], false);
  assert.deepEqual(mcp.servers[0].nested, { token: "vault://fixture/source-token" });
  const skillsState = JSON.parse(
    fs.readFileSync(path.join(backupRoot, "skills-state.json"), "utf8"),
  ) as { states: Array<Record<string, unknown>> };
  assert.equal("password" in skillsState.states[0], false);
}
function cloneBackup(source: string, destination: string): void {
  fs.cpSync(source, destination, { recursive: true, errorOnExist: true });
}
async function expectRejectedImport(
  backupRoot: string,
  workspaceRoot: string,
  db: Db,
  expectedMessage: RegExp,
): Promise<void> {
  const before = tableSnapshot(db);
  await assert.rejects(
    createDataBackupHandlers({
      workspaceRoot,
      backupsRoot: path.join(workspaceRoot, "backups"),
      db,
      selectImportDirectory: async () => backupRoot,
    }).import(),
    expectedMessage,
  );
  assert.deepEqual(tableSnapshot(db), before, "rejected import changed target database data");
}
function assertSameSnapshot(label: string, expected: HashSnapshot, actual: HashSnapshot): void {
  assert.deepEqual(actual.entries, expected.entries, `${label} entries differ`);
  assert.equal(actual.aggregateSha256, expected.aggregateSha256, `${label} aggregate differs`);
}

function failedEvidence(stage: FailureStage): CaseLibraryBackupDrillEvidence {
  return {
    schema: SCHEMA,
    status: "failed",
    scope: "local-isolated",
    productionQualification: "not_run",
    fixedNow: FIXED_NOW,
    failure: { stage, ...FAILURE_DETAILS[stage] },
  };
}

function failureStageMatches(configuredStage: string | undefined, stage: FailureStage): boolean {
  if (configuredStage === stage) return true;
  return (
    (configuredStage === TEST_FAILURE_STAGES.beforeOpen && stage === "setup") ||
    (configuredStage === TEST_FAILURE_STAGES.afterFixtures && stage === "execute") ||
    (configuredStage === TEST_FAILURE_STAGES.duringCleanup && stage === "cleanup")
  );
}

function throwInjectedFailure(
  options: { testFailureStage?: string; testFailure?: unknown },
  stage: FailureStage,
): void {
  if (!failureStageMatches(options.testFailureStage, stage)) return;
  throw options.testFailure ?? new Error("Injected backup drill failure");
}

export async function runCaseLibraryBackupDrill(
  options: { testFailureStage?: string; testFailure?: unknown } = {},
): Promise<CaseLibraryBackupDrillEvidence> {
  let isolatedRoot: string | undefined;
  const openedDatabases: Db[] = [];
  let evidence: CaseLibraryBackupDrillEvidence | undefined;
  let activeStage: FailureStage = "setup";
  try {
    isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-case-library-backup-drill-"));
    const sourceRoot = path.join(isolatedRoot, "source");
    const targetRoot = path.join(isolatedRoot, "target");
    const repeatRoot = path.join(isolatedRoot, "repeat");
    const exportParent = path.join(isolatedRoot, "exports");
    const negativeRoot = path.join(isolatedRoot, "negative");
    for (const root of [sourceRoot, targetRoot, repeatRoot, exportParent, negativeRoot])
      fs.mkdirSync(root, { recursive: true });
    throwInjectedFailure(options, "setup");

    activeStage = "open";
    throwInjectedFailure(options, "open");
    const sourceDb = openDatabase(path.join(sourceRoot, "storage.db"));
    openedDatabases.push(sourceDb);
    const targetDb = openDatabase(path.join(targetRoot, "storage.db"));
    openedDatabases.push(targetDb);
    const repeatDb = openDatabase(path.join(repeatRoot, "storage.db"));
    openedDatabases.push(repeatDb);
    const negativeDb = openDatabase(path.join(negativeRoot, "storage.db"));
    openedDatabases.push(negativeDb);

    activeStage = "execute";
    seedSourceWorkspace(sourceRoot, sourceDb);
    seedTargetExtra(targetRoot, targetDb);
    assertCaseColumns(sourceDb);
    assertCaseColumns(targetDb);
    assertCaseColumns(repeatDb);
    throwInjectedFailure(options, "execute");

    const sourceRows = rawCaseRows(sourceDb);
    assert.equal(sourceRows.length, SOURCE_CASES.length);
    const sourceCaseHash = canonicalHash(sourceRows);
    const sourceMetrics = new CaseDao(sourceDb).metrics(FIXED_NOW);
    const sourceTables = tableSnapshot(sourceDb);
    assert.ok(sourceTables.entries.every((entry) => entry.rows !== undefined));

    const exported = await createDataBackupHandlers({
      workspaceRoot: sourceRoot,
      backupsRoot: exportParent,
      db: sourceDb,
      selectExportDirectory: async () => exportParent,
    }).export();
    assert.equal(exported.canceled, false);
    const manifestEvidence = verifyManifest(exported.path);
    const manifest = readManifest(exported.path);
    verifySecretBoundaries(exported.path);
    const exportedSqlite = sqliteFileEvidence(path.join(exported.path, "storage.db"));
    const exportedDb = new DatabaseSync(path.join(exported.path, "storage.db"), { readOnly: true });
    let exportedTables: HashSnapshot;
    let exportedFiles: HashSnapshot;
    try {
      exportedTables = tableSnapshot(exportedDb);
      exportedFiles = manifestRestoreSnapshot(exported.path, exportedDb, manifest);
    } finally {
      exportedDb.close();
    }
    assertSameSnapshot("source/export supported import surface", sourceTables, exportedTables);

    const collisionHashBeforeImport = collisionStateHash(targetRoot);
    const targetImport = createDataBackupHandlers({
      workspaceRoot: targetRoot,
      backupsRoot: path.join(targetRoot, "backups"),
      db: targetDb,
      selectImportDirectory: async () => exported.path,
    });
    const firstTargetResult = await targetImport.import();
    assert.deepEqual(firstTargetResult.preservedFiles, [...COLLISION_PATHS]);
    assert.deepEqual(firstTargetResult.skippedFiles, [...COLLISION_PATHS]);
    assert.equal(collisionStateHash(targetRoot), collisionHashBeforeImport);
    const firstExtraHash = extraStateHash(targetRoot, targetDb);
    assert.equal(importedCaseHash(targetDb), sourceCaseHash);
    const secondTargetResult = await targetImport.import();
    assert.deepEqual(secondTargetResult.preservedFiles, [...SECOND_IMPORT_PRESERVED_PATHS]);
    assert.deepEqual(secondTargetResult.skippedFiles, [...SECOND_IMPORT_PRESERVED_PATHS]);
    assert.equal(collisionStateHash(targetRoot), collisionHashBeforeImport);
    const secondExtraHash = extraStateHash(targetRoot, targetDb);
    assert.equal(secondExtraHash, firstExtraHash);

    const repeatImport = createDataBackupHandlers({
      workspaceRoot: repeatRoot,
      backupsRoot: path.join(repeatRoot, "backups"),
      db: repeatDb,
      selectImportDirectory: async () => exported.path,
    });
    await repeatImport.import();
    const firstTables = tableSnapshot(repeatDb);
    const firstFiles = manifestRestoreSnapshot(repeatRoot, repeatDb, manifest);
    assertSameSnapshot("first import supported database surface", exportedTables, firstTables);
    assertSameSnapshot("first import manifest files", exportedFiles, firstFiles);
    await repeatImport.import();
    const secondTables = tableSnapshot(repeatDb);
    const secondFiles = manifestRestoreSnapshot(repeatRoot, repeatDb, manifest);
    assertSameSnapshot("second import supported database surface", exportedTables, secondTables);
    assertSameSnapshot("second import manifest files", firstFiles, secondFiles);
    assert.equal(importedCaseHash(repeatDb), sourceCaseHash);
    assert.deepEqual(new CaseDao(repeatDb).metrics(FIXED_NOW), sourceMetrics);

    const tamperedRoot = path.join(negativeRoot, "tampered");
    cloneBackup(exported.path, tamperedRoot);
    fs.appendFileSync(path.join(tamperedRoot, "storage.db"), "tampered");
    await expectRejectedImport(tamperedRoot, negativeRoot, negativeDb, /备份文件校验失败/);
    const missingRoot = path.join(negativeRoot, "missing");
    cloneBackup(exported.path, missingRoot);
    fs.rmSync(path.join(missingRoot, "reports", "fixture-safe.txt"));
    await expectRejectedImport(missingRoot, negativeRoot, negativeDb, /备份文件缺失|ENOENT/);
    const unsafeRoot = path.join(negativeRoot, "unsafe-path");
    cloneBackup(exported.path, unsafeRoot);
    const unsafeManifest = readManifest(unsafeRoot);
    unsafeManifest.files[0] = { ...unsafeManifest.files[0], path: "../escape.json" };
    writeJson(path.join(unsafeRoot, "manifest.json"), unsafeManifest);
    await expectRejectedImport(unsafeRoot, negativeRoot, negativeDb, /数据备份格式不受支持/);
    const outsideAllowlistRoot = path.join(negativeRoot, "outside-allowlist");
    cloneBackup(exported.path, outsideAllowlistRoot);
    const outsideAllowlistManifest = readManifest(outsideAllowlistRoot);
    outsideAllowlistManifest.files[0] = {
      ...outsideAllowlistManifest.files[0],
      path: "vault/fixture.json",
    };
    writeJson(path.join(outsideAllowlistRoot, "manifest.json"), outsideAllowlistManifest);
    await expectRejectedImport(outsideAllowlistRoot, negativeRoot, negativeDb, /允许的导入路径/);
    const invalidSensitivityRoot = path.join(negativeRoot, "invalid-sensitivity");
    cloneBackup(exported.path, invalidSensitivityRoot);
    const invalidSensitivityManifest = readManifest(invalidSensitivityRoot);
    const invalidDatabaseFile = invalidSensitivityManifest.files.find(
      (file) => file.path === "storage.db",
    );
    assert.ok(invalidDatabaseFile);
    delete invalidDatabaseFile.sensitivity;
    writeJson(path.join(invalidSensitivityRoot, "manifest.json"), invalidSensitivityManifest);
    await expectRejectedImport(
      invalidSensitivityRoot,
      negativeRoot,
      negativeDb,
      /storage\.db 必须标记为敏感应用数据/,
    );
    const missingSensitiveRegistryRoot = path.join(negativeRoot, "missing-sensitive-registry");
    cloneBackup(exported.path, missingSensitiveRegistryRoot);
    const missingSensitiveRegistryManifest = readManifest(missingSensitiveRegistryRoot);
    missingSensitiveRegistryManifest.sensitiveFiles = [];
    writeJson(
      path.join(missingSensitiveRegistryRoot, "manifest.json"),
      missingSensitiveRegistryManifest,
    );
    await expectRejectedImport(
      missingSensitiveRegistryRoot,
      negativeRoot,
      negativeDb,
      /storage\.db.*敏感应用数据/,
    );

    evidence = {
      schema: SCHEMA,
      status: "passed",
      scope: "local-isolated",
      productionQualification: "not_run",
      fixedNow: FIXED_NOW,
      checks: {
        manifest: { status: "passed", ...manifestEvidence },
        sqlite: {
          exported: exportedSqlite,
          target: sqliteEvidence(targetDb),
          repeat: sqliteEvidence(repeatDb),
        },
        canonicalRestore: {
          status: "matched-export-and-idempotent",
          manifestFiles: {
            count: exportedFiles.entries.length,
            exportSha256: exportedFiles.aggregateSha256,
            firstImportSha256: firstFiles.aggregateSha256,
            secondImportSha256: secondFiles.aggregateSha256,
          },
          supportedImportSurface: {
            kind: "supported-import-surface",
            count: exportedTables.entries.length,
            tableNames: exportedTables.entries.map((entry) => entry.name),
            exportSha256: exportedTables.aggregateSha256,
            firstImportSha256: firstTables.aggregateSha256,
            secondImportSha256: secondTables.aggregateSha256,
          },
        },
        caseSummary: {
          status: "passed",
          fields: [...CASE_COLUMNS],
          sourceRows: sourceRows.length,
          importedCanonicalRowSha256: sourceCaseHash,
        },
        metrics: {
          status: "passed",
          canonicalSha256: canonicalHash(sourceMetrics),
          recentHitWindowDays: sourceMetrics.recentHitWindowDays,
        },
        targetExtraData: {
          status: "preserved",
          caseId: LOCAL_EXTRA_CASE.id,
          ticketKey: "MX-LOCAL",
          jsonRecordId: "target-local-server",
          firstImportSha256: firstExtraHash,
          secondImportSha256: secondExtraHash,
        },
        fileCollisions: {
          status: "preserved-and-skipped",
          paths: [...COLLISION_PATHS],
          firstImport: {
            preservedFiles: firstTargetResult.preservedFiles,
            skippedFiles: firstTargetResult.skippedFiles,
          },
          secondImport: {
            preservedFiles: secondTargetResult.preservedFiles,
            skippedFiles: secondTargetResult.skippedFiles,
          },
          localContentSha256: collisionHashBeforeImport,
        },
        repeatImport: {
          status: "idempotent",
          canonicalStateSha256: canonicalHash({ files: secondFiles, tables: secondTables }),
        },
        negativeCases: {
          tampered: "rejected",
          missing: "rejected",
          unsafePath: "rejected",
          outsideAllowlist: "rejected",
          invalidDatabaseSensitivity: "rejected",
          missingSensitiveFilesRegistry: "rejected",
        },
        secrets: {
          status: "excluded-and-sanitized",
          plaintextValuesAbsent: SECRET_VALUES.length,
          sanitizedStructuredFiles: [
            "skills/fixture.json",
            "agents/fixture.json",
            "mcp-servers.json",
            "skills-state.json",
          ],
          excludedTextFiles: ["reports/fixture-secret.txt"],
          vaultReferencePreserved: true,
        },
      },
    };
  } catch {
    evidence = failedEvidence(activeStage);
  } finally {
    let cleanupFailed = false;
    try {
      throwInjectedFailure(options, "cleanup");
    } catch {
      cleanupFailed = true;
    }
    for (const db of openedDatabases.reverse()) {
      try {
        db.close();
      } catch {
        cleanupFailed = true;
      }
    }
    if (isolatedRoot) {
      try {
        fs.rmSync(isolatedRoot, { recursive: true, force: true });
      } catch {
        cleanupFailed = true;
      }
    }
    if (cleanupFailed) evidence = failedEvidence("cleanup");
  }
  return evidence ?? failedEvidence("execute");
}

function testFailureFromEnvironment(): unknown {
  const message = process.env[TEST_FAILURE_MESSAGE_ENV] ?? "Injected backup drill failure";
  switch (process.env[TEST_FAILURE_KIND_ENV]) {
    case "assertion":
      return new assert.AssertionError({ message });
    case "sqlite":
      return Object.assign(new Error(message), { code: "SQLITE_UNEXPECTED" });
    case "value":
      return message;
    default:
      return new Error(message);
  }
}

async function main(): Promise<void> {
  const testFailureStage = process.env[TEST_FAILURE_ENV];
  const evidence = await runCaseLibraryBackupDrill({
    testFailureStage,
    ...(testFailureStage ? { testFailure: testFailureFromEnvironment() } : {}),
  });
  process.stdout.write(JSON.stringify(evidence) + "\n");
  if (evidence.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] && path.basename(process.argv[1]) === "case-library-backup-drill.ts")
  void main();
