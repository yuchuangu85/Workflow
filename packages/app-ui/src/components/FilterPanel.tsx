// 多条件筛选面板（UI 分册 §5.1）：条件行（字段/操作符/值）+ AND/OR + 行级 reset + 保存筛选器。
import { useState } from "react";
import type { FilterCondition, FilterField, FilterLogic, FilterOp } from "@jira/shared-ipc";
import { useTranslation } from "react-i18next";

interface Props {
  conditions: FilterCondition[];
  logic: FilterLogic;
  onChange: (conditions: FilterCondition[], logic: FilterLogic) => void;
  onSave?: (name: string) => void | Promise<void>;
  onClear?: () => void;
}

export const FIELDS: Array<{ field: FilterField; label: string }> = [
  { field: "project", label: "模块" },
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
export const JIRA_STATUS_OPTIONS = [
  "ASSIGNED",
  "PRE-TEST",
  "READY TO RELEASE",
  "MORE INFO",
  "INVALID",
  "DUPLICATED",
  "MONITOR",
  "SCCB",
  "POSTPONED",
  "READY TO DEPLOY",
  "READY TO TEST",
  "VERIFYING",
  "CLOSED",
  "TEST-BLOCK",
] as const;

export function valueOptions(field: FilterField): string[] {
  if (field === "status") return [...JIRA_STATUS_OPTIONS];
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

function selectedStatusValues(condition: FilterCondition): string[] {
  const values = Array.isArray(condition.value) ? condition.value : [condition.value];
  return values.filter((value): value is string => Boolean(value));
}

export function FilterPanel({ conditions, logic, onChange, onSave, onClear }: Props): JSX.Element {
  const { t } = useTranslation();
  const [saveName, setSaveName] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  const [saveError, setSaveError] = useState("");
  const [openStatusId, setOpenStatusId] = useState<string | null>(null);

  const saveFilter = async (): Promise<void> => {
    const name = saveName.trim();
    if (!onSave || !name || saving) return;
    setSaving(true);
    setSaveMessage("");
    setSaveError("");
    try {
      await onSave(name);
      setSaveName("");
      setSaveMessage(t("筛选器「{{name}}」已保存", { name }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setSaveError(t("筛选器保存失败：{{reason}}", { reason }));
    } finally {
      setSaving(false);
    }
  };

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
    <div className="filter-panel">
      <div className="page-toolbar">
        <button onClick={() => onChange([...conditions, newCondition()], logic)}>
          {t("＋ 添加条件")}
        </button>
        <span style={{ marginLeft: "auto" }}>
          {t("组合逻辑")}:
          <select
            value={logic}
            onChange={(e) => onChange(conditions, e.target.value as FilterLogic)}
            aria-label={t("组合逻辑")}
          >
            <option value="AND">{t("AND（全部满足）")}</option>
            <option value="OR">{t("OR（任一满足）")}</option>
          </select>
        </span>
      </div>
      {conditions.length === 0 && (
        <p className="muted">{t("空条件 = 不过滤，全量拉取（UI §5.1）")}</p>
      )}
      {conditions.map((c) => (
        <div key={c.id} style={{ display: "flex", gap: 6, marginBottom: 6 }} role="row">
          <select
            value={c.field}
            onChange={(e) => update(c.id, { field: e.target.value as FilterField })}
            aria-label={t("条件字段")}
          >
            {FIELDS.map((f) => (
              <option key={f.field} value={f.field}>
                {t(f.label)}
              </option>
            ))}
          </select>
          <select
            value={c.op}
            onChange={(e) => update(c.id, { op: e.target.value as FilterOp, value: [] })}
            aria-label={t("操作符")}
          >
            {OPS[c.field].map((op) => (
              <option key={op} value={op}>
                {t(OP_LABELS[op])}
              </option>
            ))}
          </select>
          {c.field === "status" ? (
            <div className="filter-status-control">
              <button
                type="button"
                className="status-multi-trigger"
                aria-label={t("选择状态")}
                aria-expanded={openStatusId === c.id}
                aria-controls={`status-options-${c.id}`}
                onClick={() => setOpenStatusId((current) => (current === c.id ? null : c.id))}
              >
                <span>
                  {selectedStatusValues(c).length > 0
                    ? t("已选择 {{count}} 个状态", { count: selectedStatusValues(c).length })
                    : t("请选择状态")}
                </span>
                <span aria-hidden="true">⌄</span>
              </button>
              {openStatusId === c.id && (
                <div
                  id={`status-options-${c.id}`}
                  className="status-multi-menu"
                  role="group"
                  aria-label={t("状态选项")}
                >
                  <div className="status-multi-actions">
                    <button
                      type="button"
                      onClick={() => update(c.id, { value: [...JIRA_STATUS_OPTIONS] })}
                    >
                      {t("全选")}
                    </button>
                    <button type="button" onClick={() => update(c.id, { value: [] })}>
                      {t("清除状态")}
                    </button>
                  </div>
                  <div className="status-multi-options">
                    {JIRA_STATUS_OPTIONS.map((status) => {
                      const checked = selectedStatusValues(c).includes(status);
                      return (
                        <label key={status} className="status-multi-option">
                          <input
                            type="checkbox"
                            value={status}
                            checked={checked}
                            onChange={(event) => {
                              const current = selectedStatusValues(c);
                              update(c.id, {
                                value: event.currentTarget.checked
                                  ? [...current, status]
                                  : current.filter((value) => value !== status),
                              });
                            }}
                          />
                          <span>{status}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
              <span className="caption">{t("可多选；也可再次添加状态条件")}</span>
            </div>
          ) : valueOptions(c.field).length > 0 ? (
            <select
              value={Array.isArray(c.value) ? (c.value[0] ?? "") : c.value}
              onChange={(e) => update(c.id, { value: [e.currentTarget.value] })}
              aria-label={t("条件值")}
            >
              <option value="">{t("请选择")}</option>
              {valueOptions(c.field).map((v) => (
                <option key={v} value={v}>
                  {t(v)}
                </option>
              ))}
            </select>
          ) : (
            <input
              value={valueText(c)}
              onChange={(e) => update(c.id, setValue(c, e.target.value))}
              placeholder={
                c.op === "range" ? t("起~止（如 2026-02-01~2026-02-28）") : t("多值用逗号分隔")
              }
              style={{ flex: 1 }}
              aria-label={t("条件值")}
            />
          )}
          <button
            onClick={() =>
              onChange(
                conditions.filter((x) => x.id !== c.id),
                logic,
              )
            }
            aria-label={t("移除条件")}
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
              disabled={saving}
              onChange={(e) => {
                setSaveName(e.target.value);
                setSaveMessage("");
                setSaveError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveFilter();
              }}
              placeholder={t("保存为收藏筛选器: 名称")}
              style={{ flex: 1 }}
              aria-label={t("筛选器名称")}
            />
            <button
              type="button"
              disabled={saving || !saveName.trim()}
              onClick={() => void saveFilter()}
            >
              {saving ? t("保存中…") : t("保存")}
            </button>
          </>
        )}
        {onClear && <button onClick={onClear}>{t("清空")}</button>}
      </div>
      {saveMessage && (
        <p className="success-message" role="status">
          {saveMessage}
        </p>
      )}
      {saveError && (
        <p className="error-message" role="alert">
          {saveError}
        </p>
      )}
    </div>
  );
}
