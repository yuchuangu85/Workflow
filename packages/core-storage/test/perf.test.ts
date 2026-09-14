// 筛选 SQL 规模性能（S21 验收：列表多条件过滤）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db";
import { TicketDao } from "../src/daos";
import type { FilterCondition } from "@jira/shared-ipc";

describe("筛选性能（S21）", () => {
  it("1000 行 3 条件 AND 过滤 < 500ms", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-perf3-"));
    const db = openDatabase(path.join(dir, "t.db"));
    const dao = new TicketDao(db);
    const now = new Date().toISOString();
    for (let i = 0; i < 1000; i += 1) {
      dao.upsert({
        key: "MX-" + (1000 + i),
        title: "工单" + i,
        type: "Bug",
        status: i % 3 === 0 ? "Open" : "Resolved",
        priority: "P1",
        assignee: i % 2 === 0 ? "zhangsan" : "lisi",
        reporter: null,
        project: i % 5 === 0 ? "WEB" : "MX",
        components: JSON.stringify(["启动"]),
        labels: JSON.stringify([]),
        fix_versions: "[]",
        affects_versions: "[]",
        description_md: "崩溃",
        environment: null,
        url: null,
        created_at: now,
        updated_at: now,
      });
    }
    const conds: FilterCondition[] = [
      { id: "c1", field: "status", op: "eq", value: ["Open"] },
      { id: "c2", field: "project", op: "eq", value: ["MX"] },
      { id: "c3", field: "assignee", op: "eq", value: ["zhangsan"] },
    ];
    const start = Date.now();
    const { rows, total } = dao.filter(conds, "AND", { limit: 100 });
    const elapsed = Date.now() - start;
    expect(rows.length).toBeLessThanOrEqual(100);
    expect(total).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(500);
    db.close();
  });
});
