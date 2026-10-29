import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentInteraction, AgentRequest, AgentRun, AgentRunEvent } from "@jira/shared-ipc";
import type { IpcBridge } from "../bridge";
import { agentRunApi, agentRunDisplay, type AgentRunApi, type AgentRunCatalogEntry } from "../agent-run-api";
import { StatusBadge } from "./StatusBadge";

const completed = new Set(["completed", "failed", "cancelled", "interrupted"]);
const labels: Record<string, string> = { queued: "排队中", running: "运行中", needs_input: "等待输入",
  needs_permission: "等待权限", cancelling: "正在取消", completed: "已完成", failed: "失败",
  cancelled: "已取消", interrupted: "已中断" };
const jsonStyle = { whiteSpace: "pre-wrap" as const, overflowWrap: "anywhere" as const, maxHeight: 240, overflow: "auto" };
function message(error: unknown): string { return agentRunDisplay(error instanceof Error ? error.message : String(error)); }
function commandId(): string { return `gui-${crypto.randomUUID()}`; }

export function AgentRunPanel({ bridge }: { bridge: IpcBridge }): JSX.Element {
  const api = useMemo(() => agentRunApi(bridge), [bridge]);
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [interactions, setInteractions] = useState<AgentInteraction[]>([]);
  const [catalog, setCatalog] = useState<AgentRunCatalogEntry[]>([]);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<AgentRun>();
  const [events, setEvents] = useState<AgentRunEvent[]>([]);
  const [cursor, setCursor] = useState(0);
  const [moreEvents, setMoreEvents] = useState(false);
  const [artifact, setArtifact] = useState<unknown>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  const [requestText, setRequestText] = useState("");
  const generation = useRef(0);
  const startCommand = useRef<string>();
  const load = useCallback(async () => {
    const current = ++generation.current;
    try {
      const [nextRuns, nextInteractions, nextCatalog] = await Promise.all([api.list(), api.interactions(), api.catalog()]);
      if (current !== generation.current) return;
      if (!Array.isArray(nextRuns) || !Array.isArray(nextInteractions) || !Array.isArray(nextCatalog))
        throw new Error("Agent Run 服务不可用或版本不兼容");
      setRuns(nextRuns); setInteractions(nextInteractions); setCatalog(nextCatalog); setError("");
      if (selected) {
        const [next, history] = await Promise.all([api.get(selected), api.events(selected)]);
        if (current !== generation.current) return;
        setDetail(next); setEvents(history.events); setCursor(history.nextCursor);
        setMoreEvents(history.events.length === 100);
      }
    } catch (failure) { if (current === generation.current) setError(message(failure)); }
  }, [api, selected]);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  const perform = async (operation: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await operation(); await load(); } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  };
  const select = (id: string) => { setSelected(id); setDetail(undefined); setEvents([]); setCursor(0);
    setMoreEvents(false); setArtifact(undefined); };
  const openStart = () => {
    const entry = catalog[0];
    startCommand.current = commandId();
    setRequestText(JSON.stringify({ schemaVersion: 1, commandId: startCommand.current, goal: "",
      definition: { id: entry?.id ?? "", version: entry?.version ?? "" },
      profile: { id: "", revision: 1, configHash: "" }, inputSchemaVersion: 1, outputSchemaVersion: 1,
      input: {}, budget: { maxCalls: 8, maxDepth: 3, maxParallel: 1, timeoutMs: 600000 } }, null, 2));
    setStartOpen(true);
  };
  return <section className="card" aria-label="Agent 运行与待办" style={{ marginTop: 16 }}>
    <div className="card-heading-row">
      <h3>Agent 运行与待办</h3>
      <div>
        <button type="button" disabled={busy} onClick={() => void load()}>刷新运行</button>{" "}
        <button type="button" disabled={busy || catalog.length === 0} onClick={openStart}>发起 Agent 运行</button>
      </div>
    </div>
    <p className="muted">Agent 完成不代表工单完成；业务验证与写操作仍由原有门禁控制。中断运行不会自动重放，不支持的恢复或 steer 不提供按钮。</p>
    {error && <p className="error-message" role="alert">{error}</p>}
    <h4>待办输入与权限</h4>
    {interactions.length === 0 && <p className="muted">暂无待办</p>}
    {interactions.map(item => <Interaction key={`${item.id}:${item.revision}`} interaction={item} api={api}
      disabled={busy} perform={perform} />)}
    <h4>运行记录</h4>
    {runs.length === 0 ? <p className="muted">暂无 Agent 运行</p> : <div style={{ overflowX: "auto" }}><table style={{ width: "100%" }}>
      <thead><tr><th>Agent / 运行</th><th>状态</th><th>更新时间</th><th>操作</th></tr></thead>
      <tbody>{runs.map(run => <tr key={run.agentRunId}>
        <td>{agentRunDisplay(run.definition.id)}<br /><small className="muted">{agentRunDisplay(run.agentRunId)}</small></td>
        <td><StatusBadge text={labels[run.status] ?? run.status} tone={run.status === "completed" ? "green" :
          run.status === "failed" || run.status === "interrupted" ? "red" : "gray"} /></td>
        <td>{agentRunDisplay(run.updatedAt)}</td>
        <td><button type="button" disabled={busy} aria-pressed={selected === run.agentRunId} onClick={() => select(run.agentRunId)}>查看运行</button>{" "}
          {!completed.has(run.status) && <button type="button" disabled={busy || run.status === "cancelling"}
            onClick={() => void perform(() => api.cancel(run.agentRunId))}>取消运行</button>}</td>
      </tr>)}</tbody></table></div>}
    {detail && <section aria-label="Agent 运行详情">
      <h4>运行详情 · {agentRunDisplay(detail.agentRunId)}</h4>
      <p>状态：{labels[detail.status] ?? detail.status} · 修订：{detail.revision}</p>
      {detail.error && <p className="error-message">{agentRunDisplay(detail.error)}</p>}
      {detail.limitations?.map((text, index) => <p key={index} className="muted">{agentRunDisplay(text)}</p>)}
      <h4>结构化结果</h4><pre style={jsonStyle}>{agentRunDisplay(detail.result ?? "尚无结果")}</pre>
      <h4>能力执行回执</h4><pre style={jsonStyle}>{agentRunDisplay(detail.receipts ?? [])}</pre>
      <h4>持久事件</h4><pre style={jsonStyle}>{agentRunDisplay(events)}</pre>
      {moreEvents && <button type="button" disabled={busy} onClick={() => {
        setBusy(true);
        void api.events(detail.agentRunId, cursor).then(history => {
          setEvents(previous => [...previous, ...history.events]); setCursor(history.nextCursor);
          setMoreEvents(history.events.length === 100);
        }).catch(failure => setError(message(failure))).finally(() => setBusy(false));
      }}>读取更多事件</button>}
      <h4>产物</h4>
      {detail.artifacts.map(ref => <button type="button" key={ref.id} disabled={busy}
        onClick={() => void perform(async () => { setArtifact(await api.readArtifact(detail.agentRunId, ref.id)); })}>
        读取产物 {agentRunDisplay(ref.type)}
      </button>)}
      {artifact !== undefined && <pre style={jsonStyle}>{agentRunDisplay(artifact)}</pre>}
    </section>}
    {startOpen && <section aria-label="发起通用 Agent 运行">
      <h4>发起通用 Agent 运行</h4>
      <p className="muted">填写已授权的 Profile 标识、修订和 configHash；提交内容不能自行授予工具、写权限或人类身份。宿主绑定的旧业务适配器不能通过手工 JSON 调用。</p>
      <details><summary>已注册契约与输入 Schema</summary><pre style={jsonStyle}>{agentRunDisplay(catalog)}</pre></details>
      <label>Agent 请求 JSON<textarea aria-label="Agent 请求 JSON" rows={14} style={{ width: "100%" }}
        value={requestText} onChange={event => setRequestText(event.target.value)} /></label>
      <button type="button" disabled={busy} onClick={() => void perform(async () => {
        const request = JSON.parse(requestText) as AgentRequest;
        if (!request.profile?.id || !request.profile.configHash || !request.goal?.trim())
          throw new Error("请填写目标及完整的已授权 Profile 绑定");
        const accepted = await api.start(request); setStartOpen(false); select(accepted.agentRunId);
      })}>提交 Agent 请求</button>{" "}<button type="button" onClick={() => setStartOpen(false)}>收起请求</button>
    </section>}
  </section>;
}

