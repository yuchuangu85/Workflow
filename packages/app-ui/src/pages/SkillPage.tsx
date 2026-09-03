// Skill 管理页（UI 分册 §10）：列表/编辑（含测试渲染）/导入导出/删除二次确认/回收站恢复/设默认。
import { useCallback, useEffect, useMemo, useState } from "react";
import type { IpcBridge } from "../bridge";
import { useTranslation } from "react-i18next";
import { skillApi, taskApi } from "../bridge";
import type { SkillBindTo, SkillEntryView, TaskView, TestRenderResult } from "../bridge";
import { StatusBadge } from "../components/StatusBadge";
import { ApplicationSkillRoots } from "../components/ApplicationSkillRoots";

interface Props {
  bridge: IpcBridge;
}

const BIND_TO: Array<{ value: SkillBindTo; label: string }> = [
  { value: "n3.log-analysis", label: "n3.log-analysis（日志分析）" },
  { value: "n8.code-fix", label: "n8.code-fix（代码修复）" },
  { value: "n12.commit", label: "n12.commit（提交）" },
  { value: "n16.transition", label: "n16.transition（走单）" },
];

const EMPTY_MANIFEST = {
  skillManifest: 1,
  id: "",
  name: "",
  version: "1.0.0",
  bindTo: "n12.commit",
  prompt: "",
  variables: {},
  rules: [] as Array<{ field: string; pattern?: string; required?: boolean; error?: string }>,
  commentTemplate: "",
  requiresApproval: true,
};

