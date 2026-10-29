import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ApplicationSkillCapability,
  ApplicationSkillCatalogEntryDto,
  ApplicationSkillEnvironmentDto,
  ApplicationSkillPythonCheckDto,
  ApplicationSkillTrustGrantDto,
} from "@jira/shared-ipc";
import type { IpcBridge } from "../bridge";
import { applicationSkillActivationApi } from "../application-skill-activation-api";
import { applicationSkillRootApi } from "../application-skill-root-api";
import { applicationSkillRuntimeApi } from "../application-skill-runtime-api";
import { StatusBadge } from "./StatusBadge";
import { ApplicationSkillExecutionPanel } from "./ApplicationSkillExecutionPanel";

interface Props {
  bridge: IpcBridge;
}

interface SkillRuntimeDetails {
  trust?: ApplicationSkillTrustGrantDto;
  python?: ApplicationSkillPythonCheckDto;
  environment?: ApplicationSkillEnvironmentDto;
}

const CAPABILITY_ORDER: readonly ApplicationSkillCapability[] = [
  "python",
  "network",
  "secrets",
  "externalProcess",
];

function requestedCapabilities(
  entry: ApplicationSkillCatalogEntryDto,
): ApplicationSkillCapability[] {
  const requested = new Set<ApplicationSkillCapability>();
  for (const tool of entry.tools) {
    const defaultCapability =
      !tool.runtime || tool.runtime === "python" ? "python" : "externalProcess";
    for (const capability of tool.capabilities ?? [defaultCapability]) requested.add(capability);
  }
  return CAPABILITY_ORDER.filter((capability) => requested.has(capability));
}

function compatibilityTone(entry: ApplicationSkillCatalogEntryDto): "green" | "yellow" | "red" {
  if (entry.status === "ready" && entry.compatibility === "standard") return "green";
  if (entry.compatibility === "legacy") return "yellow";
  return "red";
}

function trustTone(
  status: ApplicationSkillTrustGrantDto["trustStatus"],
): "green" | "yellow" | "red" | "gray" {
  if (status === "active") return "green";
  if (status === "missing") return "gray";
  if (status === "invalid") return "yellow";
  return "red";
}

