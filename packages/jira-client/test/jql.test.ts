// JQL 编译/解析（S16 多条件筛选双域执行 + JQL 双向同步）。
import { describe, expect, it } from "vitest";
import { compileJql, parseJql } from "../src/jql";
import type { FilterCondition } from "@jira/shared-ipc";

describe("compileJql", () => {
  it("多条件 AND 编译 JQL", () => {
    const conds: FilterCondition[] = [
      { id: "c1", field: "project", op: "eq", value: ["MX", "WEB"] },
      { id: "c2", field: "status", op: "eq", value: ["Open", "In Progress"] },
      { id: "c3", field: "keyword", op: "contains", value: "崩溃" },
    ];
    const { jql } = compileJql(conds, "AND");
    expect(jql).toBe(
      'project in ("MX","WEB") and status in ("Open","In Progress") and text ~ "崩溃"',
    );
  });

  it("OR 逻辑与 notContains/范围", () => {
    const conds: FilterCondition[] = [
      { id: "c1", field: "keyword", op: "notContains", value: "闪退" },
      { id: "c2", field: "createdRange", op: "range", value: ["2026-02-01", "2026-02-28"] },
    ];
    const { jql } = compileJql(conds, "OR");
    expect(jql).toContain(" or ");
    expect(jql).toContain('created >= "2026-02-01"');
  });

  it("本地专属条件跳过，全本地时为 null", () => {
    const { jql, usedIds } = compileJql(
      [{ id: "c1", field: "localStatus", op: "eq", value: ["active"] }],
      "AND",
    );
    expect(jql).toBeNull();
    expect(usedIds).toEqual([]);
  });

  it("hasAttachment 编译 attachments is not EMPTY", () => {
    const { jql } = compileJql(
      [{ id: "c1", field: "hasAttachment", op: "eq", value: ["有"] }],
      "AND",
    );
    expect(jql).toBe("attachments is not EMPTY");
  });
});

describe("parseJql（高级模式反向同步）", () => {
  it("解析常见子句回填条件", () => {
    const out = parseJql(
      'project in ("MX") and status in ("Open","In Progress") and text ~ "崩溃"',
    );
    expect(out).toHaveLength(3);
    expect(out?.[0]).toMatchObject({ field: "project", op: "eq" });
    expect(out?.[1]?.value).toEqual(["Open", "In Progress"]);
    expect(out?.[2]).toMatchObject({ field: "keyword", op: "contains", value: "崩溃" });
  });

  it("不可解析返回 null", () => {
    expect(parseJql("ORDER BY updated DESC")).toBeNull();
    expect(parseJql("(project = MX AND status = Open) OR priority = P1")).toBeNull();
  });
});
