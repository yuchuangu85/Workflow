import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CaseDao, openDatabase } from "@jira/core-storage";
import { BUILTIN_CASES, bootstrapBuiltinCaseLibrary } from "../src/case-library";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("builtin case library", () => {
  it("seeds three redacted patterns for each of seven domains exactly once", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-case-library-"));
    roots.push(root);
    const db = openDatabase(path.join(root, "storage.db"));
    const cases = new CaseDao(db);
    const audit = { append: vi.fn() };

    expect(BUILTIN_CASES).toHaveLength(21);
    expect(new Set(BUILTIN_CASES.map((item) => item.category))).toEqual(
      new Set(["crash", "performance", "build", "network", "data", "ui", "security"]),
    );
    expect(bootstrapBuiltinCaseLibrary(cases, audit)).toBe(21);
    expect(bootstrapBuiltinCaseLibrary(cases, audit)).toBe(0);
    expect(audit.append).toHaveBeenCalledTimes(1);
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "case.seeded",
        payload: { inserted: 21, available: 21, source: "builtin" },
      }),
    );
    expect(cases.search("retry", 10)).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: "builtin", quality: 3 })]),
    );
    expect(JSON.stringify(BUILTIN_CASES)).not.toMatch(/\/Users\/|[A-Z]:\\\\|Bearer |token=/i);
    db.close();
  });
});
