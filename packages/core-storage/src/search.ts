// 本地搜索（UI 分册 §4.1 本地域）：FTS5 可用则建索引，否则降级 LIKE（能力检测，非致命）。
import type { Db } from "./db";

export interface SearchResult {
  key: string;
  title: string;
  status: string | null;
  snippet: string;
}

/** 将用户输入作为 FTS5 字面量短语，避免工单号中的 `-`、`:`、引号被解析为查询语法。 */
function ftsLiteral(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export class TicketSearch {
  private readonly ftsEnabled: boolean;

  constructor(private readonly db: Db) {
    this.ftsEnabled = this.ensureFts();
  }

  private ensureFts(): boolean {
    try {
      // trigram 分词：支持 CJK 子串检索（unicode61 会把整段中文当单 token，子串查询会落空）。
      this.db.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS ticket_fts USING fts5(key, title, description_md, tags, tokenize='trigram')",
      );
      this.db.exec(
        "CREATE TRIGGER IF NOT EXISTS ticket_fts_ai AFTER INSERT ON ticket BEGIN " +
          "INSERT INTO ticket_fts(rowid, key, title, description_md, tags) " +
          "VALUES (new.rowid, new.key, new.title, new.description_md, new.labels); END;",
      );
      this.db.exec(
        "CREATE TRIGGER IF NOT EXISTS ticket_fts_au AFTER UPDATE OF key, title, description_md, labels ON ticket BEGIN " +
          "DELETE FROM ticket_fts WHERE rowid = old.rowid; " +
          "INSERT INTO ticket_fts(rowid, key, title, description_md, tags) " +
          "VALUES (new.rowid, new.key, new.title, new.description_md, new.labels); END;",
      );
      this.db.exec(
        "CREATE TRIGGER IF NOT EXISTS ticket_fts_ad AFTER DELETE ON ticket BEGIN " +
          "DELETE FROM ticket_fts WHERE rowid = old.rowid; END;",
      );
      // 回填存量（幂等：先清后灌，S2 规模可接受；大库切换增量同步）。
      this.db.exec("DELETE FROM ticket_fts");
      this.db.exec(
        "INSERT INTO ticket_fts(rowid, key, title, description_md, tags) " +
          "SELECT rowid, key, title, description_md, labels FROM ticket",
      );
      return true;
    } catch {
      return false;
    }
  }

  get supportsFts(): boolean {
    return this.ftsEnabled;
  }

  search(q: string, limit = 20): SearchResult[] {
    // trigram 最小 3 字符；短查询走 LIKE。
    if (this.ftsEnabled && q.length >= 3) {
      return this.db
        .prepare(
          "SELECT t.key, t.title, t.status, snippet(ticket_fts, 1, '<b>', '</b>', '...', 12) AS snippet " +
            "FROM ticket_fts JOIN ticket t ON t.rowid = ticket_fts.rowid " +
            "WHERE ticket_fts MATCH ? ORDER BY rank LIMIT ?",
        )
        .all(ftsLiteral(q), limit) as unknown as SearchResult[];
    }
    const like = "%" + q + "%";
    return this.db
      .prepare(
        "SELECT key, title, status, substr(description_md, 1, 120) AS snippet " +
          "FROM ticket WHERE title LIKE ? OR description_md LIKE ? ORDER BY updated_at DESC LIMIT ?",
      )
      .all(like, like, limit) as unknown as SearchResult[];
  }
}
