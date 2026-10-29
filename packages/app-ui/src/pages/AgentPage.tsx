import { useCallback, useEffect, useMemo, useState } from "react";
import { agentApi } from "../bridge";
import { applicationSkillActivationApi } from "../application-skill-activation-api";
import type { AgentEntryView, IpcBridge } from "../bridge";
import { AgentRunPanel } from "../components/AgentRunPanel";

interface Props {
  bridge: IpcBridge;
}

const EMPTY_MANIFEST = {
  agentManifest: 1,
  id: "",
  name: "",
  version: "1.0.0",
  category: ["general"],
  description: "",
  match: { anyOf: [] as Array<{ field: "keyword"; in: string[] }> },
  parallelizable: true,
  handoff: { accepts: [], emits: [] },
  prompt: "",
};

export function AgentPage({ bridge }: Props): JSX.Element {
  const agents = useMemo(() => agentApi(bridge), [bridge]);
  const applicationSkills = useMemo(() => applicationSkillActivationApi(bridge), [bridge]);
  const [entries, setEntries] = useState<AgentEntryView[]>([]);
  const [skillOptions, setSkillOptions] = useState<Array<{ id: string; name: string; description: string }>>([]);
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<AgentEntryView | null>(null);
  const [importText, setImportText] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    try {
      const [nextEntries, catalog] = await Promise.all([agents.list(), applicationSkills.list()]);
      setEntries(nextEntries);
      setSkillOptions(
        (Array.isArray(catalog) ? catalog : [])
          .filter((entry) => entry.status === "ready")
          .map((entry) => ({ id: entry.id, name: entry.name, description: entry.description }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, [agents, applicationSkills]);

  useEffect(() => {
    void load();
  }, [load]);

  const active = entries.filter((entry) => entry.status !== "trashed");
  const trashed = entries.filter((entry) => entry.status === "trashed");

  const save = async (): Promise<void> => {
    if (!draft) return;
    try {
      await agents.save(draft);
      setDraft(null);
      setMessage("Agent 已保存；默认保持当前启用状态。");
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const run = (operation: () => Promise<unknown>): void => {
    void operation()
      .then(() => load())
      .catch((error: Error) => setMessage(error.message));
  };

  return (
    <section className="page">
      <div className="page-toolbar">
        <h2 style={{ margin: 0 }}>Agent 管理</h2>
        <button
          type="button"
          className="primary"
          onClick={() => setDraft({ ...EMPTY_MANIFEST, category: ["general"], match: { anyOf: [] } })}
        >
          ＋ 新建 Agent
        </button>
        <button type="button" onClick={() => void load()}>
          刷新
        </button>
      </div>
      <p className="muted">
        已启用 Agent 会在分析流程中按日志/工单证据路由；源码目录确认后，系统以只读方式调用对应 Agent，结果进入修复方案的人工确认流程。
      </p>
      {message && <p className="error-message" role="status">{message}</p>}
      <AgentRunPanel bridge={bridge} />

      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            <th>名称 / id</th>
            <th>分类</th>
            <th>来源</th>
            <th>状态</th>
            <th>Application Skill</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {active.map((entry) => (
            <tr key={entry.id} style={{ borderBottom: "1px solid #eee" }}>
              <td>
                <strong>{entry.name}</strong>
                <br />
                <span style={{ color: "#888", fontSize: 12 }}>{entry.id}</span>
              </td>
              <td>{entry.category.join("、")}</td>
              <td>{entry.level === "builtin" ? "内置" : "用户"}</td>
              <td>{entry.status === "enabled" ? "启用" : "禁用"}</td>
              <td>
                {(() => {
                  const binding = entry.binding ?? { mode: "automatic" as const };
                  return (
                    <div style={{ display: "grid", gap: 4, minWidth: 190 }}>
                      <label>
                        <span className="sr-only">{`${entry.name} Application Skill 模式`}</span>
                        <select
                          aria-label={`${entry.name} Application Skill 模式`}
                          value={binding.mode}
                          onChange={(event) =>
                            run(() =>
                              agents.setSkillBinding(entry.id, {
                                mode: event.target.value as "pinned" | "automatic" | "none",
                                ...(event.target.value === "pinned" && skillOptions[0]
                                  ? { pinnedSkillId: skillOptions[0].id }
                                  : {}),
                              }),
                            )
                          }
                        >
                          <option value="automatic">自动候选（Top 20）</option>
                          <option value="pinned">Pinned Skill</option>
                          <option value="none">不使用 Skill</option>
                        </select>
                      </label>
                      {binding.mode === "pinned" && (
                        <label>
                          <span className="sr-only">{`${entry.name} Pinned Skill`}</span>
                          <select
                            aria-label={`${entry.name} Pinned Skill`}
                            value={binding.pinnedSkillId ?? ""}
                            onChange={(event) =>
                              run(() => agents.setSkillBinding(entry.id, { mode: "pinned", pinnedSkillId: event.target.value }))
                            }
                          >
                            <option value="" disabled>选择 Application Skill</option>
                            {skillOptions.map((skill) => (
                              <option key={skill.id} value={skill.id}>{skill.name}（{skill.id}）</option>
                            ))}
                          </select>
                        </label>
                      )}
                      <small className="muted">
                        Bundle、Trust 和环境状态在 Skill 管理页的 Application Skill 根目录中查看与修复。
                      </small>
                    </div>
                  );
                })()}
              </td>
              <td>
                {entry.level === "user" && (
                  <button
                    type="button"
                    onClick={() => setDraft({ ...(entry.manifest as Record<string, unknown>) })}
                  >
                    编辑
                  </button>
                )}
                <button type="button" onClick={() => run(() => agents.setEnabled(entry.id, entry.status !== "enabled"))}>
                  {entry.status === "enabled" ? "禁用" : "启用"}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    run(async () => {
                      setImportText(await agents.export(entry.id));
                    })
                  }
                >
                  导出
                </button>
                <button type="button" onClick={() => setConfirmDelete(entry)}>
                  删除
                </button>
              </td>
            </tr>
          ))}
          {active.length === 0 && (
            <tr>
              <td colSpan={6} className="muted">
                暂无可用 Agent
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <h3>回收站</h3>
      {trashed.length === 0 ? (
        <p className="muted">回收站为空</p>
      ) : (
        trashed.map((entry) => (
          <div key={entry.id} style={{ display: "flex", gap: 8, marginBottom: 4 }}>
            <span>{entry.name}（{entry.id}）</span>
            <button type="button" onClick={() => run(() => agents.restore(entry.id))}>恢复</button>
            {entry.level === "user" && (
              <button type="button" onClick={() => run(() => agents.purge(entry.id))}>永久删除</button>
            )}
          </div>
        ))
      )}

      <h3>导入</h3>
      <button
        type="button"
        onClick={() =>
          run(async () => {
            const result = await agents.importDirectory();
            if (!result.canceled) {
              setMessage(
                result.imported
                  ? `已从 ${result.sourcePath ?? "Agent 文件夹"} 导入 ${result.id ?? "Agent"}`
                  : `未导入：Agent id 冲突（${result.conflicts.map((item) => item.id).join(", ")}）`,
              );
            }
          })
        }
      >
        选择 Agent 文件夹导入
      </button>
      <p className="muted">Agent 文件夹需包含 manifest.json；导入后默认禁用，确认配置后再启用。</p>
      <textarea
        aria-label="Agent 导入内容"
        value={importText}
        onChange={(event) => setImportText(event.target.value)}
        placeholder="粘贴 Agent manifest JSON（或从导出按钮回填）"
        style={{ width: "100%", height: 100 }}
      />
      <button
        type="button"
        onClick={() =>
          run(async () => {
            const result = await agents.import(importText);
            setMessage(
              result.imported
                ? `已导入 ${result.imported} 个 Agent`
                : `未导入：Agent id 冲突（${result.conflicts.map((item) => item.id).join(", ")}）`,
            );
          })
        }
      >
        导入 Agent JSON
      </button>

      {draft && <AgentEditor draft={draft} setDraft={setDraft} onSave={() => void save()} onCancel={() => setDraft(null)} />}
      {confirmDelete && (
        <div className="modal-backdrop" style={{ position: "fixed", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,.35)" }}>
          <div className="modal-sheet" style={{ width: 380, padding: 16 }}>
            <h3>确认删除（二次确认）</h3>
            <p>删除 {confirmDelete.name}（{confirmDelete.id}）后，代码分析流程将不再路由到该 Agent。</p>
            <div className="modal-actions">
              <button type="button" onClick={() => setConfirmDelete(null)}>取消</button>
              <button
                type="button"
                className="danger"
                onClick={() => {
                  run(async () => {
                    await agents.delete(confirmDelete.id);
                    setConfirmDelete(null);
                  });
                }}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function AgentEditor({
  draft,
  setDraft,
  onSave,
  onCancel,
}: {
  draft: Record<string, unknown>;
  setDraft: (value: Record<string, unknown>) => void;
  onSave: () => void;
  onCancel: () => void;
}): JSX.Element {
  const categories = Array.isArray(draft.category) ? draft.category.join(", ") : "";
  const keywords = Array.isArray((draft.match as { anyOf?: Array<{ in?: string[] }> } | undefined)?.anyOf)
    ? ((draft.match as { anyOf: Array<{ in?: string[] }> }).anyOf[0]?.in ?? []).join(", ")
    : "";
  const set = (patch: Record<string, unknown>): void => setDraft({ ...draft, ...patch });
  return (
    <div className="modal-backdrop" style={{ position: "fixed", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,.35)" }}>
      <div className="modal-sheet" style={{ width: 680, maxHeight: "90vh", overflow: "auto", padding: 16 }}>
        <h3>{draft.id ? "编辑 Agent" : "新建 Agent"}</h3>
        <label>id<input aria-label="Agent id" value={String(draft.id ?? "")} onChange={(event) => set({ id: event.target.value })} /></label>
        <label>名称<input aria-label="Agent 名称" value={String(draft.name ?? "")} onChange={(event) => set({ name: event.target.value })} /></label>
        <label>版本<input aria-label="Agent 版本" value={String(draft.version ?? "1.0.0")} onChange={(event) => set({ version: event.target.value })} /></label>
        <label>分类（逗号分隔）<input aria-label="Agent 分类" value={categories} onChange={(event) => set({ category: event.target.value.split(",").map((value) => value.trim()).filter(Boolean) })} /></label>
        <label>描述<textarea aria-label="Agent 描述" value={String(draft.description ?? "")} onChange={(event) => set({ description: event.target.value })} /></label>
        <label>匹配关键字（逗号分隔）<input aria-label="Agent 匹配关键字" value={keywords} onChange={(event) => set({ match: { anyOf: [{ field: "keyword", in: event.target.value.split(",").map((value) => value.trim()).filter(Boolean) }] } })} /></label>
        <label>分析提示词<textarea aria-label="Agent prompt" value={String(draft.prompt ?? "")} onChange={(event) => set({ prompt: event.target.value })} style={{ minHeight: 150 }} /></label>
        <div className="modal-actions">
          <button type="button" onClick={onCancel}>取消</button>
          <button type="button" className="primary" onClick={onSave}>保存 Agent</button>
        </div>
      </div>
    </div>
  );
}