function Interaction({ interaction, api, disabled, perform }: { interaction: AgentInteraction; api: AgentRunApi;
  disabled: boolean; perform(operation: () => Promise<unknown>): Promise<void> }): JSX.Element {
  const [text, setText] = useState("");
  const commands = useRef(new Map<string, string>());
  const permission = interaction.kind === "permission";
  const reply = (value: unknown) => {
    const key = JSON.stringify(value);
    if (!commands.current.has(key)) commands.current.set(key, commandId());
    return { commandId: commands.current.get(key)!, agentRunId: interaction.agentRunId,
      requestId: interaction.id, revision: interaction.revision, value };
  };
  return <section className="panel" aria-label={`${permission ? "权限待办" : "输入待办"} ${interaction.id}`}
    style={{ marginBottom: 8, overflowWrap: "anywhere", minWidth: 0 }}>
    <strong>{permission ? "权限决定" : "输入请求"} · {agentRunDisplay(interaction.prompt)}</strong>
    <p className="muted">运行 {agentRunDisplay(interaction.agentRunId)} · 修订 {interaction.revision} · 到期 {agentRunDisplay(interaction.expiresAt)}</p>
    {permission && <p className="muted">{interaction.humanOnly ? "此决定需要宿主验证的人类身份；界面不会自动授予该身份。" : "权限由服务端按当前身份复核。"} 普通输入不授予权限。</p>}
    <details><summary>回应 Schema{permission ? " / 意图绑定" : ""}</summary><pre style={jsonStyle}>
      {agentRunDisplay({ schema: interaction.schema, ...(permission ? { intentHash: interaction.intentHash } : {}) })}</pre></details>
    {permission ? <div>
      <button type="button" disabled={disabled} onClick={() => void perform(() => api.respondPermission(reply(true)))}>批准此权限</button>{" "}
      <button type="button" disabled={disabled} onClick={() => void perform(() => api.respondPermission(reply(false)))}>拒绝此权限</button>
    </div> : <div>
      <label>输入 JSON<textarea aria-label={`输入 JSON ${interaction.id}`} rows={3} value={text}
        style={{ width: "100%" }} onChange={event => setText(event.target.value)} /></label>
      <button type="button" disabled={disabled || !text.trim()} onClick={() => void perform(() =>
        api.provideInput(reply(JSON.parse(text))))}>提交输入</button>
    </div>}
  </section>;
}
