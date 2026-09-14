// 筛选 SQL 编译与多条件过滤（S16 验收：3 条件 AND 过滤正确）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db";
import { TicketDao, FilterDao, PullStateDao } from "../src/daos";
import { compileFilterSql, localStatusPhases } from "../src/filter";
import { filterFingerprint } from "@jira/shared-ipc";
import type { FilterCondition } from "@jira/shared-ipc";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-filter-"));
const db = openDatabase(path.join(dir, "t.db"));
const dao = new TicketDao(db);

function row(
  key: string,
  partial: Partial<Parameters<TicketDao["upsert"]>[0]> = {},
): Parameters<TicketDao["upsert"]>[0] {
  return {
    key,
    title: "工单" + key,
    type: "Bug",
    status: "Open",
    priority: "P1",
    assignee: "zhangsan",
    reporter: "lisi",
    project: "MX",
    components: JSON.stringify(["启动"]),
    labels: JSON.stringify(["crash"]),
    fix_versions: JSON.stringify([]),
    affects_versions: JSON.stringify([]),
    description_md: "崩溃复现",
    environment: null,
    url: null,
    created_at: "2026-02-01T00:00:00.000Z",
    updated_at: "2026-02-04T00:00:00.000Z",
    ...partial,
  };
}

beforeAll(() => {
  dao.upsert(row("MX-1", { status: "Open", assignee: "zhangsan", project: "MX" }));
  dao.upsert(row("MX-2", { status: "In Progress", assignee: "wangwu", project: "MX" }));
  dao.upsert(row("MX-3", { status: "Open", assignee: "zhangsan", project: "WEB" }));
  dao.upsert(
    row("MX-4", {
      status: "Open",
      assignee: "zhangsan",
      project: "MX",
      labels: JSON.stringify(["dup"]),
    }),
  );
});
afterAll(() => db.close());

describe("compileFilterSql", () => {
  it("编译 3 条件 AND（状态/指派人/项目）", () => {
    const conds: FilterCondition[] = [
      { id: "c1", field: "status", op: "eq", value: ["Open"] },
      { id: "c2", field: "assignee", op: "eq", value: ["zhangsan"] },
      { id: "c3", field: "project", op: "eq", value: ["MX"] },
    ];
    const { where, params } = compileFilterSql(conds, "AND");
    expect(where).toContain("AND");
    expect(params).toHaveLength(3);
    const { rows, total } = dao.filter(conds, "AND");
    expect(rows.map((r) => r.key).sort()).toEqual(["MX-1", "MX-4"]);
    expect(total).toBe(2);
  });

  it("OR 组合扩大结果集", () => {
    const conds: FilterCondition[] = [
      { id: "c1", field: "status", op: "eq", value: ["In Progress"] },
      { id: "c2", field: "project", op: "eq", value: ["WEB"] },
    ];
    const { rows } = dao.filter(conds, "OR");
    expect(rows.map((r) => r.key).sort()).toEqual(["MX-2", "MX-3"]);
  });

  it("JSON 列（组件/标签）等值过滤", () => {
    const conds: FilterCondition[] = [{ id: "c1", field: "label", op: "eq", value: ["dup"] }];
    const { rows } = dao.filter(conds, "AND");
    expect(rows.map((r) => r.key)).toEqual(["MX-4"]);
  });

  it("关键词包含与时间段范围", () => {
    const conds: FilterCondition[] = [
      { id: "c1", field: "keyword", op: "contains", value: "崩溃" },
      { id: "c2", field: "updatedRange", op: "range", value: ["2026-02-03", "2026-02-05"] },
    ];
    const { rows } = dao.filter(conds, "AND");
    expect(rows).toHaveLength(4);
  });

  it("neq 反转与非法条件跳过", () => {
    const conds: FilterCondition[] = [
      { id: "c1", field: "status", op: "neq", value: ["Open"] },
      { id: "bad", field: "status", op: "eq", value: [] },
    ];
    const { rows } = dao.filter(conds, "AND");
    expect(rows.map((r) => r.key)).toEqual(["MX-2"]);
  });

  it("localStatus 相位分组映射", () => {
    expect(localStatusPhases("active")).toContain("ANALYZING");
    expect(localStatusPhases("human")).toContain("REVIEWING");
    expect(localStatusPhases("unknown")).toBeNull();
  });
});

describe("FilterDao / PullStateDao（S16）", () => {
  it("筛选器 upsert/list/delete", () => {
    const fdao = new FilterDao(db);
    fdao.upsert({
      id: "flt_1",
      name: "我的崩溃单",
      logic: "AND",
      conditions: JSON.stringify([{ id: "c1", field: "status", op: "eq", value: ["Open"] }]),
      updated_at: "2026-02-04T00:00:00.000Z",
    });
    expect(fdao.list().some((f) => f.name === "我的崩溃单")).toBe(true);
    expect(fdao.get("flt_1")?.logic).toBe("AND");
    fdao.delete("flt_1");
    expect(fdao.get("flt_1")).toBeUndefined();
  });

  it("拉取状态 upsert/get/delete（游标接续存储）", () => {
    const pdao = new PullStateDao(db);
    pdao.upsert({
      fingerprint: "fp_a",
      cursor: 50,
      last_updated_at: null,
      total_fetched: 50,
      finished: 0,
    });
    expect(pdao.get("fp_a")?.cursor).toBe(50);
    pdao.upsert({
      fingerprint: "fp_a",
      cursor: 0,
      last_updated_at: "2026-02-04T00:00:00Z",
      total_fetched: 75,
      finished: 1,
    });
    expect(pdao.get("fp_a")?.finished).toBe(1);
    pdao.delete("fp_a");
    expect(pdao.get("fp_a")).toBeUndefined();
  });

  it("条件集指纹稳定", () => {
    const conds: FilterCondition[] = [
      { id: "c1", field: "status", op: "eq", value: ["Open"] },
      { id: "c2", field: "project", op: "eq", value: ["MX"] },
    ];
    expect(filterFingerprint(conds, "AND")).toBe(filterFingerprint([...conds].reverse(), "AND"));
    expect(filterFingerprint(conds, "AND")).not.toBe(filterFingerprint(conds, "OR"));
  });
});
