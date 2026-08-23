// Jira 域筛选编译（UI 分册 §5.1 双域执行 + §5.1 高级模式 JQL 双向同步）。
// 条件契约类型来自 shared-ipc；本地专属字段（localStatus/category）在 Jira 域跳过。
import { isValidCondition } from "./filter";
import type { FilterCondition, FilterLogic } from "./filter";

// JQL 字符串转义（" 与 \）。
function jqlStr(v: string): string {
  return '"' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function inList(v: string[]): string {
  return "(" + v.map(jqlStr).join(",") + ")";
}

const FIELD_JQL: Record<string, string> = {
  project: "project",
  status: "status",
  type: "issuetype",
  priority: "priority",
  component: "component",
  label: "labels",
  fixVersion: "fixVersion",
  assignee: "assignee",
  reporter: "reporter",
};

function compileOne(c: FilterCondition): string | null {
  switch (c.field) {
    case "project":
    case "status":
    case "type":
    case "priority":
    case "component":
    case "label":
    case "fixVersion":
    case "assignee":
    case "reporter": {
      const f = FIELD_JQL[c.field];
      const v = c.value as string[];
      if (c.op === "eq") return f + " in " + inList(v);
      return "not (" + f + " in " + inList(v) + ")";
    }
    case "email":
    case "keyword": {
      const v = c.value as string;
      if (c.op === "contains") return "text ~ " + jqlStr(v);
      return "text !~ " + jqlStr(v);
    }
    case "createdRange":
    case "updatedRange": {
      const v = c.value as string[];
      if (v.length !== 2 || !v[0] || !v[1]) return null;
      const f = c.field === "createdRange" ? "created" : "updated";
      return "(" + f + " >= " + jqlStr(v[0]) + " and " + f + " <= " + jqlStr(v[1]) + ")";
    }
    case "hasAttachment": {
      const wantYes = Array.isArray(c.value) ? c.value.includes("有") : c.value === "有";
      const base = "attachments is not EMPTY";
      return wantYes ? base : "not (" + base + ")";
    }
    // 本地专属字段：Jira 域不可翻译，跳过（不影响其他条件）。
    case "localStatus":
    case "category":
      return null;
    default:
      return null;
  }
}

export interface CompiledJql {
  /** 可翻译条件编译出的 JQL；全部条件本地专属时为 null（表示无 Jira 域约束）。 */
  jql: string | null;
  /** 参与编译的条件 id（JQL 高级模式回填用）。 */
  usedIds: string[];
}

export function compileJql(conditions: FilterCondition[], logic: FilterLogic): CompiledJql {
  const used: FilterCondition[] = [];
  const parts: string[] = [];
  for (const c of conditions) {
    if (!isValidCondition(c)) continue;
    const part = compileOne(c);
    if (part !== null) {
      parts.push(part);
      used.push(c);
    }
  }
  return {
    jql: parts.length > 0 ? parts.join(" " + logic.toLowerCase() + " ") : null,
    usedIds: used.map((c) => c.id),
  };
}

/** 常用 JQL 子句解析（高级模式反向同步）：可解析的子句回填条件，不可解析保持原条件。 */
export function parseJql(jql: string): FilterCondition[] | null {
  const text = jql.trim();
  if (!text) return [];
  const out: FilterCondition[] = [];
  const rest = text;
  let i = 0;
  const push = (
    field: FilterCondition["field"],
    op: FilterCondition["op"],
    value: string | string[],
  ): void => {
    out.push({ id: "jql-" + ++i, field, op, value });
  };
  // 仅支持单个 AND/OR 组合的常见子句（复杂 JQL 返回 null 提示不可回填）。
  const parts = rest.split(/\s+(and|or)\s+/i);
  if (parts.length % 2 === 0) return null;
  for (let k = 0; k < parts.length; k += 2) {
    const clause = parts[k].trim();
    let m = clause.match(
      /^(project|status|issuetype|priority|assignee|reporter)\s+in\s*\(([^)]*)\)$/i,
    );
    if (m) {
      const f = (
        m[1].toLowerCase() === "issuetype" ? "type" : m[1].toLowerCase()
      ) as FilterCondition["field"];
      const values = m[2]
        .split(",")
        .map((s) => s.trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
      if (values.length > 0) push(f, "eq", values);
      continue;
    }
    m = clause.match(/^(text)\s+(~|!~)\s+"([^"]+)"$/i);
    if (m) {
      push("keyword", m[2] === "~" ? "contains" : "notContains", m[3]);
      continue;
    }
    m = clause.match(
      /^(created|updated)\s+>=\s+"([^"]+)"\s+and\s+(created|updated)\s+<=\s+"([^"]+)"$/i,
    );
    if (m) {
      push(m[1].toLowerCase() === "created" ? "createdRange" : "updatedRange", "range", [
        m[2],
        m[4],
      ]);
      continue;
    }
    return null; // 不可解析
  }
  return out;
}
