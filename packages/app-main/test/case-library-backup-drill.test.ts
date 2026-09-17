import { AssertionError } from "node:assert";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { runCaseLibraryBackupDrill } from "../../../scripts/case-library-backup-drill";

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
const repoRoot = path.resolve(process.cwd(), "../..");

type FailureStage = "setup" | "open" | "execute" | "cleanup";
type FailureKind = "error" | "assertion" | "sqlite" | "value";

const FAILURE_EXPECTATIONS = {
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
} as const;

const ARBITRARY_FAILURE_VALUES = [
  "arbitrary-secret-value-9c2f",
  "/home/private-user/workspace/secret.db",
  "C:\\Users\\private-user\\AppData\\secret.db",
  "\\\\private-server\\restricted-share\\secret.db",
  "SQLITE_CORRUPT: database disk image is malformed",
  "AssertionError: expected private-token to equal safe-token",
] as const;
const ARBITRARY_FAILURE_MESSAGE = ARBITRARY_FAILURE_VALUES.join(" | ");

function runCli(
  options: {
    failureStage?: FailureStage;
    failureKind?: FailureKind;
    failureMessage?: string;
  } = {},
) {
  const env = { ...process.env };
  delete env.MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE;
  delete env.MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE_KIND;
  delete env.MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE_MESSAGE;
  if (options.failureStage) env.MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE = options.failureStage;
  if (options.failureKind) env.MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE_KIND = options.failureKind;
  if (options.failureMessage)
    env.MX_CASE_LIBRARY_BACKUP_DRILL_TEST_FAILURE_MESSAGE = options.failureMessage;

  return spawnSync(
    path.join(repoRoot, "node_modules", ".bin", "tsx"),
    [path.join(repoRoot, "scripts", "case-library-backup-drill.ts")],
    { cwd: repoRoot, encoding: "utf8", env },
  );
}

function expectSanitized(output: string): void {
  expect(output).not.toMatch(/mx-case-library-backup-drill-|\/private\/var\/|\/tmp\//);
  expect(output).not.toMatch(/[A-Za-z]:\\(?:[^\s"']+\\)+[^\s"']*/);
  expect(output).not.toMatch(/\\\\[^\s"']+\\[^\s"']+/);
  expect(output).not.toContain("stack");
  expect(output).not.toContain("AssertionError");
  expect(output).not.toContain("SQLITE_CORRUPT");
  for (const secret of SECRET_VALUES) expect(output).not.toContain(secret);
  for (const value of ARBITRARY_FAILURE_VALUES) expect(output).not.toContain(value);
}

function expectFailureEvidence(evidence: unknown, stage: FailureStage): void {
  expect(evidence).toEqual({
    schema: "mx.case-library-backup-drill.v1",
    status: "failed",
    scope: "local-isolated",
    productionQualification: "not_run",
    fixedNow: "2026-09-17T00:00:00.000Z",
    failure: { stage, ...FAILURE_EXPECTATIONS[stage] },
  });
}

describe("case-library backup/restore drill", () => {
  it("uses production export/import and proves sanitized, canonical, idempotent supported-import-surface evidence", async () => {
    const evidence = await runCaseLibraryBackupDrill();

    expect(evidence).toMatchObject({
      schema: "mx.case-library-backup-drill.v1",
      status: "passed",
      scope: "local-isolated",
      productionQualification: "not_run",
      fixedNow: "2026-09-17T00:00:00.000Z",
      checks: {
        manifest: {
          status: "passed",
          fileCount: 9,
          storageDatabaseSensitivity: "sensitive-application-data",
        },
        canonicalRestore: {
          status: "matched-export-and-idempotent",
          manifestFiles: { count: 9 },
          supportedImportSurface: {
            kind: "supported-import-surface",
            count: 13,
            tableNames: SUPPORTED_IMPORT_TABLES,
          },
        },
        caseSummary: { status: "passed", sourceRows: 4 },
        metrics: { status: "passed", recentHitWindowDays: 30 },
        targetExtraData: {
          status: "preserved",
          caseId: "case-local-extra",
          ticketKey: "MX-LOCAL",
          jsonRecordId: "target-local-server",
        },
        fileCollisions: {
          status: "preserved-and-skipped",
          paths: COLLISION_PATHS,
          firstImport: {
            preservedFiles: COLLISION_PATHS,
            skippedFiles: COLLISION_PATHS,
          },
          secondImport: {
            preservedFiles: SECOND_IMPORT_PRESERVED_PATHS,
            skippedFiles: SECOND_IMPORT_PRESERVED_PATHS,
          },
        },
        repeatImport: { status: "idempotent" },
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
          plaintextValuesAbsent: 8,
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
    });

    const checks = evidence.checks!;
    expect(checks.canonicalRestore.manifestFiles.firstImportSha256).toBe(
      checks.canonicalRestore.manifestFiles.exportSha256,
    );
    expect(checks.canonicalRestore.manifestFiles.secondImportSha256).toBe(
      checks.canonicalRestore.manifestFiles.exportSha256,
    );
    expect(checks.canonicalRestore.supportedImportSurface.firstImportSha256).toBe(
      checks.canonicalRestore.supportedImportSurface.exportSha256,
    );
    expect(checks.canonicalRestore.supportedImportSurface.secondImportSha256).toBe(
      checks.canonicalRestore.supportedImportSurface.exportSha256,
    );
    expect(checks.targetExtraData.secondImportSha256).toBe(
      checks.targetExtraData.firstImportSha256,
    );

    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toContain("full-schema");
    expectSanitized(serialized);
  });

  it("succeeds through the CLI with sanitized machine-readable evidence", () => {
    const result = runCli();

    expect(result.status).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      schema: "mx.case-library-backup-drill.v1",
      status: "passed",
      checks: {
        manifest: { storageDatabaseSensitivity: "sensitive-application-data" },
        canonicalRestore: {
          supportedImportSurface: { kind: "supported-import-surface" },
        },
      },
    });
    expectSanitized(result.stdout + result.stderr);
  });

  it.each([
    ["setup", "error"],
    ["open", "sqlite"],
    ["execute", "assertion"],
    ["cleanup", "value"],
  ] as const)(
    "maps %s subprocess failures to stable sanitized evidence",
    (failureStage, failureKind) => {
      const result = runCli({
        failureStage,
        failureKind,
        failureMessage: ARBITRARY_FAILURE_MESSAGE,
      });

      expect(result.status).toBe(1);
      expect(result.signal).toBeNull();
      expect(result.stderr).toBe("");
      expectFailureEvidence(JSON.parse(result.stdout), failureStage);
      expectSanitized(result.stdout + result.stderr);
    },
  );

  it.each([
    ["setup", new Error(ARBITRARY_FAILURE_MESSAGE)],
    ["open", Object.assign(new Error(ARBITRARY_FAILURE_MESSAGE), { code: "SQLITE_UNEXPECTED" })],
    ["execute", new AssertionError({ message: ARBITRARY_FAILURE_MESSAGE })],
    ["cleanup", ARBITRARY_FAILURE_MESSAGE],
  ] as const)(
    "maps %s function failures to stable sanitized evidence",
    async (failureStage, testFailure) => {
      const evidence = await runCaseLibraryBackupDrill({
        testFailureStage: failureStage,
        testFailure,
      });

      expectFailureEvidence(evidence, failureStage);
      expectSanitized(JSON.stringify(evidence));
    },
  );
});