export function SkillPage({ bridge }: Props): JSX.Element {
  const { t } = useTranslation();
  const skills = useMemo(() => skillApi(bridge), [bridge]);
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const [entries, setEntries] = useState<SkillEntryView[]>([]);
  const [taskRows, setTaskRows] = useState<TaskView[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>({ ...EMPTY_MANIFEST });
  const [confirmDelete, setConfirmDelete] = useState<SkillEntryView | null>(null);
  const [testResult, setTestResult] = useState<TestRenderResult | null>(null);
  const [error, setError] = useState("");
  const [importText, setImportText] = useState("");
  const [folderImportBindTo, setFolderImportBindTo] = useState<SkillBindTo>("n12.commit");

  const load = useCallback(async () => {
    try {
      const [nextEntries, recentTasks] = await Promise.all([skills.list(), tasks.list()]);
      setEntries(nextEntries);
      setTaskRows(Array.isArray(recentTasks) ? recentTasks : []);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [skills, tasks]);

  useEffect(() => {
    void load();
  }, [load]);

  const group = (bindTo: string): SkillEntryView[] =>
    entries.filter((e) => e.bindTo === bindTo && e.status !== "trashed");
  const trashed = entries.filter((e) => e.status === "trashed");

  const saveDraft = async (): Promise<void> => {
    try {
      await skills.save({ manifest: draft, level: "user" });
      setEditing(null);
      setTestResult(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const testRender = async (): Promise<void> => {
    try {
      const res = await skills.testRender({
        manifest: draft,
        context: {
          ticket: { key: "MX-1234" },
          plan: { summary: "样例方案摘要" },
          evidence: { summary: "样例证据" },
          verify: { verifier: "zhangsan", testResult: "12/12 通过" },
          commit: { shortHash: "a1b2c3d", branch: "fix/MX-1234" },
        },
      });
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const doDelete = async (): Promise<void> => {
    if (!confirmDelete) return;
    try {
      await skills.delete(confirmDelete.id);
      setConfirmDelete(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="page">
      <div className="page-toolbar">
        <h2 style={{ margin: 0 }}>{t("Skill 管理")}</h2>
        <button
          className="primary"
          onClick={() => {
            setEditing("new");
            setDraft({ ...EMPTY_MANIFEST, rules: [], variables: {} });
            setTestResult(null);
          }}
        >
          {t("＋ 新建 Skill")}
        </button>
        <button onClick={() => void load()}>{t("刷新")}</button>
      </div>
      {error && <p className="error-message">{error}</p>}

      <ApplicationSkillRoots bridge={bridge} />
      <ApplicationSkillRunHistory rows={taskRows} />

      <h2>Node Skills</h2>

      {BIND_TO.map((b) => (
        <div key={b.value} style={{ marginBottom: 16 }}>
          <h3>{b.label}</h3>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th>{t("名称 / id")}</th>
                <th>{t("来源")}</th>
                <th>{t("状态")}</th>
                <th>{t("默认")}</th>
                <th>{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              {group(b.value).map((e) => (
                <tr key={e.id} style={{ borderBottom: "1px solid #eee" }}>
                  <td>
                    <strong>{e.name}</strong>
                    <br />
                    <span style={{ color: "#888", fontSize: 12 }}>
                      {e.id}
                      {e.level === "builtin" && "（内置）"}
                    </span>
                  </td>
                  <td>{e.level}</td>
                  <td>
                    <StatusBadge
                      text={e.status === "enabled" ? "启用" : "禁用"}
                      tone={e.status === "enabled" ? "green" : "gray"}
                    />
                  </td>
                  <td>
                    {e.isDefault ? (
                      "●"
                    ) : (
                      <button
                        disabled={e.status !== "enabled"}
                        onClick={() => void skills.setDefault(b.value, e.id).then(load)}
                      >
                        设为默认
                      </button>
                    )}
                  </td>
                  <td>
                    <button
                      onClick={() => {
                        setEditing(e.id);
                        setDraft({
                          ...(e.manifest as unknown as Record<string, unknown>),
                          rules: [...(e.manifest.rules ?? [])],
                          variables: { ...(e.manifest.variables ?? {}) },
                        });
                        setTestResult(null);
                      }}
                    >
                      {t("编辑")}
                    </button>
                    {e.level !== "builtin" && (
                      <label>
                        修改导入节点
                        <select
                          aria-label={`修改 ${e.id} 的导入节点`}
                          value={e.bindTo}
                          onChange={(event) => {
                            const bindTo = event.target.value as SkillBindTo;
                            if (bindTo === e.bindTo) return;
                            void skills.rebind(e.id, bindTo).then(load).catch((err: Error) => setError(err.message));
                          }}
                        >
                          {BIND_TO.map((binding) => (
                            <option key={binding.value} value={binding.value}>
                              {binding.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <button
                      onClick={() =>
                        void skills.setEnabled(e.id, e.status !== "enabled").then(load)
                      }
                    >
                      {e.status === "enabled" ? "禁用" : "启用"}
                    </button>
                    <button
                      onClick={() => {
                        void skills.export(e.id).then((json) => {
                          setImportText(json);
                        });
                      }}
                    >
                      导出
                    </button>
                    <button onClick={() => setConfirmDelete(e)}>{t("删除")}</button>
                  </td>
                </tr>
              ))}
              {group(b.value).length === 0 && (
                <tr>
                  <td colSpan={5} style={{ color: "#888" }}>
                    该节点暂无可用 skill
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ))}

      <h3>{t("回收站")}</h3>
      {trashed.length === 0 && <p style={{ color: "#888" }}>回收站为空</p>}
      {trashed.map((e) => (
        <div key={e.id} style={{ display: "flex", gap: 8, marginBottom: 4 }}>
          <span>
            {e.name}（{e.id} / {e.level}）
          </span>
          <button onClick={() => void skills.restore(e.id).then(load)}>恢复</button>
          {e.level !== "builtin" && (
            <button onClick={() => void skills.purge(e.id).then(load)}>永久删除</button>
          )}
        </div>
      ))}

      <h3>{t("导入")}</h3>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 8 }}>
        <label>
          导入到节点
          <select
            aria-label="Skill 文件夹导入节点"
            value={folderImportBindTo}
            onChange={(event) => setFolderImportBindTo(event.target.value as SkillBindTo)}
          >
            {BIND_TO.map((binding) => (
              <option key={binding.value} value={binding.value}>
                {binding.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={() => {
            void skills
              .importDirectory(folderImportBindTo)
              .then(async (result) => {
                if (result.canceled) return;
                const conflictIds = result.conflicts.map((conflict) => conflict.id).join(", ");
                setError(
                  result.imported > 0
                    ? `已从 ${result.sourcePath ?? "Skill 文件夹"} 导入 ${result.id ?? "Skill"}（绑定 ${result.bindTo}）`
                    : `未导入：Skill id 冲突${conflictIds ? `（${conflictIds}）` : ""}`,
                );
                await load();
              })
              .catch((err: Error) => setError(err.message));
          }}
        >
          选择 Skill 文件夹导入
        </button>
      </div>
      <p className="muted" style={{ marginTop: 0 }}>
        选择包含 SKILL.md 的目录后，系统将读取正文作为 Skill 内容；走单节点会预填可编辑的 Done 目标状态和评论模板。如目录包含 skill.json 或 skill-manifest.json，则按清单导入并保留其绑定节点。
      </p>
      <textarea
        value={importText}
        onChange={(e) => setImportText(e.target.value)}
        placeholder="粘贴 skillManifest JSON（或从导出按钮回填）"
        style={{ width: "100%", height: 80 }}
        aria-label="导入内容"
      />
      <button
        onClick={() => {
          void skills
            .import(importText)
            .then((res) => {
              setError(
                "导入 " + res.imported + " 个；冲突 " + res.conflicts.map((c) => c.id).join(","),
              );
              return load();
            })
            .catch((err: Error) => setError(err.message));
        }}
      >
        导入
      </button>

      {editing && (
        <SkillEditor
          draft={draft}
          setDraft={setDraft}
          onSave={() => void saveDraft()}
          onCancel={() => {
            setEditing(null);
            setTestResult(null);
          }}
          onTest={() => void testRender()}
          testResult={testResult}
        />
      )}

      {confirmDelete && (
        <div
          className="modal-backdrop"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.3)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <div className="modal-sheet" style={{ width: 380 }}>
            <h3>确认删除（二次确认）</h3>
            <p>
              {confirmDelete.name}（{confirmDelete.id}）
            </p>
            <p>
              绑定节点 {confirmDelete.bindTo}：删除后该节点回退到下一个可用 skill
              {confirmDelete.level === "builtin" && "（内置 skill 将进回收站，可一键恢复）"}
            </p>
            <div className="modal-actions">
              <button onClick={() => setConfirmDelete(null)}>取消</button>
              <button className="danger" onClick={() => void doDelete()}>
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function SkillEditor(props: {
  draft: Record<string, unknown>;
  setDraft: (d: Record<string, unknown>) => void;
  onSave: () => void;
  onCancel: () => void;
  onTest: () => void;
  testResult: TestRenderResult | null;
}): JSX.Element {
  const d = props.draft;
  const set = (patch: Record<string, unknown>): void => props.setDraft({ ...d, ...patch });
  const variables = (d.variables ?? {}) as Record<string, string>;
  const rules = (d.rules ?? []) as Array<{
    field: string;
    pattern?: string;
    required?: boolean;
    error?: string;
  }>;
  return (
    <div
      className="modal-backdrop"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.35)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div
        className="modal-sheet"
        style={{
          background: "#fff",
          borderRadius: 8,
          padding: 16,
          width: 640,
          maxHeight: "90vh",
          overflow: "auto",
        }}
      >
        <h3>{d.id ? "编辑 Skill" : "新建 Skill"}</h3>
        <p>
          id:
          <input
            value={String(d.id ?? "")}
            onChange={(e) => set({ id: e.target.value })}
            aria-label="skill id"
            disabled={Boolean(d.id)}
          />
          名称:
          <input
            value={String(d.name ?? "")}
            onChange={(e) => set({ name: e.target.value })}
            aria-label="skill 名称"
          />
          版本:
          <input
            value={String(d.version ?? "1.0.0")}
            onChange={(e) => set({ version: e.target.value })}
            aria-label="skill 版本"
          />
        </p>
        <p>
          绑定节点:
          <select
            value={String(d.bindTo ?? "n12.commit")}
            onChange={(e) => set({ bindTo: e.target.value })}
            aria-label="绑定节点"
          >
            {BIND_TO.map((b) => (
              <option key={b.value} value={b.value}>
                {b.label}
              </option>
            ))}
          </select>
        </p>
        <p>prompt 模板（$ticket.key 语法）：</p>
        <textarea
          value={String(d.prompt ?? "")}
          onChange={(e) => set({ prompt: e.target.value })}
          style={{ width: "100%", height: 90 }}
          aria-label="prompt 模板"
        />
        <p>{"commentTemplate（{{ticket.key}} 语法，走单 skill 必填）："}</p>
        <textarea
          value={String(d.commentTemplate ?? "")}
          onChange={(e) => set({ commentTemplate: e.target.value })}
          style={{ width: "100%", height: 60 }}
          aria-label="评论模板"
        />
        <p>rules（field/pattern/required/error）：</p>
        {rules.map((r, i) => (
          <div key={i} style={{ display: "flex", gap: 6, marginBottom: 4 }}>
            <input
              value={r.field}
              onChange={(e) =>
                set({ rules: rules.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)) })
              }
              placeholder="field"
              aria-label={"rule field " + i}
            />
            <input
              value={r.pattern ?? ""}
              onChange={(e) =>
                set({
                  rules: rules.map((x, j) => (j === i ? { ...x, pattern: e.target.value } : x)),
                })
              }
              placeholder="pattern"
              aria-label={"rule pattern " + i}
            />
            <label>
              <input
                type="checkbox"
                checked={Boolean(r.required)}
                onChange={(e) =>
                  set({
                    rules: rules.map((x, j) =>
                      j === i ? { ...x, required: e.target.checked } : x,
                    ),
                  })
                }
              />
              必填
            </label>
            <input
              value={r.error ?? ""}
              onChange={(e) =>
                set({ rules: rules.map((x, j) => (j === i ? { ...x, error: e.target.value } : x)) })
              }
              placeholder="error"
              style={{ flex: 1 }}
              aria-label={"rule error " + i}
            />
            <button onClick={() => set({ rules: rules.filter((_, j) => j !== i) })}>✕</button>
          </div>
        ))}
        <button onClick={() => set({ rules: [...rules, { field: "", required: false }] })}>
          ＋ 添加规则
        </button>
        <p>variables 绑定（别名 → $ticket.key）：</p>
        {Object.entries(variables).map(([alias, path]) => (
          <div key={alias} style={{ display: "flex", gap: 6, marginBottom: 4 }}>
            <input value={alias} disabled aria-label="变量别名" />
            <input
              value={path}
              onChange={(e) => set({ variables: { ...variables, [alias]: e.target.value } })}
              aria-label={"变量路径 " + alias}
            />
            <button
              onClick={() =>
                set({
                  variables: Object.fromEntries(
                    Object.entries(variables).filter(([k]) => k !== alias),
                  ),
                })
              }
            >
              ✕
            </button>
          </div>
        ))}
        <button
          onClick={() =>
            set({
              variables: { ...variables, ["v" + Object.keys(variables).length]: "$ticket.key" },
            })
          }
        >
          ＋ 添加变量
        </button>

        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button onClick={props.onTest}>测试渲染</button>
          <button className="primary" onClick={props.onSave}>
            保存（保存即热加载）
          </button>
          <button onClick={props.onCancel}>取消</button>
        </div>

        {props.testResult && (
          <div style={{ marginTop: 12, fontSize: 13 }}>
            <p>
              <strong>测试渲染结果</strong>{" "}
              <StatusBadge
                text={props.testResult.ok ? "通过" : "失败"}
                tone={props.testResult.ok ? "green" : "red"}
              />
            </p>
            {props.testResult.schemaIssues.length > 0 && (
              <p style={{ color: "red" }}>
                Schema:{" "}
                {props.testResult.schemaIssues.map((i) => i.path + " " + i.message).join("; ")}
              </p>
            )}
            <pre style={{ background: "#f5f5f5", padding: 8, whiteSpace: "pre-wrap" }}>
              {props.testResult.output}
            </pre>
            {props.testResult.warnings.length > 0 && (
              <p style={{ color: "#ef6c00" }}>告警: {props.testResult.warnings.join("; ")}</p>
            )}
            {props.testResult.ruleResults.length > 0 && (
              <p style={{ color: "red" }}>
                规则:{" "}
                {props.testResult.ruleResults.map((r) => r.field + " " + r.message).join("; ")}
              </p>
            )}
            {props.testResult.comment !== undefined && (
              <p>
                评论渲染: <code>{props.testResult.comment}</code>
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}


function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function ApplicationSkillRunHistory({ rows }: { rows: TaskView[] }): JSX.Element | null {
  const history = [...rows]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .flatMap((task) => {
      const selection = object(task.output.agentSkillSelection);
      const runs = Array.isArray(task.output.agentSkillRuns) ? task.output.agentSkillRuns : [];
      return runs.flatMap((run) => {
        const item = object(run);
        return item ? [{ task, selection, run: item }] : [];
      });
    })
    .slice(0, 20);
  if (history.length === 0) return null;
  return (
    <section aria-label="Application Skill 最近运行" className="panel" style={{ marginTop: 12 }}>
      <h3 style={{ marginTop: 0 }}>Application Skill 最近运行</h3>
      <p className="muted">只显示 Agent Run 的选择依据、调用状态、停止原因和 Artifact handle；不会显示本地路径、命令或 stderr。</p>
      <ul>
        {history.map(({ task, selection, run }, index) => {
          const artifacts = Array.isArray(run.artifacts) ? run.artifacts.flatMap((artifact) => {
            const item = object(artifact);
            return item && typeof item.path === "string" && typeof item.bytes === "number" ? [`${item.path} (${item.bytes} B)`] : [];
          }) : [];
          return (
            <li key={`${task.taskId}-${String(run.runId ?? index)}`}>
              <strong>{task.ticketKey}</strong> · {String(run.skillId ?? "Skill")} · {String(run.toolName ?? "script")}
              {typeof run.status === "string" ? ` · ${run.status}` : ""}
              {typeof run.stopReason === "string" ? ` · 停止：${run.stopReason}` : ""}
              {selection && typeof selection.selectionReason === "string" ? ` · 选择：${selection.selectionReason}` : ""}
              {artifacts.length > 0 ? ` · Artifact：${artifacts.join("，")}` : ""}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
