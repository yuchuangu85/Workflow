import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ApplicationSkillActivationDto,
  ApplicationSkillCapability,
  ApplicationSkillCatalogDto,
  ApplicationSkillEnvironmentDto,
  ApplicationSkillPythonCheckDto,
  ApplicationSkillRootViewDto,
  ApplicationSkillToolRunDto,
  ApplicationSkillTrustGrantDto,
  SaveApplicationSkillRootDto,
} from "@mx/shared-ipc";
import type { IpcBridge } from "../bridge";
import { applicationSkillRootApi } from "../application-skill-root-api";
import { applicationSkillActivationApi } from "../application-skill-activation-api";
import { applicationSkillRuntimeApi } from "../application-skill-runtime-api";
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

const EMPTY_CATALOG: ApplicationSkillCatalogDto = { roots: [], entries: [] };
const CAPABILITY_OPTIONS: ApplicationSkillCapability[] = ["python", "network", "secrets", "externalProcess"];

function resourceText(resources: ApplicationSkillCatalogDto["entries"][number]["resources"]): string {
  return `文件 ${resources.files} · ${resources.totalBytes} B · scripts ${resources.scripts} · references ${resources.references} · assets ${resources.assets}`;
}

function toolStateKey(skillId: string, toolName: string): string {
  return `${skillId}\u0000${toolName}`;
}

function uiTestTaskId(skillId: string): string {
  const normalized = skillId.replaceAll(/[^A-Za-z0-9._-]/g, "-").slice(0, 112) || "skill";
  return `ui-test-${normalized}`;
}

