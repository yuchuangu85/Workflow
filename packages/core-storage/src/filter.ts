// 本地域筛选 SQL 编译（UI 分册 §5.1 双域执行：本地 SQL + Jira JQL）。
// 条件契约类型来自 shared-ipc（schema 同源）；参数全部位置绑定防注入。
import type { SQLInputValue } from "node:sqlite";
import { isValidCondition } from "@jira/shared-ipc";
import type { FilterCondition, FilterLogic } from "@jira/shared-ipc";

// 本地任务状态分组（UI §5 分组 + §8.1 徽标）→ TaskFSM 相位映射（task-core fsm.ts）。
const ACTIVE_PHASES = [
  "QUERYING",
  "FETCHED",
  "LOGS_DOWNLOADED",
  "ANALYZING",
  "ROUTING",
  "LOCATING",
  "FIXING",
  "TRANSITIONING",
];
const HUMAN_PHASES = ["PLAN_READY", "REVIEWING", "FIXED", "COMMITTED", "VERIFYING", "VERIFIED"];
const DONE_PHASES = ["PUSHED", "RESOLVED_LOCAL", "DONE"];
const FAILED_PHASES = ["FAILED"];

export function localStatusPhases(group: string): string[] | null {
  switch (group) {
    case "active":
      return ACTIVE_PHASES;
    case "human":
      return HUMAN_PHASES;
    case "done":
      return DONE_PHASES;
    case "failed":
      return FAILED_PHASES;
    default:
      return null;
  }
}

const SCALAR_COLS: Record<string, string> = {
  project: "project",
  status: "status",
  type: "type",
  priority: "priority",
  assignee: "assignee",
  reporter: "reporter",
};

const JSON_COLS: Record<string, string> = {
  component: "components",
  label: "labels",
  fixVersion: "fix_versions",
};

const RANGE_COLS: Record<string, string> = {
  createdRange: "created_at",
  updatedRange: "updated_at",
};

function marks(n: number): string {
  return new Array(n).fill("?").join(",");
}

function compileScalar(c: FilterCondition, params: SQLInputValue[]): string {
  const col = SCALAR_COLS[c.field];
  const values = c.value as string[];
  if (c.op === "eq") {
    params.push(...values);
    return col + " IN (" + marks(values.length) + ")";
  }
  params.push(...values);
  return "(" + col + " NOT IN (" + marks(values.length) + ") OR " + col + " IS NULL)";
}

function compileJson(c: FilterCondition, params: SQLInputValue[]): string {
  const col = JSON_COLS[c.field];
  const values = c.value as string[];
  params.push(...values);
  const sub =
    "EXISTS (SELECT 1 FROM json_each(" +
    col +
    ") WHERE json_each.value IN (" +
    marks(values.length) +
    "))";
  if (c.op === "eq") return sub;
  return "NOT " + sub;
}

function compileContains(cols: string[], c: FilterCondition, params: SQLInputValue[]): string {
  const v = c.value as string;
  const pattern = "%" + v + "%";
  const parts = cols.map((col) => {
    params.push(pattern);
    return col + " LIKE ?";
  });
  const joined = "(" + parts.join(" OR ") + ")";
  return c.op === "contains" ? joined : "NOT " + joined;
}

function compileRange(c: FilterCondition, params: SQLInputValue[]): string | null {
  const col = RANGE_COLS[c.field];
  const v = c.value as string[];
  if (v.length !== 2 || !v[0] || !v[1]) return null;
  params.push(v[0], v[1]);
  return "(" + col + " >= ? AND " + col + " <= ?)";
}

function compileLocalStatus(c: FilterCondition, params: SQLInputValue[]): string | null {
  const groups = c.value as string[];
  const phases = groups
    .map((g) => localStatusPhases(g))
    .filter((p): p is string[] => p !== null)
    .flat();
  const wantNone = groups.includes("none");
  const exist =
    phases.length > 0
      ? "EXISTS (SELECT 1 FROM task_session ts WHERE ts.ticket_key = ticket.key AND ts.phase IN (" +
        marks(phases.length) +
        "))"
      : null;
  if (phases.length > 0) params.push(...phases);
  let base: string;
  if (exist && wantNone)
    base =
      "(" +
      exist +
      " OR NOT EXISTS (SELECT 1 FROM task_session ts WHERE ts.ticket_key = ticket.key))";
  else if (exist) base = exist;
  else base = "NOT EXISTS (SELECT 1 FROM task_session ts WHERE ts.ticket_key = ticket.key)";
  return c.op === "eq" ? base : "NOT " + base;
}

function compileCategory(c: FilterCondition, params: SQLInputValue[]): string {
  const values = c.value as string[];
  params.push(...values);
  const sub =
    "EXISTS (SELECT 1 FROM analysis_report ar JOIN task_session ts ON ts.id = ar.task_id " +
    "WHERE ts.ticket_key = ticket.key AND ar.category IN (" +
    marks(values.length) +
    "))";
  return c.op === "eq" ? sub : "NOT " + sub;
}

function compileOne(c: FilterCondition, params: SQLInputValue[]): string | null {
  switch (c.field) {
    case "project":
    case "status":
    case "type":
    case "priority":
    case "assignee":
    case "reporter":
      return compileScalar(c, params);
    case "component":
    case "label":
    case "fixVersion":
      return compileJson(c, params);
    case "keyword":
      return compileContains(["title", "description_md"], c, params);
    case "email":
      // 本地域近似：库内无人名邮箱列，回落指派人/报告人包含匹配。
      return compileContains(["assignee", "reporter"], c, params);
    case "createdRange":
    case "updatedRange":
      return compileRange(c, params);
    case "localStatus":
      return compileLocalStatus(c, params);
    case "category":
      return compileCategory(c, params);
    case "hasAttachment": {
      // 本地库不存附件元数据（详情页实时拉取），本地域恒空。
      const wantYes = Array.isArray(c.value) ? c.value.includes("有") : c.value === "有";
      const yes = "1 = 0";
      const no = "1 = 1";
      const base = wantYes ? yes : no;
      return c.op === "eq" ? base : "(" + (wantYes ? no : yes) + ")";
    }
    default:
      return null;
  }
}

export interface CompiledSql {
  where: string;
  params: SQLInputValue[];
}

export function compileFilterSql(conditions: FilterCondition[], logic: FilterLogic): CompiledSql {
  const params: SQLInputValue[] = [];
  const parts = conditions
    .filter((c) => isValidCondition(c))
    .map((c) => compileOne(c, params))
    .filter((p): p is string => p !== null);
  return {
    where: parts.length > 0 ? "WHERE " + parts.join(" " + logic + " ") : "",
    params,
  };
}
