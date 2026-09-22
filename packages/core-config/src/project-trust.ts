import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type ProjectConfigApprovalState = "not-configured" | "pending" | "approved" | "changed";

export interface ProjectConfigApprovalView {
  state: ProjectConfigApprovalState;
  path?: string;
  fingerprint?: string;
  approvedAt?: string;
}

interface ApprovalRecord {
  path: string;
  fingerprint: string;
  approvedAt: string;
}

function fingerprint(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function canonicalPath(file: string): string {
  const resolved = path.resolve(file);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function atomicWrite(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

export class ProjectConfigApprovalStore {
  constructor(private readonly approvalFile: string) {}

  private read(): ApprovalRecord[] {
    try {
      const value = JSON.parse(fs.readFileSync(this.approvalFile, "utf8")) as unknown;
      if (!Array.isArray(value)) return [];
      return value.filter(
        (item): item is ApprovalRecord =>
          Boolean(
            item &&
              typeof item === "object" &&
              typeof (item as ApprovalRecord).path === "string" &&
              /^[a-f0-9]{64}$/.test((item as ApprovalRecord).fingerprint) &&
              typeof (item as ApprovalRecord).approvedAt === "string",
          ),
      );
    } catch {
      return [];
    }
  }

  inspect(projectFile?: string): ProjectConfigApprovalView {
    if (!projectFile) return { state: "not-configured" };
    const canonical = canonicalPath(projectFile);
    if (!fs.existsSync(canonical)) return { state: "not-configured", path: canonical };
    const current = fingerprint(canonical);
    const record = this.read().find((item) => item.path === canonical);
    if (!record) return { state: "pending", path: canonical, fingerprint: current };
    if (record.fingerprint !== current) {
      return { state: "changed", path: canonical, fingerprint: current, approvedAt: record.approvedAt };
    }
    return { state: "approved", path: canonical, fingerprint: current, approvedAt: record.approvedAt };
  }

  approve(projectFile: string, expectedFingerprint?: string): ProjectConfigApprovalView {
    const canonical = canonicalPath(projectFile);
    if (!fs.existsSync(canonical)) throw new Error("project config does not exist");
    const current = fingerprint(canonical);
    if (expectedFingerprint !== undefined && expectedFingerprint !== current) {
      throw new Error("project config fingerprint changed before approval");
    }
    const record: ApprovalRecord = {
      path: canonical,
      fingerprint: current,
      approvedAt: new Date().toISOString(),
    };
    const records = this.read().filter((item) => item.path !== canonical);
    records.push(record);
    atomicWrite(this.approvalFile, records);
    return { state: "approved", ...record, fingerprint: current };
  }

  revoke(projectFile: string): void {
    const canonical = canonicalPath(projectFile);
    atomicWrite(this.approvalFile, this.read().filter((item) => item.path !== canonical));
  }
}
