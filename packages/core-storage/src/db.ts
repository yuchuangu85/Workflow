// 数据库打开与迁移（upgrade-migration §3：事务内执行、失败整体回滚）。
// 驱动：node:sqlite（内置，零原生依赖；要求 Node >= 22.5 / Electron >= 37）。
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "./migrations";

export type Db = DatabaseSync;

export function openDatabase(file: string): Db {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  const current = (db.prepare("PRAGMA user_version").get() as { user_version: number })
    .user_version;
  if (current > MIGRATIONS.length) {
    db.close();
    throw new Error(
      `Database schema version ${current} is newer than supported version ${MIGRATIONS.length}`,
    );
  }
  if (current === MIGRATIONS.length) return;
  db.exec("BEGIN");
  try {
    for (let v = current; v < MIGRATIONS.length; v += 1) {
      db.exec(MIGRATIONS[v]);
      db.exec("PRAGMA user_version = " + String(v + 1));
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function schemaVersion(db: Db): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}
