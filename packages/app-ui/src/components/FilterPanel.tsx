// 多条件筛选面板（UI 分册 §5.1）：条件行（字段/操作符/值）+ AND/OR + 行级 reset + 保存筛选器。
import { useState } from "react";
import type { FilterCondition, FilterField, FilterLogic, FilterOp } from "@mx/shared-ipc";

interface Props {
  conditions: FilterCondition[];
  logic: FilterLogic;
  onChange: (conditions: FilterCondition[], logic: FilterLogic) => void;
  onSave?: (name: string) => void;
  onClear?: () => void;
}

export const FIELDS: Array<{ field: FilterField; label: string }> = [
  { field: "project", label: "项目" },
  { field: "status", label: "状态" },
  { field: "type", label: "类型" },
  { field: "priority", label: "优先级" },
  { field: "component", label: "组件" },
  { field: "label", label: "标签" },
  { field: "fixVersion", label: "修复版本" },
  { field: "assignee", label: "指派人" },
  { field: "reporter", label: "报告人" },
  { field: "email", label: "邮箱" },
  { field: "keyword", label: "关键词" },
  { field: "createdRange", label: "创建时间" },
  { field: "updatedRange", label: "更新时间" },
  { field: "localStatus", label: "本地状态" },
  { field: "category", label: "根因分类" },
  { field: "hasAttachment", label: "有无附件" },
];

const OPS: Record<FilterField, FilterOp[]> = {
  project: ["eq"],
  status: ["eq"],
  type: ["eq", "neq"],
  priority: ["eq", "neq"],
  component: ["eq"],
  label: ["eq"],
  fixVersion: ["eq"],
  assignee: ["eq", "contains"],
  reporter: ["eq", "contains"],
  email: ["eq", "contains"],
  keyword: ["contains", "notContains"],
  createdRange: ["range"],
  updatedRange: ["range"],
  localStatus: ["eq", "neq"],
  category: ["eq"],
  hasAttachment: ["eq"],
};

const OP_LABELS: Record<FilterOp, string> = {
  eq: "等于",
  neq: "不等于",
  contains: "包含",
  notContains: "不包含",
  range: "范围",
};

const LOCAL_STATUS_OPTIONS = ["none", "active", "human", "done", "failed"];
const HAS_ATTACHMENT_OPTIONS = ["有", "无"];

export function valueOptions(field: FilterField): string[] {
  if (field === "localStatus") return LOCAL_STATUS_OPTIONS;
  if (field === "hasAttachment") return HAS_ATTACHMENT_OPTIONS;
  return [];
}

function newCondition(): FilterCondition {
  return {
    id: "c_" + Math.random().toString(36).slice(2, 8),
    field: "status",
    op: "eq",
    value: [],
  };
}

function setValue(c: FilterCondition, raw: string): FilterCondition {
  if (c.op === "range") {
    const [from, to] = raw.split("~").map((s) => s.trim());
    return { ...c, value: [from ?? "", to ?? ""] };
  }
  if (c.op === "eq" || c.op === "neq") {
    return {
      ...c,
      value: raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    };
  }
  return { ...c, value: raw };
}

function valueText(c: FilterCondition): string {
  if (Array.isArray(c.value)) return c.value.join(",");
  return c.value;
}

export function FilterPanel({ conditions, logic, onChange, onSave, onClear }: Props): JSX.Element {
  const [saveName, setSaveName] = useState("");

  const update = (id: string, patch: Partial<FilterCondition>): void => {
    onChange(
      conditions.map((c) => {
        if (c.id !== id) return c;
        const merged = { ...c, ...patch };
        // 字段切换时重置操作符为可用第一个，值清空。
        if (patch.field && patch.field !== c.field) {
          merged.op = OPS[patch.field][0];
          merged.value = [];
        }
        return merged;
      }),
      logic,
    );
  };

  return (
    <div style={{ border: "1px solid #e0e0e0", borderRadius: 6, padding: 12, marginBottom: 12 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
        <button onClick={() => onChange([...conditions, newCondition()], logic)}>
          ＋ 添加条件
        </button>
        <span style={{ marginLeft: "auto" }}>
          组合逻辑:
          <select
            value={logic}
            onChange={(e) => onChange(conditions, e.target.value as FilterLogic)}
            aria-label="组合逻辑"
          >
            <option value="AND">AND（全部满足）</option>
            <option value="OR">OR（任一满足）</option>
          </select>
        </span>
      </div>
      {conditions.length === 0 && (
        <p style={{ color: "#888" }}>空条件 = 不过滤，全量拉取（UI §5.1）</p>
      )}
      {conditions.map((c) => (
        <div key={c.id} style={{ display: "flex", gap: 6, marginBottom: 6 }} role="row">
          <select
            value={c.field}
            onChange={(e) => update(c.id, { field: e.target.value as FilterField })}
            aria-label="条件字段"
          >
            {FIELDS.map((f) => (
              <option key={f.field} value={f.field}>
                {f.label}
              </option>
            ))}
          </select>
          <select
            value={c.op}
            onChange={(e) => update(c.id, { op: e.target.value as FilterOp, value: [] })}
            aria-label="操作符"
          >
            {OPS[c.field].map((op) => (
              <option key={op} value={op}>
                {OP_LABELS[op]}
              </option>
            ))}
          </select>
          {valueOptions(c.field).length > 0 ? (
            <select
              value={Array.isArray(c.value) ? (c.value[0] ?? "") : c.value}
              onChange={(e) => update(c.id, { value: [e.target.value] })}
              aria-label="条件值"
            >
              <option value="">请选择</option>
              {valueOptions(c.field).map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          ) : (
            <input
              value={valueText(c)}
              onChange={(e) => update(c.id, setValue(c, e.target.value))}
              placeholder={
                c.op === "range" ? "起~止（如 2026-02-01~2026-02-28）" : "多值用逗号分隔"
              }
              style={{ flex: 1 }}
              aria-label="条件值"
            />
          )}
          <button
            onClick={() =>
              onChange(
                conditions.filter((x) => x.id !== c.id),
                logic,
              )
            }
            aria-label="移除条件"
          >
            ✕
          </button>
        </div>
      ))}
      <div style={{ display: "flex", gap: 8 }}>
        {onSave && (
          <>
            <input
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder="保存为收藏筛选器: 名称"
              style={{ flex: 1 }}
              aria-label="筛选器名称"
            />
            <button
              onClick={() => {
                if (saveName.trim()) onSave(saveName.trim());
              }}
            >
              保存
            </button>
          </>
        )}
        {onClear && <button onClick={onClear}>清空</button>}
      </div>
    </div>
  );
}
