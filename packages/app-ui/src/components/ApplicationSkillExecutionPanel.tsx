import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApplicationSkillCatalogEntryDto,
  ApplicationSkillProviderListDto,
  ApplicationSkillRunDto,
  ApplicationSkillRunEventDto,
  ImportedApplicationSkillDto,
  SaveApplicationSkillProviderDto,
} from "@jira/shared-ipc";
import type { IpcBridge } from "../bridge";
import { applicationSkillExecutionApi } from "../application-skill-execution-api";
import { StatusBadge, type BadgeTone } from "./StatusBadge";

interface Props {
  bridge: IpcBridge;
  entries: ApplicationSkillCatalogEntryDto[];
  onImported: () => void | Promise<void>;
}

const POLL_MS = 2000;
const IDLE_POLL_MS = 10000;
const ACTIVE = new Set(["queued", "running"]);
const STATUS_TONES: Record<ApplicationSkillRunDto["status"], BadgeTone> = {
  queued: "gray",
  running: "blue",
  completed: "green",
  failed: "red",
  cancelled: "gray",
  interrupted: "yellow",
};

function message(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  return `${code ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}`;
}

const outputStyle = {
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  maxHeight: 240,
  overflow: "auto",
} as const;

export function ApplicationSkillExecutionPanel({
  bridge,
  entries,
  onImported,
}: Props): JSX.Element {
  const api = useMemo(() => applicationSkillExecutionApi(bridge), [bridge]);
  const [sourcePath, setSourcePath] = useState("");
  const [packageName, setPackageName] = useState("");
  const [imported, setImported] = useState<ImportedApplicationSkillDto | null>(null);
  const [environment, setEnvironment] = useState<{
    skillId: string;
    toolName: string;
    state: string;
  } | null>(null);
  const [skillId, setSkillId] = useState("");
  const [toolName, setToolName] = useState("");
  const [providerList, setProviderList] = useState<ApplicationSkillProviderListDto>({
    providers: [],
  });
  const [profileId, setProfileId] = useState("");
  const [providerFormOpen, setProviderFormOpen] = useState(false);
  const [providerDraft, setProviderDraft] = useState<SaveApplicationSkillProviderDto>({
    id: "",
    name: "",
    runtime: "codex-sdk",
    enabled: true,
  });
  const [providerSaved, setProviderSaved] = useState("");
  const [input, setInput] = useState("{}");
  const [runs, setRuns] = useState<ApplicationSkillRunDto[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<ApplicationSkillRunDto | null>(null);
  const [events, setEvents] = useState<{ id: string; items: ApplicationSkillRunEventDto[] }>({
    id: "",
    items: [],
  });
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const mounted = useRef(false);
  const mutating = useRef(false);
  const command = useRef<{ key: string; id: string } | null>(null);
  const download = useRef<AbortController | null>(null);
  const providerGeneration = useRef(0);
  const selectedEntry = entries.find((entry) => entry.id === skillId) ?? entries[0];
  const selectedTool =
    selectedEntry?.tools.find((tool) => tool.name === toolName) ?? selectedEntry?.tools[0];
  const selectedRun =
    detail?.id === selectedId ? detail : runs.find((run) => run.id === selectedId);
  const executable = selectedEntry?.status === "ready" && selectedEntry.compatibility !== "invalid";
  const toolExecutable = executable && selectedEntry?.compatibility === "standard" && selectedTool;
  const selectedProfile = providerList.providers.find(
    (provider) => provider.id === profileId && provider.enabled,
  );
  let parsedInput: unknown;
  let inputError = "";
  try {
    parsedInput = JSON.parse(input);
  } catch {
    inputError = "输入必须是有效 JSON";
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      download.current?.abort();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    const generation = ++providerGeneration.current;
    void api
      .listProviders()
      .then((list) => {
        if (disposed || generation !== providerGeneration.current) return;
        setProviderList(list);
        setProfileId((current) =>
          list.providers.some((provider) => provider.id === current && provider.enabled)
            ? current
            : "",
        );
      })
      .catch(() => {
        if (disposed || generation !== providerGeneration.current) return;
        // Older hosts have no provider catalog; default invocation remains available.
        setProviderList({ providers: [] });
        setProfileId("");
      });
    return () => {
      disposed = true;
    };
  }, [api, revision]);

  useEffect(() => {
    if (busy) {
      setRefreshing(false);
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cursor: number | undefined;
    let collected: ApplicationSkillRunEventDto[] = [];

    const refresh = async (): Promise<void> => {
      setRefreshing(true);
      try {
        const response = await api.listRuns();
        if (disposed) return;
        setRuns(response.runs);
        setLoaded(true);
        let active = response.runs.some((run) => ACTIVE.has(run.status));
        if (selectedId) {
          const run = await api.getRun(selectedId);
          if (disposed) return;
          const page = await api.runEvents(selectedId, cursor);
          if (disposed) return;
          setDetail(run);
          setRuns((current) => current.map((item) => (item.id === run.id ? run : item)));
          const unique = new Map(collected.map((event) => [event.sequence, event]));
          for (const event of page.events) unique.set(event.sequence, event);
          collected = [...unique.values()].sort((a, b) => a.sequence - b.sequence).slice(-200);
          if (collected.length) cursor = collected[collected.length - 1].sequence;
          setEvents({ id: selectedId, items: collected });
          active ||= ACTIVE.has(run.status);
        }
        setReadError("");
        timer = setTimeout(() => void poll(), active ? POLL_MS : IDLE_POLL_MS);
      } catch (readFailure) {
        if (!disposed) {
          setReadError(message(readFailure));
          setLoaded(true);
        }
        // Stop on errors, including unsupported channels; manual refresh retries safely.
      } finally {
        if (!disposed) setRefreshing(false);
      }
    };
    const poll = async (): Promise<void> => {
      if (disposed) return;
      if (document.hidden) {
        timer = setTimeout(() => void poll(), POLL_MS);
        return;
      }
      await refresh();
    };
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [api, busy, selectedId, revision]);

  const mutate = async (operation: string, action: () => Promise<void>): Promise<void> => {
    if (mutating.current) return;
    mutating.current = true;
    setBusy(operation);
    setError("");
    try {
      await action();
    } catch (failure) {
      if (mounted.current) setError(message(failure));
    } finally {
      mutating.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  const importDirectory = (): void => {
    if (!sourcePath.trim()) return;
    void mutate("import", async () => {
      setImported(null);
      const result = await api.import({
        path: sourcePath.trim(),
        ...(packageName.trim() ? { name: packageName.trim() } : {}),
      });
      if (!mounted.current) return;
      setImported(result);
      setSkillId(result.skillId);
      setToolName("");
      await onImported();
    });
  };

  const saveProvider = (): void => {
    const id = providerDraft.id.trim();
    const name = providerDraft.name.trim();
    if (!id || !name) {
      setError("Agent 后端 ID 和名称不能为空");
      return;
    }
    const endpoint = providerDraft.endpoint?.trim();
    const apiKey = providerDraft.apiKey?.trim();
    const model = providerDraft.model?.trim();
    let url: URL | undefined;
    if (endpoint) {
      try {
        url = new URL(endpoint);
      } catch {
        setError("Endpoint 必须是有效的 HTTP(S) URL");
        return;
      }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        setError("Endpoint 必须是无内嵌凭证的 HTTP(S) URL");
        return;
      }
    }
    if (!apiKey && (!url || !["localhost", "127.0.0.1"].includes(url.hostname))) {
      setError("未提供 API Key 时必须显式配置 loopback proxy endpoint");
      return;
    }
    void mutate("save-provider", async () => {
      setProviderSaved("");
      const saved = await api.saveProvider({
        id,
        name,
        runtime: providerDraft.runtime,
        enabled: providerDraft.enabled,
        ...(model ? { model } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(apiKey ? { apiKey } : {}),
      });
      if (!mounted.current) return;
      setProviderDraft((current) => ({ ...current, apiKey: "" }));
      setProviderSaved(`已保存 Agent 后端：${saved.name}`);
      ++providerGeneration.current;
      const list = await api.listProviders();
      if (!mounted.current) return;
      setProviderList(list);
      setProfileId(saved.enabled ? saved.id : "");
    });
  };

  const execute = (kind: "invoke" | "tool"): void => {
    if (!selectedEntry || !executable || inputError || (kind === "tool" && !toolExecutable)) return;
    const payload = { skillId: selectedEntry.id, input: parsedInput };
    const tool = selectedTool?.name ?? "";
    const invocationProfileId = kind === "invoke" ? selectedProfile?.id : undefined;
    const key = JSON.stringify([
      kind,
      payload.skillId,
      tool,
      parsedInput,
      invocationProfileId ?? null,
    ]);
    if (command.current?.key !== key) command.current = { key, id: crypto.randomUUID() };
    const commandId = command.current.id;
    void mutate(kind, async () => {
      const run =
        kind === "invoke"
          ? await api.invoke({
              ...payload,
              commandId,
              ...(invocationProfileId ? { profileId: invocationProfileId } : {}),
            })
          : await api.runTool({ ...payload, toolName: tool, commandId });
      if (!mounted.current) return;
      command.current = null;
      setRuns((current) => [run, ...current.filter((item) => item.id !== run.id)]);
      setSelectedId(run.id);
      setDetail(run);
    });
  };

  const cancel = (): void => {
    if (!selectedRun || !ACTIVE.has(selectedRun.status)) return;
    void mutate("cancel", async () => {
      const run = await api.cancelRun(selectedRun.id);
      if (!mounted.current) return;
      setDetail(run);
      setRuns((current) => current.map((item) => (item.id === run.id ? run : item)));
    });
  };

  const result = selectedRun?.result;
  const toolResults = result && "artifacts" in result ? [result] : (result?.toolRuns ?? []);

  const downloadArtifact = (handle: string): void => {
    if (!selectedRun) return;
    void mutate(`download:${handle}`, async () => {
      const controller = new AbortController();
      download.current = controller;
      const artifact = await api.downloadArtifact(selectedRun.id, handle, controller.signal);
      if (!mounted.current) return;
      const url = URL.createObjectURL(artifact.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = artifact.path.split("/").pop() || "artifact";
      try {
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    });
  };

  return (
    <section
      aria-labelledby="application-skill-execution-heading"
      style={{ marginTop: 24, minWidth: 0 }}
    >
      <div className="page-toolbar">
        <h3 id="application-skill-execution-heading" style={{ margin: 0 }}>
          Application Skill 执行
        </h3>
        <button
          type="button"
          aria-label="刷新运行"
          title="刷新运行"
          disabled={refreshing || busy !== null}
          onClick={() => setRevision((value) => value + 1)}
        >
          ↻
        </button>
        {refreshing && (
          <span className="muted" role="status">
            正在刷新运行…
          </span>
        )}
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          importDirectory();
        }}
        style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: 8, marginBottom: 16 }}
      >
        <label style={{ flex: "1 1 260px", minWidth: 0 }}>
          宿主 Skill 目录
          <input
            aria-label="宿主 Skill 目录"
            value={sourcePath}
            style={{ width: "100%" }}
            disabled={busy !== null}
            onChange={(event) => setSourcePath(event.target.value)}
          />
        </label>
        <label style={{ flex: "1 1 180px", minWidth: 0 }}>
          导入名称（可选）
          <input
            aria-label="导入名称"
            value={packageName}
            style={{ width: "100%" }}
            disabled={busy !== null}
            onChange={(event) => setPackageName(event.target.value)}
          />
        </label>
        <button type="submit" disabled={busy !== null || !sourcePath.trim()}>
          {busy === "import" ? "导入中…" : "导入完整 Skill"}
        </button>
      </form>
      {imported && (
        <div role="status" style={{ overflowWrap: "anywhere", marginBottom: 12 }}>
          已导入 {imported.name}：{imported.files} files · {imported.scripts} scripts ·{" "}
          {imported.tools} tools
          {imported.warnings.map((warning, index) => (
            <p className="muted" key={index}>
              {warning}
            </p>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}

      <details
        open={providerFormOpen}
        onToggle={(event) => setProviderFormOpen(event.currentTarget.open)}
        style={{ marginBottom: 16 }}
      >
        <summary
          aria-expanded={providerFormOpen}
          onClick={(event) => {
            event.preventDefault();
            setProviderFormOpen((current) => !current);
          }}
        >
          配置 Agent 后端
        </summary>
        {providerFormOpen && (
          <form
            aria-label="配置 Agent 后端"
            onSubmit={(event) => {
              event.preventDefault();
              saveProvider();
            }}
          >
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))",
                gap: 12,
                marginTop: 12,
              }}
            >
              <label>
                后端 ID
                <input
                  aria-label="后端 ID"
                  required
                  value={providerDraft.id}
                  disabled={busy !== null}
                  style={{ width: "100%" }}
                  onChange={(event) =>
                    setProviderDraft({ ...providerDraft, id: event.target.value })
                  }
                />
              </label>
              <label>
                后端名称
                <input
                  aria-label="后端名称"
                  required
                  value={providerDraft.name}
                  disabled={busy !== null}
                  style={{ width: "100%" }}
                  onChange={(event) =>
                    setProviderDraft({ ...providerDraft, name: event.target.value })
                  }
                />
              </label>
              <label>
                后端 Runtime
                <select
                  aria-label="后端 Runtime"
                  value={providerDraft.runtime}
                  disabled={busy !== null}
                  style={{ width: "100%" }}
                  onChange={(event) =>
                    setProviderDraft({
                      ...providerDraft,
                      runtime: event.target.value as SaveApplicationSkillProviderDto["runtime"],
                    })
                  }
                >
                  <option value="codex-sdk">Codex SDK</option>
                  <option value="claude-agent-sdk">Claude Agent SDK</option>
                </select>
              </label>
              <label>
                Model（可选）
                <input
                  aria-label="后端 Model"
                  value={providerDraft.model ?? ""}
                  disabled={busy !== null}
                  style={{ width: "100%" }}
                  onChange={(event) =>
                    setProviderDraft({ ...providerDraft, model: event.target.value })
                  }
                />
              </label>
              <label>
                Endpoint（可选）
                <input
                  aria-label="后端 Endpoint"
                  type="url"
                  value={providerDraft.endpoint ?? ""}
                  disabled={busy !== null}
                  style={{ width: "100%" }}
                  onChange={(event) =>
                    setProviderDraft({ ...providerDraft, endpoint: event.target.value })
                  }
                />
              </label>
              <label>
                API Key（可选）
                <input
                  aria-label="后端 API Key"
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  value={providerDraft.apiKey ?? ""}
                  disabled={busy !== null}
                  style={{ width: "100%" }}
                  onChange={(event) =>
                    setProviderDraft({ ...providerDraft, apiKey: event.target.value })
                  }
                />
              </label>
            </div>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 12,
                marginTop: 12,
              }}
            >
              <label>
                <input
                  aria-label="启用后端"
                  type="checkbox"
                  role="switch"
                  checked={providerDraft.enabled}
                  disabled={busy !== null}
                  onChange={(event) =>
                    setProviderDraft({ ...providerDraft, enabled: event.target.checked })
                  }
                />{" "}
                启用
              </label>
              <button
                type="submit"
                disabled={busy !== null || !providerDraft.id.trim() || !providerDraft.name.trim()}
              >
                {busy === "save-provider" ? "保存中…" : "保存 Agent 后端"}
              </button>
              {providerSaved && (
                <span role="status" style={{ overflowWrap: "anywhere" }}>
                  {providerSaved}
                </span>
              )}
            </div>
          </form>
        )}
      </details>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))",
          gap: 12,
        }}
      >
        <label>
          执行 Skill
          <select
            aria-label="执行 Skill"
            value={selectedEntry?.id ?? ""}
            disabled={busy !== null || !entries.length}
            style={{ width: "100%" }}
            onChange={(event) => {
              setSkillId(event.target.value);
              setToolName("");
            }}
          >
            {!entries.length && <option value="">暂无可用 Skill</option>}
            {entries.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name} ({entry.id}){entry.status !== "ready" ? ` · ${entry.status}` : ""}
              </option>
            ))}
          </select>
        </label>
        <label>
          Agent 后端
          <select
            aria-label="Agent 后端"
            value={selectedProfile?.id ?? ""}
            disabled={busy !== null}
            style={{ width: "100%" }}
            onChange={(event) => setProfileId(event.target.value)}
          >
            <option value="">默认Agent</option>
            {providerList.providers.map((provider) => (
              <option key={provider.id} value={provider.id} disabled={!provider.enabled}>
                {provider.name} · {provider.runtime}
                {provider.enabled ? "" : " · 已禁用"}
              </option>
            ))}
          </select>
        </label>
        <label>
          声明 Tool
          <select
            aria-label="声明 Tool"
            value={selectedTool?.name ?? ""}
            style={{ width: "100%" }}
            disabled={busy !== null || !selectedEntry?.tools.length}
            onChange={(event) => setToolName(event.target.value)}
          >
            {!selectedEntry?.tools.length && <option value="">未声明可执行 Tool</option>}
            {selectedEntry?.tools.map((tool) => (
              <option key={tool.name} value={tool.name}>
                {tool.name} · {tool.runtime ?? "python"}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!entries.length && <p className="muted">尚无可执行的 Application Skill</p>}
      {selectedEntry && !executable && (
        <p className="error-message">
          当前 Skill 不可用：{selectedEntry.reasons.join("；") || selectedEntry.status}
        </p>
      )}
      {selectedEntry && !selectedTool && <p className="muted">此 Skill 未声明脚本 Tool</p>}
      {selectedTool?.description && <p className="muted">{selectedTool.description}</p>}
      <label style={{ display: "block", marginTop: 12 }}>
        JSON 输入
        <textarea
          aria-label="JSON 输入"
          rows={5}
          value={input}
          disabled={busy !== null}
          aria-invalid={!!inputError}
          aria-describedby={inputError ? "application-skill-input-error" : undefined}
          style={{ width: "100%", resize: "vertical", fontFamily: "monospace" }}
          onChange={(event) => setInput(event.target.value)}
        />
      </label>
      {inputError && (
        <p id="application-skill-input-error" className="error-message" role="alert">
          {inputError}
        </p>
      )}
      {selectedTool?.inputSchema !== undefined && (
        <details style={{ marginTop: 8 }}>
          <summary>输入 Schema</summary>
          <pre style={outputStyle}>{JSON.stringify(selectedTool.inputSchema, null, 2)}</pre>
        </details>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "12px 0" }}>
        <button
          type="button"
          className="primary"
          disabled={busy !== null || !executable || !!inputError}
          onClick={() => execute("invoke")}
        >
          {busy === "invoke" ? "提交中…" : "指令调用"}
        </button>
        <button
          type="button"
          disabled={busy !== null || !toolExecutable || !!inputError}
          onClick={() => execute("tool")}
        >
          {busy === "tool" ? "提交中…" : "脚本执行"}
        </button>
        <button
          type="button"
          disabled={busy !== null || !toolExecutable}
          onClick={() => {
            if (!selectedEntry || !selectedTool) return;
            void mutate("prepare", async () => {
              const prepared = await api.prepareToolEnvironment(
                selectedEntry.id,
                selectedTool.name,
              );
              if (mounted.current)
                setEnvironment({
                  skillId: selectedEntry.id,
                  toolName: selectedTool.name,
                  state: prepared.state,
                });
            });
          }}
        >
          {busy === "prepare" ? "准备中…" : "准备 Tool 环境"}
        </button>
      </div>
      {environment &&
        environment.skillId === selectedEntry?.id &&
        environment.toolName === selectedTool?.name && (
          <p role="status">Tool 环境：{environment.state}</p>
        )}

      <h4>运行列表</h4>
      {readError && (
        <p role="alert" className="error-message">
          {readError}。自动刷新已停止。
        </p>
      )}
      {!loaded && !readError && <p className="muted">正在加载运行…</p>}
      {loaded && !readError && !runs.length && <p className="muted">暂无 Skill 运行记录</p>}
      {!!runs.length && (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", minWidth: 640 }}>
            <thead>
              <tr>
                <th>运行 ID</th>
                <th>Skill / Tool</th>
                <th>类型</th>
                <th>状态</th>
                <th>更新时间</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id} aria-selected={run.id === selectedId}>
                  <td>
                    <button
                      type="button"
                      aria-label={`查看运行 ${run.id}`}
                      aria-pressed={run.id === selectedId}
                      onClick={() => setSelectedId(run.id)}
                      disabled={busy !== null}
                    >
                      {run.id}
                    </button>
                  </td>
                  <td style={{ overflowWrap: "anywhere" }}>
                    {run.skillId}
                    {run.toolName && (
                      <>
                        <br />
                        <code>{run.toolName}</code>
                      </>
                    )}
                  </td>
                  <td>{run.kind === "tool" ? "脚本" : "指令"}</td>
                  <td>
                    <StatusBadge text={run.status} tone={STATUS_TONES[run.status]} />
                  </td>
                  <td>{run.updatedAt}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {selectedId && (
        <section
          aria-label="运行详情"
          style={{ marginTop: 16, overflowWrap: "anywhere", minWidth: 0 }}
        >
          <div className="page-toolbar">
            <h4 style={{ margin: 0 }}>运行详情 · {selectedId}</h4>
            <button
              type="button"
              onClick={cancel}
              disabled={busy !== null || !selectedRun || !ACTIVE.has(selectedRun.status)}
            >
              {busy === "cancel" ? "取消中…" : "取消运行"}
            </button>
          </div>
          {selectedRun && (
            <>
              <StatusBadge text={selectedRun.status} tone={STATUS_TONES[selectedRun.status]} />
              {selectedRun.error && (
                <p role="alert" className="error-message">
                  {selectedRun.error.code}: {selectedRun.error.message}
                </p>
              )}
              {result && (
                <>
                  <h4>结果</h4>
                  <pre style={outputStyle}>
                    {"response" in result
                      ? result.response
                      : JSON.stringify(result.result, null, 2)}
                  </pre>
                </>
              )}
              {toolResults.map((toolResult) => (
                <div key={toolResult.runId} style={{ minWidth: 0, marginTop: 12 }}>
                  {result && "response" in result && (
                    <>
                      <h4>Tool · {toolResult.toolName}</h4>
                      <pre style={outputStyle}>{JSON.stringify(toolResult.result, null, 2)}</pre>
                    </>
                  )}
                  <small className="muted">
                    {toolResult.backend} · {toolResult.durationMs} ms
                  </small>
                  <h4>产物</h4>
                  {!toolResult.artifacts.length ? (
                    <p className="muted">无产物</p>
                  ) : (
                    <ul>
                      {toolResult.artifacts.map((artifact) => (
                        <li key={artifact.handle}>
                          <strong>{artifact.path}</strong> · {artifact.bytes} bytes
                          <br />
                          <code>{artifact.handle}</code>
                          <button
                            type="button"
                            aria-label={`下载产物 ${artifact.path}`}
                            title={`下载产物 ${artifact.path}`}
                            disabled={busy !== null}
                            style={{ marginLeft: 8 }}
                            onClick={() => downloadArtifact(artifact.handle)}
                          >
                            {busy === `download:${artifact.handle}` ? "下载中…" : "↓"}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {(toolResult.stderr || toolResult.stderrTruncated) && (
                    <details>
                      <summary>脚本诊断{toolResult.stderrTruncated ? "（已截断）" : ""}</summary>
                      <pre style={outputStyle}>{toolResult.stderr}</pre>
                    </details>
                  )}
                </div>
              ))}
            </>
          )}
          <h4>运行事件</h4>
          {events.id === selectedId && events.items.length ? (
            <ol>
              {events.items.map((event) => (
                <li key={event.sequence}>
                  <small>{event.at}</small> · {event.type}
                  {event.message ? ` · ${event.message}` : ""}
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted">暂无运行事件</p>
          )}
        </section>
      )}
    </section>
  );
}
