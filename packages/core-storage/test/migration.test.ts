import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDatabase, schemaVersion } from "../src/db";
import { MIGRATIONS } from "../src/migrations";

describe("迁移（S2）", () => {
  it("新库迁移到最新版本且重复打开幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mig-"));
    const file = path.join(dir, "a.db");
    const db = openDatabase(file);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    const again = openDatabase(file);
    expect(schemaVersion(again)).toBe(MIGRATIONS.length);
    db.close();
    again.close();
  });

  it("拒绝打开高于当前程序支持版本的数据库", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mig-future-"));
    const file = path.join(dir, "future.db");
    const future = new DatabaseSync(file);
    future.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    future.close();

    expect(() => openDatabase(file)).toThrow(/newer than supported/);
  });

  it("从 v2 升级时添加流程检查点字段", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mig-v2-"));
    const file = path.join(dir, "v2.db");
    const legacy = new DatabaseSync(file);
    legacy.exec(MIGRATIONS[0]);
    legacy.exec(MIGRATIONS[1]);
    legacy.exec("PRAGMA user_version = 2");
    legacy.close();

    const db = openDatabase(file);
    const columns = db.prepare("PRAGMA table_info(task_session)").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["node_index", "output_json", "pending_json", "last_error"]),
    );
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    db.close();
  });
});
