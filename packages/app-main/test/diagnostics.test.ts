import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { AuditWriter, openDatabase } from "@jira/core-storage";
import { createDiagHandlers } from "../src/handlers";

function zipEntries(file: string): Map<string, Buffer> {
  const bytes = fs.readFileSync(file);
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 4 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const method = bytes.readUInt16LE(offset + 8);
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    expect(method).toBe(0);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = bytes.subarray(nameStart, nameStart + nameLength).toString("utf8");
    entries.set(name, bytes.subarray(dataStart, dataStart + size));
    offset = dataStart + size;
  }
  return entries;
}

describe("structured diagnostics（P2-04）", () => {
  it("exports redacted local-only evidence with an explicit manifest", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-diag-"));
    const logsDir = path.join(root, "logs");
    const crashDir = path.join(root, "crashes");
    fs.mkdirSync(logsDir);
    fs.mkdirSync(crashDir);
    fs.writeFileSync(
      path.join(root, "config.json"),
      JSON.stringify({ jira: { password: "plain-secret" }, nested: { token: "ghp_abcdefghijklmnop" } }),
    );
    fs.writeFileSync(
      path.join(logsDir, "main.log"),
      ["ordinary line", "Authorization: Bearer abcdefghijklmnop"].join("\n") + "\n",
    );
    fs.writeFileSync(path.join(crashDir, "pending.dmp"), "binary-secret-that-must-not-be-copied");
    const dbPath = path.join(root, "storage.db");
    const db = openDatabase(dbPath);
    const audit = new AuditWriter(db);

    const result = createDiagHandlers({
      audit,
      homeRoot: root,
      dbPath,
      logsDir,
      diagDir: path.join(root, "diagnostics"),
      crashDir,
    }).export();

    expect(result.format).toBe("zip");
    expect(result.missing).toEqual([]);
    expect(fs.existsSync(result.path)).toBe(true);
    expect(result.path.endsWith(".zip")).toBe(true);
    const entries = zipEntries(result.path);
    const manifest = JSON.parse(entries.get(result.manifestEntry)!.toString("utf8")) as {
      format: string;
      remoteUpload: { enabled: boolean; policy: string };
      included: Array<{ path: string }>;
    };
    expect(manifest).toMatchObject({
      format: "zip",
      remoteUpload: { enabled: false, policy: "local_export_only" },
    });
    expect(manifest.included.map((item) => item.path)).toContain("database-summary.json");
    expect(entries.get("config.redacted.json")!.toString("utf8")).not.toContain("plain-secret");
    expect(entries.get("logs/main.log")!.toString("utf8")).not.toContain("abcdefghijklmnop");
    expect(entries.has("pending.dmp")).toBe(false);
    const crashInventory = entries.get("crash-inventory.json")!.toString("utf8");
    expect(crashInventory).toContain("binary_minidumps_cannot_be_safely_redacted");
    expect(crashInventory).not.toContain("binary-secret-that-must-not-be-copied");
    expect(audit.query({ limit: 10 })).toContainEqual(
      expect.objectContaining({ action: "diag.exported" }),
    );

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps a machine-readable missing-items list when optional evidence is absent", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-diag-missing-"));
    const dbPath = path.join(root, "storage.db");
    const db = openDatabase(dbPath);
    const result = createDiagHandlers({
      audit: new AuditWriter(db),
      homeRoot: root,
      dbPath,
      logsDir: path.join(root, "logs"),
      diagDir: path.join(root, "diagnostics"),
    }).export();

    expect(result.missing).toEqual(
      expect.arrayContaining([
        { component: "config", reason: "config_not_found" },
        { component: "logs", reason: "log_export_failed" },
        { component: "crashDumps", reason: "crash_dump_directory_not_found" },
      ]),
    );
    const manifest = JSON.parse(
      zipEntries(result.path).get(result.manifestEntry)!.toString("utf8"),
    ) as { missing: Array<{ component: string }> };
    expect(manifest.missing.map((item) => item.component)).toEqual(
      expect.arrayContaining(["config", "logs", "crashDumps"]),
    );

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
