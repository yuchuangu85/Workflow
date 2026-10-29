import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApplicationSkillRootViewDto, SaveApplicationSkillRootDto } from "@jira/shared-ipc";
import type { IpcBridge } from "../bridge";
import { applicationSkillRootApi } from "../application-skill-root-api";
import { StatusBadge } from "./StatusBadge";

interface Props {
  bridge: IpcBridge;
}

const EMPTY_ROOT: SaveApplicationSkillRootDto = {
  id: "",
  path: "",
  scope: "user",
  enabled: true,
  priority: 0,
  trustLevel: "read-only",
  runtime: { backend: "trusted-local" },
};

function editableRoot(root: ApplicationSkillRootViewDto): SaveApplicationSkillRootDto {
  return {
    id: root.id,
    path: root.path,
    scope: root.scope,
    enabled: root.enabled,
    priority: root.priority,
    trustLevel: root.trustLevel,
    runtime: { ...root.runtime },
  };
}

export function ApplicationSkillRoots({ bridge }: Props): JSX.Element {
  const api = useMemo(() => applicationSkillRootApi(bridge), [bridge]);
  const [roots, setRoots] = useState<ApplicationSkillRootViewDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState<SaveApplicationSkillRootDto | null>(null);
  const [editingExisting, setEditingExisting] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setRoots(await api.list());
      setLoaded(true);
      setError("");
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
      setLoaded(true);
    }
  }, [api]);

  useEffect(() => {
    void load();
    return api.onCatalogChanged(() => void load());
  }, [api, load]);

  const mutate = async (operation: () => Promise<unknown>): Promise<boolean> => {
    try {
      await operation();
      setError("");
      await load();
      return true;
    } catch (mutationError) {
      setError(mutationError instanceof Error ? mutationError.message : String(mutationError));
      return false;
    }
  };

  const saveDraft = async (): Promise<void> => {
    if (!draft) return;
    if (!(await mutate(() => api.save(draft)))) return;
    setDraft(null);
    setEditingExisting(false);
  };

  return (
    <section aria-labelledby="application-skill-roots-heading" style={{ marginBottom: 24 }}>
      <div className="page-toolbar">
        <div>
          <h2 id="application-skill-roots-heading" style={{ margin: 0 }}>
            Application Skill Roots
          </h2>
          <p className="muted" style={{ margin: "4px 0 0" }}>
            仅使用你显式配置并启用的目录；不会扫描 Codex、Claude 或插件目录。
          </p>
        </div>
        <button
          type="button"
          className="primary"
          onClick={() => {
            setDraft({ ...EMPTY_ROOT, runtime: { ...EMPTY_ROOT.runtime } });
            setEditingExisting(false);
          }}
        >
          新增 Root
        </button>
        <button
          type="button"
          onClick={() =>
            void mutate(async () => {
              setRoots(await api.rescan());
            })
          }
        >
          重新检查状态
        </button>
      </div>

      {error && <p className="error-message">{error}</p>}
      {loaded && roots.length === 0 && <p className="muted">尚未配置 Application Skill Root</p>}
      {roots.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", minWidth: 960 }}>
            <thead>
              <tr>
                <th>Root / 路径</th>
                <th>作用域</th>
                <th>优先级</th>
                <th>状态</th>
                <th>Trust Level</th>
                <th>Runtime</th>
                <th>启用</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {roots.map((root) => (
                <tr key={root.id}>
                  <td>
                    <strong>{root.id}</strong>
                    <br />
                    <code>{root.path}</code>
                  </td>
                  <td>{root.scope}</td>
                  <td>{root.priority}</td>
                  <td>
                    <StatusBadge
                      text={root.status}
                      tone={root.status === "available" ? "green" : "red"}
                    />
                  </td>
                  <td>{root.trustLevel}</td>
                  <td>
                    {root.runtime.backend}
                    {root.runtime.python && (
                      <>
                        <br />
                        <code>{root.runtime.python}</code>
                      </>
                    )}
                    {root.runtime.node && (
                      <>
                        <br />
                        <code>node: {root.runtime.node}</code>
                      </>
                    )}
                    {root.runtime.shell && (
                      <>
                        <br />
                        <code>shell: {root.runtime.shell}</code>
                      </>
                    )}
                  </td>
                  <td>
                    <StatusBadge
                      text={root.enabled ? "enabled" : "disabled"}
                      tone={root.enabled ? "green" : "gray"}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      aria-label={`${root.enabled ? "禁用" : "启用"} ${root.id}`}
                      onClick={() =>
                        void mutate(() =>
                          api.save({ ...editableRoot(root), enabled: !root.enabled }),
                        )
                      }
                    >
                      {root.enabled ? "禁用" : "启用"}
                    </button>
                    <button
                      type="button"
                      aria-label={`编辑 ${root.id}`}
                      onClick={() => {
                        setDraft(editableRoot(root));
                        setEditingExisting(true);
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      aria-label={`删除 ${root.id}`}
                      onClick={() => void mutate(() => api.delete(root.id))}
                    >
                      删除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {draft && (
        <div className="panel" style={{ marginTop: 12 }}>
          <h3 style={{ marginTop: 0 }}>
            {editingExisting ? "编辑 Skill Root" : "新增 Skill Root"}
          </h3>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
              gap: 12,
            }}
          >
            <label>
              Root ID
              <input
                aria-label="Root ID"
                disabled={editingExisting}
                value={draft.id}
                onChange={(event) => setDraft({ ...draft, id: event.target.value })}
              />
            </label>
            <label>
              Root 路径
              <input
                aria-label="Root 路径"
                value={draft.path}
                onChange={(event) => setDraft({ ...draft, path: event.target.value })}
              />
            </label>
            <label>
              作用域
              <select
                aria-label="作用域"
                value={draft.scope}
                onChange={(event) =>
                  setDraft({ ...draft, scope: event.target.value as typeof draft.scope })
                }
              >
                <option value="user">user</option>
                <option value="workspace">workspace</option>
              </select>
            </label>
            <label>
              优先级
              <input
                aria-label="优先级"
                type="number"
                step="1"
                value={draft.priority}
                onChange={(event) =>
                  setDraft({ ...draft, priority: Number.parseInt(event.target.value || "0", 10) })
                }
              />
            </label>
            <label>
              默认 Trust Level
              <select
                aria-label="默认 Trust Level"
                value={draft.trustLevel}
                onChange={(event) =>
                  setDraft({ ...draft, trustLevel: event.target.value as typeof draft.trustLevel })
                }
              >
                <option value="read-only">read-only</option>
                <option value="trusted-local">trusted-local</option>
                <option value="sandboxed">sandboxed</option>
              </select>
            </label>
            <label>
              默认 Runtime
              <select
                aria-label="默认 Runtime"
                value={draft.runtime.backend}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    runtime: {
                      ...draft.runtime,
                      backend: event.target.value as typeof draft.runtime.backend,
                    },
                  })
                }
              >
                <option value="trusted-local">trusted-local</option>
                <option value="container">container</option>
              </select>
            </label>
            <label>
              Python Interpreter（可选）
              <input
                aria-label="Python Interpreter"
                value={draft.runtime.python ?? ""}
                onChange={(event) => {
                  const python = event.target.value;
                  const runtime = { ...draft.runtime };
                  delete runtime.python;
                  setDraft({
                    ...draft,
                    runtime: { ...runtime, ...(python ? { python } : {}) },
                  });
                }}
              />
            </label>
            {(["node", "shell"] as const).map((interpreter) => (
              <label key={interpreter}>
                {interpreter === "node"
                  ? "Node.js Interpreter（可选）"
                  : "Shell Interpreter（可选）"}
                <input
                  aria-label={interpreter === "node" ? "Node.js Interpreter" : "Shell Interpreter"}
                  value={draft.runtime[interpreter] ?? ""}
                  onChange={(event) => {
                    const runtime = { ...draft.runtime };
                    const value = event.target.value;
                    if (value) runtime[interpreter] = value;
                    else delete runtime[interpreter];
                    setDraft({ ...draft, runtime });
                  }}
                />
              </label>
            ))}
            <label style={{ alignSelf: "end" }}>
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
              />
              启用
            </label>
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <button type="button" className="primary" onClick={() => void saveDraft()}>
              保存 Root
            </button>
            <button
              type="button"
              aria-label="取消编辑"
              onClick={() => {
                setDraft(null);
                setEditingExisting(false);
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
