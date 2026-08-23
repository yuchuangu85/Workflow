// 筛选条件契约类型（IPC 契约 §5.1/§5.5；UI 分册 §5.1）：
// 多条件筛选的跨包唯一事实源（shared-ipc 承载 payload 契约，schema 同源）。
// 双域执行：本地域 core-storage 编译 SQL，Jira 域 jira-client 编译 JQL。

export type FilterField =
  | "project"
  | "status"
  | "type"
  | "priority"
  | "component"
  | "label"
  | "fixVersion"
  | "assignee"
  | "reporter"
  | "email"
  | "keyword"
  | "createdRange"
  | "updatedRange"
  | "localStatus"
  | "category"
  | "hasAttachment";

export type FilterOp = "eq" | "neq" | "contains" | "notContains" | "range";

export interface FilterCondition {
  /** 条件行 id（UI 行级 reset / chip 定位）。 */
  id: string;
  field: FilterField;
  op: FilterOp;
  /** eq/neq：多值数组；contains：单字符串；range：[起, 止]。 */
  value: string | string[];
}

export type FilterLogic = "AND" | "OR";

export interface FilterPreset {
  id: string;
  name: string;
  logic: FilterLogic;
  conditions: FilterCondition[];
  updatedAt: string;
}

export interface FilterApplyResult {
  /** 该条件集的指纹（拉取状态/增量游标键）。 */
  fingerprint: string;
  /** 编译产物：本地 SQL 片段由 core-storage 生成，Jira JQL 由此生成。 */
  jql: string | null;
  conditions: FilterCondition[];
  logic: FilterLogic;
}

/** 条件集指纹：稳定哈希，用于拉取状态表主键与游标关联（UI §5.2）。 */
export function filterFingerprint(conditions: FilterCondition[], logic: FilterLogic): string {
  // 简单稳定序列化（字段序固定；值排序保证同义条件同指纹）。
  const norm = [...conditions]
    .sort((a, b) => (a.field + a.op + a.id).localeCompare(b.field + b.op + b.id))
    .map((c) => {
      const v = Array.isArray(c.value) ? [...c.value].sort().join("\u0000") : c.value;
      return c.field + "\u0001" + c.op + "\u0001" + v;
    })
    .join("\u0002");
  let h = 0;
  const s = logic + "\u0003" + norm;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return "fp_" + (h >>> 0).toString(36);
}

/** 校验一个条件是否可执行（字段/操作符组合合法，值非空）。 */
export function isValidCondition(c: FilterCondition): boolean {
  if (!c.field || !c.op) return false;
  if (c.op === "range") {
    return Array.isArray(c.value) && c.value.length === 2;
  }
  if (c.op === "eq" || c.op === "neq") {
    return Array.isArray(c.value) && c.value.length > 0;
  }
  return typeof c.value === "string" && c.value.length > 0;
}
