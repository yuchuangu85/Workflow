import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { openDatabase, schemaVersion } from "../src/db";

describe("迁移（S2）", () => {
  it("新库迁移到最新版本且重复打开幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mig-"));
    const file = path.join(dir, "a.db");
    const db = openDatabase(file);
    expect(schemaVersion(db)).toBe(1);
    const again = openDatabase(file);
    expect(schemaVersion(again)).toBe(1);
    db.close();
    again.close();
  });
});