/** Catalog, user-confirmed Trust controls and execution through the shared host. */
export function ApplicationSkillCatalogPanel({ bridge }: Props): JSX.Element {
  const activation = useMemo(() => applicationSkillActivationApi(bridge), [bridge]);
  const roots = useMemo(() => applicationSkillRootApi(bridge), [bridge]);
  const runtime = useMemo(() => applicationSkillRuntimeApi(bridge), [bridge]);
  const [entries, setEntries] = useState<ApplicationSkillCatalogEntryDto[]>([]);
  const [details, setDetails] = useState<Record<string, SkillRuntimeDetails>>({});
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [revokeCandidate, setRevokeCandidate] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const catalog = await activation.list();
      if (!Array.isArray(catalog)) throw new Error("Skill 目录接口不可用或响应无效");
      setEntries(catalog);
      setError("");
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setLoaded(true);
    }
  }, [activation]);

  useEffect(() => {
    void load();
    return roots.onCatalogChanged(() => void load());
  }, [load, roots]);

  const updateDetails = useCallback((skillId: string, patch: SkillRuntimeDetails) => {
    setDetails((current) => ({
      ...current,
      [skillId]: { ...current[skillId], ...patch },
    }));
  }, []);

  const run = useCallback(async (key: string, operation: () => Promise<void>) => {
    setBusy(key);
    try {
      await operation();
      setError("");
    } catch (operationError) {
      setError(operationError instanceof Error ? operationError.message : String(operationError));
    } finally {
      setBusy(null);
    }
  }, []);

  const inspect = (entry: ApplicationSkillCatalogEntryDto): void => {
    const capabilities = requestedCapabilities(entry);
    void run(`${entry.id}:inspect`, async () => {
      const [trust, python] = await Promise.all([
        runtime.reviewTrust(entry.id, capabilities),
        runtime.checkPython(entry.id),
      ]);
      updateDetails(entry.id, { trust, python });
    });
  };

  const grant = (entry: ApplicationSkillCatalogEntryDto): void => {
    const capabilities = requestedCapabilities(entry);
    void run(`${entry.id}:grant`, async () => {
      const trust = await runtime.grantTrust(entry.id, capabilities);
      updateDetails(entry.id, { trust });
    });
  };

  const revoke = (entry: ApplicationSkillCatalogEntryDto): void => {
    void run(`${entry.id}:revoke`, async () => {
      const trust = await runtime.revokeTrust(entry.id);
      updateDetails(entry.id, { trust });
      setRevokeCandidate(null);
    });
  };

  const prepare = (entry: ApplicationSkillCatalogEntryDto): void => {
    void run(`${entry.id}:prepare`, async () => {
      const environment = await runtime.prepareEnvironment(entry.id);
      updateDetails(entry.id, { environment });
    });
  };

  return (
    <section aria-labelledby="application-skill-catalog-heading" style={{ marginBottom: 24 }}>
      <div className="page-toolbar">
        <div>
          <h2 id="application-skill-catalog-heading" style={{ margin: 0 }}>
            Discovered Application Skills
          </h2>
          <p className="muted" style={{ margin: "4px 0 0" }}>
            显示显式 Root 中的元数据、Trust 与环境状态；不会向界面暴露源路径、快照路径或脚本正文。
          </p>
        </div>
        <button type="button" onClick={() => void load()} disabled={busy !== null}>
          刷新发现结果
        </button>
      </div>

      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {loaded && entries.length === 0 && (
        <p className="muted">当前 Root 中没有可发现的 Application Skill</p>
      )}
      {entries.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", minWidth: 1120 }}>
            <thead>
              <tr>
                <th>Skill</th>
                <th>发现状态</th>
                <th>声明 Tool</th>
                <th>Trust & Permissions</th>
                <th>Runtime</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const detail = details[entry.id];
                const capabilities = requestedCapabilities(entry);
                const enabled = entry.status === "ready" && entry.compatibility === "standard";
                const isBusy = (operation: string): boolean => busy === `${entry.id}:${operation}`;
                return (
                  <tr key={entry.id}>
                    <td>
                      <strong>{entry.name}</strong>
                      <br />
                      <code>{entry.id}</code>
                      <br />
                      <small className="muted">{entry.description}</small>
                      <br />
                      <small className="muted">
                        {entry.rootScope} · priority {entry.rootPriority} · {entry.resources.files}{" "}
                        files
                      </small>
                    </td>
                    <td>
                      <StatusBadge text={entry.status} tone={compatibilityTone(entry)} />
                      <br />
                      <small>{entry.compatibility}</small>
                      {entry.reasons.map((reason) => (
                        <small key={reason} className="error-message" style={{ display: "block" }}>
                          {reason}
                        </small>
                      ))}
                    </td>
                    <td>
                      {entry.tools.length === 0 ? (
                        <span className="muted">只读</span>
                      ) : (
                        entry.tools.map((tool) => (
                          <div key={tool.name}>
                            <code>{tool.name}</code>
                            {tool.idempotent ? " · idempotent" : " · manual recovery"}
                          </div>
                        ))
                      )}
                      {capabilities.length > 0 && (
                        <small className="muted">{capabilities.join(", ")}</small>
                      )}
                    </td>
                    <td>
                      {detail?.trust ? (
                        <>
                          <StatusBadge
                            text={detail.trust.trustStatus}
                            tone={trustTone(detail.trust.trustStatus)}
                          />
                          <br />
                          <small>
                            {detail.trust.capabilities.join(", ") || "no executable capability"}
                          </small>
                          {detail.trust.invalidReasons.map((reason) => (
                            <small
                              key={reason}
                              className="error-message"
                              style={{ display: "block" }}
                            >
                              {reason}
                            </small>
                          ))}
                        </>
                      ) : (
                        <span className="muted">未检查</span>
                      )}
                    </td>
                    <td>
                      {detail?.python ? (
                        <>
                          <StatusBadge
                            text={
                              detail.python.executable
                                ? "Python ready"
                                : (detail.python.errorCode ?? "Python unavailable")
                            }
                            tone={detail.python.executable ? "green" : "red"}
                          />
                          {detail.python.version && (
                            <small style={{ display: "block" }}>{detail.python.version}</small>
                          )}
                        </>
                      ) : (
                        <span className="muted">未检查</span>
                      )}
                      {detail?.environment && (
                        <small style={{ display: "block" }}>
                          env: {detail.environment.state}
                          {detail.environment.cached ? " (cached)" : ""}
                        </small>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        onClick={() => inspect(entry)}
                        disabled={isBusy("inspect")}
                      >
                        {isBusy("inspect") ? "检查中…" : "检查 Trust / Python"}
                      </button>
                      {enabled && (
                        <>
                          <button
                            type="button"
                            onClick={() => grant(entry)}
                            disabled={isBusy("grant")}
                          >
                            {isBusy("grant") ? "授权中…" : "授予 Trust"}
                          </button>
                          <button
                            type="button"
                            onClick={() => prepare(entry)}
                            disabled={isBusy("prepare")}
                          >
                            {isBusy("prepare") ? "准备中…" : "准备环境"}
                          </button>
                          {revokeCandidate === entry.id ? (
                            <span>
                              <small>确认撤销？</small>
                              <button
                                type="button"
                                onClick={() => revoke(entry)}
                                disabled={isBusy("revoke")}
                              >
                                确认撤销
                              </button>
                              <button
                                type="button"
                                onClick={() => setRevokeCandidate(null)}
                                disabled={isBusy("revoke")}
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <button type="button" onClick={() => setRevokeCandidate(entry.id)}>
                              撤销 Trust
                            </button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <ApplicationSkillExecutionPanel bridge={bridge} entries={entries} onImported={load} />
    </section>
  );
}