function resultText(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? "null";
}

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
  const activationApi = useMemo(() => applicationSkillActivationApi(bridge), [bridge]);
  const runtimeApi = useMemo(() => applicationSkillRuntimeApi(bridge), [bridge]);
  const [roots, setRoots] = useState<ApplicationSkillRootViewDto[]>([]);
  const [catalog, setCatalog] = useState<ApplicationSkillCatalogDto>(EMPTY_CATALOG);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState<SaveApplicationSkillRootDto | null>(null);
  const [editingExisting, setEditingExisting] = useState(false);
  const [error, setError] = useState("");
  const [activatingSkillId, setActivatingSkillId] = useState<string | null>(null);
  const [activations, setActivations] = useState<Record<string, ApplicationSkillActivationDto>>({});
  const [capabilitySelection, setCapabilitySelection] = useState<Record<string, ApplicationSkillCapability[]>>({});
  const [trustReviews, setTrustReviews] = useState<Record<string, ApplicationSkillTrustGrantDto>>({});
  const [pythonChecks, setPythonChecks] = useState<Record<string, ApplicationSkillPythonCheckDto>>({});
  const [environments, setEnvironments] = useState<Record<string, ApplicationSkillEnvironmentDto>>({});
  const [runtimeBusy, setRuntimeBusy] = useState<string | null>(null);
  const [toolInputs, setToolInputs] = useState<Record<string, string>>({});
  const [toolRuns, setToolRuns] = useState<Record<string, ApplicationSkillToolRunDto>>({});
  const [toolBusy, setToolBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [nextRoots, nextCatalog] = await Promise.all([api.list(), api.catalog()]);
      setRoots(nextRoots);
      setCatalog(nextCatalog);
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

  const testActivate = async (skillId: string): Promise<void> => {
    setActivatingSkillId(skillId);
    try {
      const activation = await activationApi.testActivate(skillId);
      setActivations((previous) => ({ ...previous, [skillId]: activation }));
      setError("");
    } catch (activationError) {
      setError(activationError instanceof Error ? activationError.message : String(activationError));
    } finally {
      setActivatingSkillId(null);
    }
  };

  const selectedCapabilities = (skillId: string): ApplicationSkillCapability[] =>
    capabilitySelection[skillId] ?? ["python"];

  const toggleCapability = (skillId: string, capability: ApplicationSkillCapability): void => {
    setCapabilitySelection((previous) => {
      const selected = previous[skillId] ?? ["python"];
      const next = selected.includes(capability)
        ? selected.filter((item) => item !== capability)
        : [...selected, capability].sort();
      return { ...previous, [skillId]: next };
    });
  };

  const reviewTrust = async (skillId: string): Promise<void> => {
    setRuntimeBusy(`${skillId}:review`);
    try {
      const review = await runtimeApi.reviewTrust(skillId, selectedCapabilities(skillId));
      setTrustReviews((previous) => ({ ...previous, [skillId]: review }));
      setError("");
    } catch (runtimeError) {
      setError(runtimeError instanceof Error ? runtimeError.message : String(runtimeError));
    } finally {
      setRuntimeBusy(null);
    }
  };

  const grantTrust = async (skillId: string): Promise<void> => {
    setRuntimeBusy(`${skillId}:grant`);
    try {
      const grant = await runtimeApi.grantTrust(skillId, selectedCapabilities(skillId));
      setTrustReviews((previous) => ({ ...previous, [skillId]: grant }));
      setError("");
    } catch (runtimeError) {
      setError(runtimeError instanceof Error ? runtimeError.message : String(runtimeError));
    } finally {
      setRuntimeBusy(null);
    }
  };

  const revokeTrust = async (skillId: string): Promise<void> => {
    setRuntimeBusy(`${skillId}:revoke`);
    try {
      const grant = await runtimeApi.revokeTrust(skillId);
      setTrustReviews((previous) => ({ ...previous, [skillId]: grant }));
      setError("");
    } catch (runtimeError) {
      setError(runtimeError instanceof Error ? runtimeError.message : String(runtimeError));
    } finally {
      setRuntimeBusy(null);
    }
  };

  const checkPython = async (skillId: string): Promise<void> => {
    setRuntimeBusy(`${skillId}:python`);
    try {
      const check = await runtimeApi.checkPython(skillId);
      setPythonChecks((previous) => ({ ...previous, [skillId]: check }));
      setError("");
    } catch (runtimeError) {
      setError(runtimeError instanceof Error ? runtimeError.message : String(runtimeError));
    } finally {
      setRuntimeBusy(null);
    }
  };

  const prepareEnvironment = async (skillId: string): Promise<void> => {
    setRuntimeBusy(`${skillId}:environment`);
    try {
      const environment = await runtimeApi.prepareEnvironment(skillId);
      setEnvironments((previous) => ({ ...previous, [skillId]: environment }));
      setError("");
    } catch (runtimeError) {
      setError(runtimeError instanceof Error ? runtimeError.message : String(runtimeError));
    } finally {
      setRuntimeBusy(null);
    }
  };

  const testTool = async (skillId: string, toolName: string): Promise<void> => {
    const key = toolStateKey(skillId, toolName);
    let input: unknown;
    try {
      input = JSON.parse(toolInputs[key] ?? "{}");
    } catch {
      setError("Tool 输入必须是 JSON");
      return;
    }
    setToolBusy(key);
    try {
      const run = await runtimeApi.testTool({ taskId: uiTestTaskId(skillId), skillId, toolName, input });
      setToolRuns((previous) => ({ ...previous, [key]: run }));
      setError("");
    } catch (runtimeError) {
      const message = runtimeError instanceof Error ? runtimeError.message : String(runtimeError);
      const code = (runtimeError as { code?: unknown }).code;
      setError(typeof code === "string" ? `${code}: ${message}` : message);
    } finally {
      setToolBusy(null);
    }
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
          <p className="muted" style={{ margin: "4px 0 0" }}>
            read-only 仅允许读取资源，不允许本地执行；trusted-local 使用本机进程权限，<strong>不是强安全沙箱</strong>；sandboxed 需要实际的 sandbox/container backend。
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
          onClick={() => void mutate(() => api.rescan())}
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
                <th>Root</th>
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
                    <small className="muted" style={{ display: "block", marginTop: 4 }}>路径仅在编辑时显示</small>
                  </td>
                  <td>{root.scope}</td>
                  <td>{root.priority}</td>
                  <td>
                    <StatusBadge
                      text={catalog.roots.find((item) => item.rootId === root.id)?.status ?? root.status}
                      tone={root.status === "available" ? "green" : "red"}
                    />
                    {catalog.roots.find((item) => item.rootId === root.id)?.reason && (
                      <small className="muted" style={{ display: "block", marginTop: 4 }}>
                        {catalog.roots.find((item) => item.rootId === root.id)?.reason}
                      </small>
                    )}
                  </td>
                  <td>{root.trustLevel}</td>
                  <td>
                    {root.runtime.backend}
                    {root.runtime.backend === "container" && root.runtime.container && (
                      <small className="muted" style={{ display: "block", marginTop: 4 }}>
                        {root.runtime.container.engine} · {root.runtime.container.network} · immutable image configured
                      </small>
                    )}
                    {root.runtime.python && <small className="muted" style={{ display: "block", marginTop: 4 }}>已配置 Python Interpreter</small>}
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

      {loaded && roots.length > 0 && (
        <section aria-labelledby="application-skill-catalog-heading" className="panel" style={{ marginTop: 12 }}>
          <h3 id="application-skill-catalog-heading" style={{ marginTop: 0 }}>
            已发现的 Application Skills
          </h3>
          <p className="muted" style={{ marginTop: 0 }}>
            目录仅展示 metadata、资源摘要与可解释状态；不会展示或执行 Skill 正文、脚本或资产。Trust Grant 不会绕过任务级网络、Secret 或外部子进程门禁；环境准备只允许离线、带 hash 的依赖安装，Agent Run 不会自动安装依赖。
          </p>
          {catalog.entries.length === 0 && <p className="muted">没有可显示的 Application Skill</p>}
          {catalog.entries.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", minWidth: 1420 }}>
                <thead>
                  <tr>
                    <th>身份 / Root</th>
                    <th>兼容等级</th>
                    <th>状态与原因</th>
                    <th>资源摘要</th>
                    <th>Tool Entrypoint</th>
                    <th>Activation</th>
                    <th>Trust Grant / Python 环境</th>
                  </tr>
                </thead>
                <tbody>
                  {catalog.entries.map((entry) => (
                    <tr key={entry.id}>
                      <td>
                        <strong>{entry.skillId}</strong>
                        <br />
                        <code>{entry.rootId}/{entry.relativePath}</code>
                        {entry.description && <p style={{ margin: "4px 0 0" }}>{entry.description}</p>}
                      </td>
                      <td>
                        <StatusBadge
                          text={entry.compatibility}
                          tone={entry.compatibility === "standard" ? "green" : entry.compatibility === "legacy" ? "gray" : "red"}
                        />
                      </td>
                      <td>
                        <StatusBadge
                          text={entry.status}
                          tone={entry.status === "ready" ? "green" : "red"}
                        />
                        {entry.reasons.map((reason) => (
                          <small key={`${entry.id}:${reason}`} className="muted" style={{ display: "block", marginTop: 4 }}>
                            {reason}
                          </small>
                        ))}
                      </td>
                      <td>{resourceText(entry.resources)}</td>
                      <td>
                        {entry.compatibility !== "standard" || entry.tools.length === 0
                          ? "—"
                          : entry.tools.map((tool) => {
                              const key = toolStateKey(entry.id, tool.name);
                              const run = toolRuns[key];
                              return (
                                <div key={`${entry.id}:${tool.name}`} style={{ marginBottom: 10 }}>
                                  <code style={{ display: "block" }}>
                                    {tool.name}: {tool.entry}
                                  </code>
                                  {tool.description && <small className="muted">{tool.description}</small>}
                                  <label style={{ display: "block", marginTop: 4 }}>
                                    <span className="muted">JSON 输入</span>
                                    <textarea
                                      aria-label={`Tool 输入 ${tool.name} ${entry.id}`}
                                      rows={3}
                                      value={toolInputs[key] ?? "{}"}
                                      onChange={(event) => setToolInputs((previous) => ({ ...previous, [key]: event.target.value }))}
                                    />
                                  </label>
                                  <button
                                    type="button"
                                    disabled={toolBusy !== null || entry.status !== "ready"}
                                    onClick={() => void testTool(entry.id, tool.name)}
                                  >
                                    {toolBusy === key ? "测试中…" : "测试 Tool"}
                                  </button>
                                  {run && (
                                    <div style={{ marginTop: 6 }}>
                                      <small className="muted">Backend: {run.backend} · 耗时 {run.durationMs} ms</small>
                                      <pre aria-label={`Tool 结果 ${tool.name} ${entry.id}`} style={{ whiteSpace: "pre-wrap", margin: "4px 0" }}>
                                        {resultText(run.result)}
                                      </pre>
                                      {run.artifacts.map((artifact) => (
                                        <code key={artifact.handle} style={{ display: "block" }}>
                                          Artifact: {artifact.handle} · {artifact.bytes} B
                                        </code>
                                      ))}
                                      {run.stderr && <pre style={{ whiteSpace: "pre-wrap", margin: "4px 0" }}>{run.stderr}</pre>}
                                      {run.stderrTruncated && <small className="muted">stderr 已截断</small>}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                      </td>
                      <td>
                        {entry.status !== "ready" ? (
                          "—"
                        ) : (
                          <>
                            <button
                              type="button"
                              aria-label={`测试激活 ${entry.id}`}
                              disabled={activatingSkillId === entry.id}
                              onClick={() => void testActivate(entry.id)}
                            >
                              {activatingSkillId === entry.id ? "激活中…" : "测试激活"}
                            </button>
                            {activations[entry.id] && (
                              <div style={{ marginTop: 6 }}>
                                <StatusBadge text={activations[entry.id]!.snapshotStatus} tone="green" />
                                <small className="muted" style={{ display: "block", marginTop: 4 }}>
                                  尝试 {activations[entry.id]!.attempts} 次
                                </small>
                                <code style={{ display: "block", marginTop: 4 }}>
                                  Bundle Hash: {activations[entry.id]!.bundleHash}
                                </code>
                              </div>
                            )}
                          </>
                        )}
                      </td>
                      <td>
                        {entry.status !== "ready" ? (
                          "—"
                        ) : (
                          <>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                              {CAPABILITY_OPTIONS.map((capability) => (
                                <label key={`${entry.id}:${capability}`} style={{ fontSize: 12 }}>
                                  <input
                                    type="checkbox"
                                    aria-label={`Capability ${capability} ${entry.id}`}
                                    checked={selectedCapabilities(entry.id).includes(capability)}
                                    onChange={() => toggleCapability(entry.id, capability)}
                                  />
                                  {capability}
                                </label>
                              ))}
                            </div>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                              <button type="button" disabled={runtimeBusy !== null} onClick={() => void reviewTrust(entry.id)}>
                                {runtimeBusy === `${entry.id}:review` ? "检查中…" : "检查授权"}
                              </button>
                              <button type="button" className="primary" disabled={runtimeBusy !== null} onClick={() => void grantTrust(entry.id)}>
                                {runtimeBusy === `${entry.id}:grant` ? "授权中…" : "授权"}
                              </button>
                              <button type="button" disabled={runtimeBusy !== null} onClick={() => void revokeTrust(entry.id)}>
                                {runtimeBusy === `${entry.id}:revoke` ? "撤销中…" : "撤销"}
                              </button>
                              <button type="button" disabled={runtimeBusy !== null} onClick={() => void checkPython(entry.id)}>
                                {runtimeBusy === `${entry.id}:python` ? "检查中…" : "检查 Python"}
                              </button>
                              <button type="button" disabled={runtimeBusy !== null} onClick={() => void prepareEnvironment(entry.id)}>
                                {runtimeBusy === `${entry.id}:environment` ? "准备中…" : "离线准备环境"}
                              </button>
                            </div>
                            {trustReviews[entry.id] && (
                              <div style={{ marginTop: 6 }}>
                                <StatusBadge
                                  text={`grant: ${trustReviews[entry.id]!.trustStatus}`}
                                  tone={trustReviews[entry.id]!.trustStatus === "active" ? "green" : trustReviews[entry.id]!.trustStatus === "missing" ? "gray" : "red"}
                                />
                                {trustReviews[entry.id]!.invalidReasons.map((reason) => (
                                  <small key={`${entry.id}:invalid:${reason}`} className="muted" style={{ display: "block", marginTop: 3 }}>
                                    失效原因: {reason}
                                  </small>
                                ))}
                              </div>
                            )}
                            {pythonChecks[entry.id] && (
                              <small className="muted" style={{ display: "block", marginTop: 6 }}>
                                Python: {pythonChecks[entry.id]!.configured ? "已配置" : "未配置"} · 可执行: {pythonChecks[entry.id]!.executable ? "是" : "否"} · venv: {pythonChecks[entry.id]!.venvSupported ? "支持" : "不支持"}
                                {pythonChecks[entry.id]!.version ? ` · ${pythonChecks[entry.id]!.version}` : ""}
                              </small>
                            )}
                            {environments[entry.id] && (
                              <small className="muted" style={{ display: "block", marginTop: 6 }}>
                                环境: {environments[entry.id]!.state} {environments[entry.id]!.cached ? "(cache hit)" : ""} · {environments[entry.id]!.progress.join(" → ")}
                              </small>
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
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
                onChange={(event) => {
                  const backend = event.target.value as typeof draft.runtime.backend;
                  setDraft({
                    ...draft,
                    runtime:
                      backend === "container"
                        ? {
                            backend,
                            container: draft.runtime.container ?? {
                              engine: "docker",
                              image: "",
                              network: "none",
                            },
                          }
                        : { backend, ...(draft.runtime.python ? { python: draft.runtime.python } : {}) },
                  });
                }}
              >
                <option value="trusted-local">trusted-local</option>
                <option value="container">container</option>
              </select>
            </label>
            {draft.runtime.backend === "trusted-local" ? (
              <label>
                Python Interpreter（可选）
                <input
                  aria-label="Python Interpreter"
                  value={draft.runtime.python ?? ""}
                  onChange={(event) => {
                    const python = event.target.value;
                    setDraft({
                      ...draft,
                      runtime: { backend: "trusted-local", ...(python ? { python } : {}) },
                    });
                  }}
                />
              </label>
            ) : (
              <>
                <label>
                  Container Engine
                  <select
                    aria-label="Container Engine"
                    value={draft.runtime.container?.engine ?? "docker"}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        runtime: {
                          backend: "container",
                          container: {
                            engine: event.target.value as "docker" | "podman",
                            image: draft.runtime.container?.image ?? "",
                            network: draft.runtime.container?.network ?? "none",
                          },
                        },
                      })
                    }
                  >
                    <option value="docker">Docker</option>
                    <option value="podman">Podman</option>
                  </select>
                </label>
                <label>
                  不可变 Container Image
                  <input
                    aria-label="Container Image"
                    placeholder="registry.example/skill@sha256:..."
                    value={draft.runtime.container?.image ?? ""}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        runtime: {
                          backend: "container",
                          container: {
                            engine: draft.runtime.container?.engine ?? "docker",
                            image: event.target.value,
                            network: draft.runtime.container?.network ?? "none",
                          },
                        },
                      })
                    }
                  />
                </label>
                <label>
                  Container Network
                  <select
                    aria-label="Container Network"
                    value={draft.runtime.container?.network ?? "none"}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        runtime: {
                          backend: "container",
                          container: {
                            engine: draft.runtime.container?.engine ?? "docker",
                            image: draft.runtime.container?.image ?? "",
                            network: event.target.value as "none" | "bridge",
                          },
                        },
                      })
                    }
                  >
                    <option value="none">none（默认拒绝网络）</option>
                    <option value="bridge">bridge（仍需 Agent、Trust 和任务 Gate 全部授权 network）</option>
                  </select>
                </label>
              </>
            )}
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
