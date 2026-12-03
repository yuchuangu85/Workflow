// 分析流程可视化页（UI 分册 §7）：流程管道（4 阶段 16 节点七态）+ 记录流 + 节点详情 + 审批弹窗。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { DEFAULT_REPORT_EXPORT_FORMAT } from "@jira/shared-ipc";
import type { JiraTaskAnalysisView, ReportExportFormat, TaskAutomationView } from "@jira/shared-ipc";
import type { IpcBridge, TaskRecordView, TaskTimelinePage } from "../bridge";
import { useTranslation } from "react-i18next";
import { appApi, reportApi, taskApi } from "../bridge";
import type { TaskView } from "../bridge";
import { StatusBadge } from "../components/StatusBadge";
import { DeliveryWorkflowPanel } from "../components/DeliveryWorkflowPanel";
import { RepairWorkflowPanel } from "../components/RepairWorkflowPanel";
import { TaskAiProgressStatus } from "../components/TaskAiProgressStatus";
import { WorkflowReceipts } from "../components/WorkflowReceipts";
import type { BadgeTone } from "../components/StatusBadge";
import { RichText } from "../components/RichText";
import { ReportPreviewDialog } from "../components/ReportPreviewDialog";
import { looksLikeHtml } from "../rich-text";
import { toolLoopStatusBadge } from "../task-status";

interface Props {
  bridge: IpcBridge;
  taskId: string;
  onBack: () => void;
  onConfigureSources?: () => void;
  onTicketContextChange?: (context: { taskId: string; ticketKey: string | undefined }) => void;
}

const STAGES: Array<{ title: string; nodes: string[] }> = [
  { title: "获取", nodes: ["N1 拉取工单", "N2 下载日志", "N3 日志分析"] },
  { title: "分析", nodes: ["N4 路由", "N5 源码定位", "N6 修复方案(G1)"] },
  {
    title: "修复",
    nodes: [
      "N7 进入修复",
      "N8 应用修复",
      "N9 修复完成",
      "N10 确认提交(G2)",
      "N11 提交",
      "N12 确认推送(G3)",
    ],
  },
  {
    title: "验证走单",
    nodes: ["N13 标记已解决", "N14 人工验证", "N15 走单确认(G4)", "N16 同步走单"],
  },
];

const ANALYSIS_STATUS_TONES: Record<JiraTaskAnalysisView["status"], BadgeTone> = {
  pending: "gray",
  running: "blue",
  completed: "green",
  blocked: "orange",
  interrupted: "red",
};

const ANALYSIS_GATES = new Set(["LOG_DOWNLOAD_DECISION", "LOG_DOWNLOAD_CONFIRMATION", "LOG_DOWNLOAD", "LOG_ANALYSIS"]);

type NodeState = "pending" | "running" | "done" | "waiting" | "failed" | "paused" | "aborted";

type RecordItem = TaskRecordView;

const NODE_TONES: Record<NodeState, string> = {
  pending: "gray",
  running: "blue",
  done: "green",
  waiting: "orange",
  failed: "red",
  paused: "yellow",
  aborted: "red",
};

const AUTOMATION_STATES: Record<TaskAutomationView["state"], BadgeTone> = {
  running: "blue",
  "waiting-human": "orange",
  "taken-over": "gray",
  expired: "yellow",
  completed: "green",
  failed: "red",
};

const AGENT_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/i;

const CODE_FIELD_NAMES = new Set([
  "code",
  "source",
  "sourcecode",
  "sourcecontent",
  "snippet",
  "diff",
  "diffpreview",
  "patch",
  "content",
  "htmlsource",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function recoveryState(output: Record<string, unknown>): "checking" | "manual_required" | null {
  const recovery = output.recovery;
  if (!isRecord(recovery)) return null;
  return recovery.state === "checking" || recovery.state === "manual_required"
    ? recovery.state
    : null;
}

function inspectorLabel(key: string): string {
  return key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^./, (char) => char.toUpperCase());
}

function isCodeField(path: string, value: string): boolean {
  const key = path.split(".").at(-1)?.toLowerCase() ?? "";
  if (CODE_FIELD_NAMES.has(key)) return true;
  return value.includes("\n") && /(?:trace|evidence|filechanges|message|output)/i.test(path);
}

function InspectorValue({ value, path, bridge }: { value: unknown; path: string; bridge: IpcBridge }): ReactNode {
  if (value === null || value === undefined || value === "") {
    return <span className="muted">—</span>;
  }
  if (typeof value === "string") {
    const fieldName = path.split(".").at(-1)?.toLowerCase() ?? "";
    if (fieldName === "descriptionmd" || fieldName === "description_md") {
      return <RichText value={value} format="markdown" emptyText="—" aria-label={inspectorLabel(path)} bridge={bridge} />;
    }
    if (looksLikeHtml(value)) {
      return <RichText value={value} emptyText="—" aria-label={inspectorLabel(path)} bridge={bridge} />;
    }
    if (isCodeField(path, value)) {
      return (
        <pre className="inspector-code" data-language={path.split(".").at(-1) ?? "text"}>
          <code>{value}</code>
        </pre>
      );
    }
    return <span className="inspector-text">{value}</span>;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return <span className="inspector-text">{String(value)}</span>;
  }
  if (Array.isArray(value)) {
    return (
      <div className="inspector-list">
        {value.length === 0 ? (
          <span className="muted">—</span>
        ) : (
          value.map((item, index) => (
            <div className="inspector-list-item" key={`${path}.${index}`}>
              <InspectorValue value={item} path={`${path}.${index}`} bridge={bridge} />
            </div>
          ))
        )}
      </div>
    );
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    return (
      <div className="inspector-fields">
        {entries.length === 0 ? (
          <span className="muted">—</span>
        ) : (
          entries.map(([key, child]) => (
            <div className="inspector-field" key={`${path}.${key}`}>
              <div className="inspector-field-label">{inspectorLabel(key)}</div>
              <div className="inspector-field-value">
                <InspectorValue value={child} path={`${path}.${key}`} bridge={bridge} />
              </div>
            </div>
          ))
        )}
      </div>
    );
  }
  return <span className="inspector-text">{String(value)}</span>;
}

function LogAgentFeedback({ output, logLocation, bridge }: Pick<TaskView, "output" | "logLocation"> & { bridge: IpcBridge }): JSX.Element | null {
  const { t } = useTranslation();
  const [openError, setOpenError] = useState("");
  useEffect(() => { setOpenError(""); }, [logLocation?.directory]);
  const candidate = output.logAgent;
  const status = isRecord(candidate) && candidate.agentId === "log-download-agent" ? candidate.status : undefined;
  const agent = isRecord(candidate) && (
    status === "running" ||
    status === "downloading" ||
    status === "completed" ||
    status === "manual_required" ||
    status === "cancelled"
  ) ? candidate : null;
  if (!agent && !logLocation) return null;
  const tone = status === "cancelled" ? "gray" : status === "completed" ? "green" : status === "manual_required" ? "orange" : "blue";

  const openLogFolder = async (): Promise<void> => {
    if (!logLocation || logLocation.temporary || !logLocation.directory.trim()) return;
    setOpenError("");
    try {
      await appApi(bridge).openPath(logLocation.directory);
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="flow-log-agent" role="status" aria-label={t(agent ? "flow.logAgent.title" : "flow.logAgent.path")}>
      {agent && <>
        <strong>{t("flow.logAgent.title")}</strong>
        <StatusBadge text={t(`flow.logAgent.status.${status}`)} tone={tone} />
        {agent.skill === "jira-log-downloader" && <span>{t("flow.logAgent.skill", { skill: agent.skill })}</span>}
        {typeof agent.stage === "string" && agent.stage && <span>{t("flow.logAgent.stage", { stage: agent.stage })}</span>}
        {(["filesCompleted", "totalFiles", "bytesDownloaded", "totalBytes"] as const).map((field) => {
          const value = agent[field];
          return typeof value === "number" && Number.isFinite(value) && value >= 0 ? (
            <span key={field}>{t(`flow.logAgent.${field}`, { value })}</span>
          ) : null;
        })}
        {typeof agent.attachmentCount === "number" && Number.isSafeInteger(agent.attachmentCount) && agent.attachmentCount >= 0 && (
          <span>{t("flow.logAgent.attachmentCount", { count: agent.attachmentCount })}</span>
        )}
        {typeof agent.reason === "string" && agent.reason && (
          <p className="flow-log-agent-reason">{t("flow.logAgent.reason", { reason: agent.reason })}</p>
        )}
      </>}
      {logLocation && (
        <div className="flow-log-agent-location">
          <strong>{t("flow.logAgent.path")}</strong>
          <code>{logLocation.directory}</code>
          {logLocation.temporary && <span className="muted">{t("flow.logAgent.temporary")}</span>}
          {logLocation.temporary === false && logLocation.directory.trim() && (
            <button type="button" onClick={() => { void openLogFolder(); }}>{t("flow.logAgent.openFolder")}</button>
          )}
        </div>
      )}
      {openError && <p role="alert">{t("flow.logAgent.openFolderError", { error: openError })}</p>}
      {logLocation === null && status === "completed" && output.logDownloadMode === "automatic" && output.logDownloadStorage !== "configured" && (
        <p className="flow-log-agent-reason muted">{t("flow.logAgent.cleaned")}</p>
      )}
    </section>
  );
}

export function FlowPage({
  bridge,
  taskId,
  onBack,
  onConfigureSources,
  onTicketContextChange,
}: Props): JSX.Element {
  const { t } = useTranslation();
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const app = useMemo(() => appApi(bridge), [bridge]);
  const reports = reportApi(bridge);
  const [view, setView] = useState<TaskView | null>(null);
  const [records, setRecords] = useState<RecordItem[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [source, setSource] = useState("全部");
  const [showReportPreview, setShowReportPreview] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [exportFormat, setExportFormat] = useState<ReportExportFormat | null>(null);
  const exportConfigRequest = useRef(0);
  const [exportName, setExportName] = useState("");
  const [exportResult, setExportResult] = useState("");
  const [exportedReportPath, setExportedReportPath] = useState("");
  const [copied, setCopied] = useState(false);
  const [takingOver, setTakingOver] = useState(false);
  const takeoverPending = useRef(false);
  /** Highest durable audit_event.id already merged into the record stream. */
  const timelineCursor = useRef(0);
  const snapshotVersion = useRef(0);

  const mergeTimelineRecords = useCallback((items: readonly RecordItem[]): void => {
    if (items.length === 0) return;
    timelineCursor.current = Math.max(timelineCursor.current, ...items.map((item) => item.id));
    setRecords((previous) => {
      const merged = new Map<number, RecordItem>();
      for (const item of previous) merged.set(item.id, item);
      for (const item of items) merged.set(item.id, item);
      return [...merged.values()].sort((a, b) => a.id - b.id).slice(-200);
    });
  }, []);

  const readTimeline = useCallback(
    async (afterId?: number): Promise<{ items: RecordItem[]; cursor: number }> => {
      const items: RecordItem[] = [];
      let cursor = afterId;
      let highWatermark = afterId ?? 0;
      // Each page has a durable high-watermark. Drain it before returning so a busy task cannot
      // lose records merely because more than one IPC page arrived during initial rendering.
      for (let pages = 0; pages < 50; pages += 1) {
        const page: TaskTimelinePage = await tasks.timeline(
          taskId,
          cursor === undefined ? undefined : { afterId: cursor },
        );
        items.push(...page.items);
        highWatermark = Math.max(highWatermark, page.highWatermark);
        if (page.nextCursor <= (cursor ?? -1) || page.nextCursor >= highWatermark) {
          return { items, cursor: Math.max(cursor ?? 0, page.nextCursor, highWatermark) };
        }
        cursor = page.nextCursor;
      }
      throw new Error("任务时间线分页未在允许次数内收敛");
    },
    [tasks, taskId],
  );

  const refresh = useCallback(async (strict = false) => {
    const version = ++snapshotVersion.current;
    try {
      const [v, replay] = await Promise.all([tasks.get(taskId), readTimeline(timelineCursor.current)]);
      if (version !== snapshotVersion.current) {
        if (strict) throw new Error(t("flow.delivery.refreshSuperseded"));
        return;
      }
      setView(v);
      mergeTimelineRecords(replay.items);
      timelineCursor.current = Math.max(timelineCursor.current, replay.cursor);
      setError("");
    } catch (err) {
      if (version === snapshotVersion.current) setError(err instanceof Error ? err.message : String(err));
      if (strict) throw err;
    }
  }, [tasks, taskId, readTimeline, mergeTimelineRecords, t]);

  /**
   * Subscribe before reading the initial high-watermark. Events that land while either initial
   * page is in flight are buffered, then durable page/replay rows are merged by audit id.
   */
  useEffect(() => {
    let active = true;
    let initialized = false;
    const version = ++snapshotVersion.current;
    const buffered = new Map<number, RecordItem>();
    const acceptTimeline = (payload: unknown): void => {
      const event = payload as { taskId?: unknown; record?: unknown };
      if (event.taskId !== taskId) return;
      const record = event.record as RecordItem | undefined;
      if (!record || !Number.isInteger(record.id) || typeof record.text !== "string") return;
      if (initialized) mergeTimelineRecords([record]);
      else buffered.set(record.id, record);
    };
    const offTimeline = bridge.on("task.timeline", acceptTimeline);

    void (async () => {
      try {
        const [v, initial] = await Promise.all([tasks.get(taskId), readTimeline()]);
        const replay = await readTimeline(initial.cursor);
        if (!active) return;
        if (version === snapshotVersion.current) setView(v);
        mergeTimelineRecords([...initial.items, ...buffered.values(), ...replay.items]);
        timelineCursor.current = Math.max(timelineCursor.current, initial.cursor, replay.cursor);
        initialized = true;
        setError("");
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      active = false;
      snapshotVersion.current++;
      offTimeline();
    };
  }, [bridge, taskId, tasks, readTimeline, mergeTimelineRecords]);

  // 控制类操作既走事件推送，也在成功后主动回放 durable timeline，避免事件延迟让点击看似无效。
  const runTaskAction = useCallback(
    async (action: () => Promise<unknown>): Promise<void> => {
      setError("");
      try {
        await action();
        await refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [refresh],
  );

  // 状态/节点/审批事件只刷新 TaskView；记录流的唯一权威来源是带 audit id 的 task.timeline。
  useEffect(() => {
    const refreshIfCurrent = (payload: unknown): void => {
      if ((payload as { taskId?: unknown }).taskId === taskId) void refresh();
    };
    const offs = [
      bridge.on("task.state_changed", refreshIfCurrent),
      bridge.on("task.node", refreshIfCurrent),
      bridge.on("task.waiting_human", refreshIfCurrent),
    ];
    return () => offs.forEach((off) => off());
  }, [bridge, taskId, refresh]);

  // Attached desktop hosts currently proxy RPC but do not relay the owner's events.
  // Keep push delivery primary; only that explicit transport mode needs snapshot recovery.
  const repair = view?.output.repairWorkflow;
  const repairStatus = repair?.status;
  useEffect(() => {
    const repairActive = repairStatus === "planning" || repairStatus === "applying";
    if (!repairActive && (!view?.live || ["DONE", "FAILED"].includes(view.phase) || view.status === "ABORTED")) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const recover = async (): Promise<void> => {
      if (!active) return;
      await refresh();
      if (active) timer = setTimeout(() => void recover(), 2000);
    };
    void bridge.invoke("protocol.version", {}).then((result) => {
      if (active && result.ok && (result.data as { eventMode?: string })?.eventMode === "snapshot") {
        timer = setTimeout(() => void recover(), 2000);
      }
    }).catch(() => undefined);
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [bridge, refresh, repairStatus, view?.live, view?.phase, view?.status]);

  const ticketKey = view?.taskId === taskId ? view.ticketKey : undefined;
  useEffect(() => {
    onTicketContextChange?.({ taskId, ticketKey });
  }, [onTicketContextChange, taskId, ticketKey]);

  if (!view) {
    return (
      <section className="page">
        <button onClick={onBack}>← {t("回列表")}</button>
        {error ? (
          <p className="error-message">{error}</p>
        ) : (
          <p className="muted">{t("加载任务中…")}</p>
        )}
      </section>
    );
  }

  const isQueued = view.queueState === "QUEUED";
  const analysis = view.output.analysisWorkflow;
  const logAnalysis = analysis?.result ?? view.output.logAnalysisResult;
  const analysisTerminal = analysis?.status === "completed" || analysis?.status === "blocked" || analysis?.status === "interrupted";
  const logProgress = view.output.logAnalysisProgress;
  const repairProgress = view.output.repairProgress;
  const pending = view.pending && (!analysis || ANALYSIS_GATES.has(view.pending.gate))
    ? view.pending
    : null;
  const nodeState = (node: string): NodeState => {
    const idx = STAGES.flatMap((s) => s.nodes).indexOf(node);
    if (view.status === "ABORTED" && idx === view.nodeIndex) return "aborted";
    if (view.phase === "FAILED" && idx === view.nodeIndex) return "failed";
    if (view.status === "PAUSED" && idx === view.nodeIndex) return "paused";
    if (analysis?.status === "interrupted" && idx === view.nodeIndex) return "aborted";
    if (analysis?.status === "blocked" && idx === view.nodeIndex) return "failed";
    if (pending && idx === view.nodeIndex) return "waiting";
    if (idx < view.nodeIndex || (analysis ? analysis.status === "completed" : view.phase === "DONE")) return "done";
    // 队列尚未领取执行槽位时，当前节点不能误标为 running。
    if (isQueued && idx === view.nodeIndex) return "pending";
    if (idx === view.nodeIndex) return "running";
    return "pending";
  };

  const filtered = source === "全部" ? records : records.filter((r) => r.actor === source);
  const flowStatusLabel = view.status === "ABORTED" ? "中止" : isQueued ? t("排队中") : view.phase;
  const flowStatusTone =
    isQueued ? "purple" : view.phase === "FAILED" || view.status === "ABORTED" ? "red" : view.status === "PAUSED" ? "yellow" : "blue";
  const taskFinished = analysisTerminal || view.phase === "DONE" || view.phase === "FAILED" || view.status === "ABORTED";
  const automation = analysis ? undefined : view.output.automation;
  const policy = automation?.policy;
  const taskRecoveryState = recoveryState(view.output);
  const toolLoopStatus = analysis ? null : toolLoopStatusBadge(view.output);
  const recoveryActionsBlocked = taskRecoveryState !== null;
  const canContinue =
    view.live &&
    !taskFinished &&
    !view.pending &&
    !recoveryActionsBlocked &&
    view.status === "PAUSED";
  const savedPendingTitle =
    view.pending &&
    typeof view.pending.payload === "object" &&
    view.pending.payload !== null &&
    !Array.isArray(view.pending.payload) &&
    typeof (view.pending.payload as { title?: unknown }).title === "string"
      ? String((view.pending.payload as { title: string }).title)
      : view.pending?.gate;

  const takeOver = async (): Promise<void> => {
    if (takeoverPending.current) return;
    takeoverPending.current = true;
    setTakingOver(true);
    try {
      await runTaskAction(() => tasks.takeOver(taskId));
    } finally {
      takeoverPending.current = false;
      setTakingOver(false);
    }
  };

  const openExport = async (ticketKey: string): Promise<void> => {
    const request = ++exportConfigRequest.current;
    setShowExport(true);
    setExportResult("");
    setExportedReportPath("");
    setExportFormat(null);
    setExportName("");

    const format = await reports.getConfig().then(({ format }) => format, () => DEFAULT_REPORT_EXPORT_FORMAT);
    if (request !== exportConfigRequest.current) return;
    setExportFormat(format);
    setExportName(ticketKey + "-analysis-report." + format);
  };

  const selectExportFormat = (ticketKey: string, format: ReportExportFormat): void => {
    // An explicit override wins even if the saved default is still being read.
    ++exportConfigRequest.current;
    setExportFormat(format);
    setExportName(ticketKey + "-analysis-report." + format);
  };

  const closeExport = (): void => {
    ++exportConfigRequest.current;
    setShowExport(false);
  };

  const doExport = async (): Promise<void> => {
    if (!exportFormat) return;
    try {
      const res = await reports.export({
        taskId,
        format: exportFormat,
        fileName: exportName.trim() || undefined,
      });
      setExportResult("已导出: " + res.path);
      setExportedReportPath(res.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      closeExport();
    }
  };

  const openExportedReport = async (reveal = false): Promise<void> => {
    if (!exportedReportPath) return;
    try {
      await app.openPath(exportedReportPath, reveal);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const copySummary = async (): Promise<void> => {
    const commit = view.output.commit as Record<string, unknown> | undefined;
    const walkOrder = view.output.walkOrder as Record<string, unknown> | undefined;
    const route = view.output.route as Record<string, unknown> | undefined;
    const validation = view.output.validation as Record<string, unknown> | undefined;
    const agents = Array.isArray(route?.agents)
      ? route.agents.filter((agent): agent is string => typeof agent === "string")
      : [];
    const validationConclusion =
      validation?.passed === true
        ? "通过"
        : validation?.passed === false
          ? "未通过"
          : "未记录";
    const text = [
      "【复盘报告】" + view.ticketKey,
      "Agent: " + (agents.join(", ") || "—"),
      "最终 commit: " + String(commit?.hash ?? "—") + "（" + String(commit?.branch ?? "") + "）",
      "Jira 新状态: " + String(walkOrder?.status ?? "—"),
      "验证结论: " + validationConclusion,
    ].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setError("复制失败：浏览器未授权剪贴板");
    }
  };

  return (
    <section className="page">
      <div className="page-toolbar">
        <button onClick={onBack}>← {t("回列表")}</button>
        <h2 style={{ margin: 0 }}>
          {view.ticketKey} {t("分析流程")}
        </h2>
        {(!analysis || isQueued || view.status === "PAUSED" || view.status === "ABORTED") && (
          <StatusBadge text={flowStatusLabel} tone={flowStatusTone} />
        )}
        {toolLoopStatus && <StatusBadge text={toolLoopStatus.label} tone={toolLoopStatus.tone} />}
        {view.lastError && view.status !== "ABORTED" && (
          <span className="error-message">{view.lastError}</span>
        )}
        <span className="toolbar-spacer">
          {view.live && (!analysis || !taskFinished) && view.status === "RUNNING" && (
            <button onClick={() => void runTaskAction(() => tasks.pause(taskId))}>
              ⏸ {t("暂停")}
            </button>
          )}
          {canContinue && (
            <button onClick={() => void runTaskAction(() => tasks.resume(taskId))}>
              ▶ {t("继续执行")}
            </button>
          )}
          {view.live && (!analysis || !taskFinished) && view.status !== "ABORTED" && (
            <button onClick={() => void runTaskAction(() => tasks.abort(taskId))}>
              ⏹ {t("中止")}
            </button>
          )}
          {!analysis && view.live &&
            !recoveryActionsBlocked &&
            (view.phase === "FAILED" || view.status === "ABORTED") && (
              <button onClick={() => void runTaskAction(() => tasks.retry(taskId))}>
                {t("重试")}
              </button>
            )}
          <button onClick={() => setShowReportPreview(true)}>{t("flow.report.view")}</button>
          <button
            onClick={() => void openExport(view.ticketKey)}
          >
            ⤓ 导出报告
          </button>
        </span>
      </div>
      {error && <p className="error-message">{error}</p>}
      {analysis && (
        <section className="task-automation" aria-label={t("execution.analysisOnly")}>
          <div className="task-automation-heading" role="status">
            <strong>{t("execution.analysisOnly")}</strong>
            <StatusBadge text={t(`flow.analysis.status.${analysis.status}`)} tone={ANALYSIS_STATUS_TONES[analysis.status]} />
            {!logProgress && analysis.stage && <span>{t("flow.analysis.stage")}: {analysis.stage}</span>}
            {pending && !analysisTerminal && <span>{t("execution.gate")}: {pending.gate}</span>}
          </div>
          {logProgress && <TaskAiProgressStatus progress={logProgress} />}
          {analysis.reason && <p>{analysis.reason}</p>}
          {analysis.result && (
            <>
              <StatusBadge text={t(`flow.analysis.result.${analysis.result.mode}`)} tone="gray" />
              {analysis.result.summary && <p>{analysis.result.summary}</p>}
              {analysis.result.categories.length > 0 && <p>{t("flow.analysis.categories", { categories: analysis.result.categories.join(", ") })}</p>}
              <p>{t("flow.analysis.evidence", { count: new Set(analysis.result.evidence.map(file => file.fileName)).size })}</p>
            </>
          )}
        </section>
      )}
      {!analysis && logProgress && (
        <section className="task-automation" aria-label={t("flow.activity.logTitle")}>
          <strong>{t("flow.activity.logTitle")}</strong>
          <TaskAiProgressStatus progress={logProgress} />
        </section>
      )}
      {!analysis && repairProgress && (
        <section className="task-automation" aria-label={t("flow.activity.repairTitle")}>
          <strong>{t("flow.activity.repairTitle")}</strong>
          <TaskAiProgressStatus progress={((view.nodeIndex >= 4 && view.nodeIndex <= 8) || repairProgress.stage === "validatePatch") && (view.phase === "FAILED" || view.status === "ABORTED")
            ? { stage: view.phase === "FAILED" ? "failed" : "interrupted", previousStage: repairProgress.stage }
            : repairProgress} />
        </section>
      )}
      {logAnalysis && (!analysis || logAnalysis.evidence.some(ref => ref.line !== undefined)) && (
        <section className="task-automation" aria-label={t("flow.analysis.logFindings")}>
          <div className="task-automation-heading"><strong>{t("flow.analysis.logFindings")}</strong></div>
          {!analysis && <p>{logAnalysis.summary}</p>}
          {logAnalysis.evidence.some(ref => ref.line !== undefined) && (
            <ul>
              {logAnalysis.evidence.filter(ref => ref.line !== undefined).map((ref, index) => (
                <li key={`${ref.id}-${index}`} style={{ overflowWrap: "anywhere" }}>
                  <code>{ref.fileName}:{ref.line}</code>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {view.taskId === taskId && analysis?.status === "completed" && (
        <RepairWorkflowPanel
          key={taskId}
          bridge={bridge}
          taskId={taskId}
          workflow={view.output.repairWorkflow}
          onRefresh={refresh}
        />
      )}
      {view.taskId === taskId && analysis?.status === "completed" && repair?.status === "verified" && repair.plan && (
        <DeliveryWorkflowPanel
          key={JSON.stringify([taskId, repair.plan.id])}
          bridge={bridge}
          taskId={taskId}
          planId={repair.plan.id}
          workflow={view.output.deliveryWorkflow}
          onRefresh={() => refresh(true)}
        />
      )}
      <WorkflowReceipts bridge={bridge} taskId={taskId} />
      {!analysis && <section className="task-automation" aria-label={t("execution.mode")}>
        <div className="task-automation-heading">
          <strong>{t("execution.mode")}</strong>
          <StatusBadge text={t(automation?.mode === "automatic" ? "execution.automatic" : "execution.manual")} tone={automation?.mode === "automatic" ? "blue" : "gray"} />
          {automation && <StatusBadge text={t(`execution.state.${automation.state}`)} tone={AUTOMATION_STATES[automation.state]} />}
          {view.pending && <span>{t("execution.gate")}: {view.pending.gate}</span>}
          {view.live && !taskFinished && !recoveryActionsBlocked && automation?.mode === "automatic" &&
            (automation.state === "running" || automation.state === "waiting-human") && (
            <button disabled={takingOver} onClick={() => void takeOver()}>
              {t(takingOver ? "execution.takingOver" : "execution.takeOver")}
            </button>
          )}
        </div>
        {automation?.expiresAt && <p>{t("execution.expiresAt")}: <time dateTime={automation.expiresAt}>{automation.expiresAt}</time></p>}
        {automation?.reason && <p role="status">{t("execution.handoffReason")}: {automation.reason}</p>}
        {policy && <dl className="task-automation-policy">
          <dt>{t("execution.repository")}</dt><dd>{policy.repositoryId}</dd>
          <dt>{t("execution.branch")}</dt><dd><code>{policy.branch}</code></dd>
          <dt>{t("execution.scope")}</dt><dd>{policy.allowedPaths.map((path) => <code className="task-automation-path" key={path}>{path}</code>)}</dd>
          <dt>{t("execution.logMode")}</dt><dd>{t(policy.logMode === "download" ? "execution.download" : "execution.skip")}</dd>
          <dt>{t("execution.confidence")}</dt><dd>{policy.minConfidence}</dd>
          <dt>{t("execution.duration")}</dt><dd>{policy.maxDurationMinutes}</dd>
          <dt>{t("execution.allowCommit")}</dt><dd>{t(policy.allowCommit ? "execution.granted" : "execution.notGranted")}</dd>
          <dt>{t("execution.allowPush")}</dt><dd>{t(policy.allowPush ? "execution.granted" : "execution.notGranted")}{policy.allowPush && policy.remoteUrl ? ` (${policy.remoteUrl})` : ""}</dd>
          <dt>{t("execution.allowJira")}</dt><dd>{policy.jira ? <>
            {t("execution.transitionId")}: {policy.jira.transitionId}
            {policy.jira.resolution && <div>{t("execution.resolution")}: {policy.jira.resolution}</div>}
            {policy.jira.comment && <div>{t("execution.comment")}: {policy.jira.comment}</div>}
            {policy.jira.fixVersions?.length ? <div>{t("execution.fixVersions")}: {policy.jira.fixVersions.join(", ")}</div> : null}
          </> : t("execution.notGranted")}</dd>
        </dl>}
      </section>}
      <LogAgentFeedback output={view.output} logLocation={view.logLocation} bridge={bridge} />
      {taskRecoveryState === "checking" && (
        <p role="status" className="muted">
          正在核对任务恢复状态，暂不可继续或审批
        </p>
      )}
      {taskRecoveryState === "manual_required" && (
        <p role="alert" className="error-message">
          需人工核对后新建任务
        </p>
      )}

      {/* 流程管道：4 阶段 16 节点 */}
      <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
        {(analysis ? STAGES.slice(0, 1) : STAGES).map((stage) => (
          <div
            key={stage.title}
            className="card stage-card"
            style={{
              flex: 1,
              minWidth: 200,
              border: "1px solid #e0e0e0",
              borderRadius: 6,
              padding: 8,
            }}
          >
            <strong>{stage.title}</strong>
            <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
              {stage.nodes.map((n) => {
                const st = nodeState(n);
                return (
                  <button
                    key={n}
                    className={`flow-node${selected === n ? " selected" : ""}`}
                    onClick={() => setSelected(n)}
                    style={{
                      textAlign: "left",
                      cursor: "pointer",
                      border: "1px solid #ddd",
                      borderRadius: 4,
                      padding: "4px 6px",
                    }}
                  >
                    <StatusBadge
                      text={st}
                      tone={
                        NODE_TONES[st] as "gray" | "blue" | "green" | "orange" | "red" | "yellow"
                      }
                    />{" "}
                    {n}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* 任务门禁嵌入流程页：不使用遮罩弹窗，节点/记录/证据始终可查看。 */}
      {pending && view.live && !analysisTerminal && !recoveryActionsBlocked && (
        <FlowConfirmationCard
          key={pending.approvalId}
          bridge={bridge}
          taskId={taskId}
          pending={pending}
          analysisOnly={Boolean(analysis)}
          onDone={() => void refresh()}
          onConfigureSources={onConfigureSources}
        />
      )}
      {pending && !view.live && !analysisTerminal && (
        <div className="card" role="status" style={{ marginBottom: 16 }}>
          <strong>
            已保存的审批状态：{savedPendingTitle}（{pending.gate}）
          </strong>
          <p className="muted">任务主进程已重启；当前仅展示已保存的流程检查点，不能继续处理。</p>
        </div>
      )}

      <div className="split-grid flow-split-grid">
        {/* 记录流（实时）+ 状态时间线 */}
        <div className="card flow-records-panel">
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
            <strong>记录流</strong>
            <select
              value={source}
              onChange={(e) => setSource(e.target.value)}
              aria-label="记录来源"
            >
              <option>全部</option>
              <option>system</option>
              <option>human</option>
            </select>
          </div>
          <div className="flow-records-content" aria-label="记录流内容" tabIndex={0}>
            {filtered.length === 0 && <p className="muted">暂无记录（事件实时追加）</p>}
            {filtered.map((r) => (
              <div className="flow-record-item" key={r.id}>
                <span className="flow-record-time">{r.ts}</span>
                <span>[{r.actor}]</span>
                <span>{r.text}</span>
              </div>
            ))}
          </div>
        </div>

        {/* 节点详情 */}
        <div className="card inspector-panel">
          <strong>节点详情</strong>
          <div className="inspector-content" aria-label="节点详情内容" tabIndex={0}>
            {!selected ? (
              <p className="muted">点击流程节点查看详情与证据</p>
            ) : (
              <div style={{ fontSize: 13 }}>
                <p>
                  <strong>{selected}</strong>
                </p>
                <div className="inspector-rendered-output">
                  <InspectorValue value={view.output} path="output" bridge={bridge} />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* DONE 总结页（主设计 N18：时间线/Agent 消耗/commit/Jira 新状态） */}
      {!analysis && view.phase === "DONE" && (
        <div
          className="success-message"
          style={{
            border: "1px solid #2e7d32",
            borderRadius: 6,
            padding: 12,
            marginTop: 12,
            background: "#f1f8e9",
          }}
        >
          <strong>任务完成总结</strong>
          <p>
            最终 commit:{" "}
            {String((view.output.commit as Record<string, unknown> | undefined)?.hash ?? "—")} ·
            Jira 新状态:{" "}
            {String((view.output.walkOrder as Record<string, unknown> | undefined)?.status ?? "—")}
          </p>
          <button onClick={() => void copySummary()}>一键复制复盘报告</button>
          {copied && <span style={{ color: "#2e7d32" }}> 已复制</span>}
        </div>
      )}

      {/* 导出对话框（UI §7.5：格式单选/文件名默认 <JIRA-KEY>/路径） */}
      {showReportPreview && (
        <ReportPreviewDialog bridge={bridge} taskId={taskId} onClose={() => setShowReportPreview(false)} />
      )}
      {showExport && (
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
          <div className="modal-sheet" style={{ width: 420 }}>
            <h3>导出报告</h3>
            <p>
              格式:
              <label>
                <input
                  type="radio"
                  name="fmt"
                  checked={exportFormat === "md"}
                  onChange={() => selectExportFormat(view.ticketKey, "md")}
                />
                Markdown
              </label>
              <label style={{ marginLeft: 12 }}>
                <input
                  type="radio"
                  name="fmt"
                  checked={exportFormat === "html"}
                  onChange={() => selectExportFormat(view.ticketKey, "html")}
                />
                HTML（自包含单文件）
              </label>
            </p>
            <p>
              文件名:
              <input
                value={exportName}
                disabled={!exportFormat}
                onChange={(e) => setExportName(e.target.value)}
                aria-label="导出文件名"
                style={{ width: "100%" }}
              />
            </p>
            <p style={{ color: "#888", fontSize: 12 }}>
              默认保存到 ~/.mx-jira-agent/reports/&lt;单号&gt;/（可另存为任意目录）
            </p>
            {!exportFormat && <p role="status">正在读取默认导出格式…</p>}
            {exportResult && <p className="success-message">{exportResult}</p>}
            <div className="modal-actions">
              <button onClick={closeExport}>关闭</button>
              {exportedReportPath ? (
                <>
                  <button
                    className="primary"
                    onClick={() => void openExportedReport()}
                  >
                    打开报告
                  </button>
                  <button onClick={() => void openExportedReport(true)}>打开报告位置</button>
                </>
              ) : (
                <button
                  className="primary"
                  disabled={!exportFormat || !exportName.trim()}
                  onClick={() => void doExport()}
                >
                  导出
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

interface DownloadSourceView {
  kind?: "cloud-share" | "description-archive" | "attachment-archive";
  name?: string;
  url?: string;
  attachmentId?: string;
  size?: number;
}

function filenameFromUrl(rawUrl: string): string {
  try {
    const pathname = new URL(rawUrl).pathname;
    const filename = decodeURIComponent(pathname.split("/").at(-1) ?? "").trim();
    return filename || "未命名文件";
  } catch {
    return "未命名文件";
  }
}

function formatFileSize(bytes: number | undefined): string {
  if (!Number.isFinite(bytes) || bytes === undefined || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function LogDownloadSources({
  sources,
  attachmentScanWarning,
}: {
  sources: DownloadSourceView[];
  attachmentScanWarning?: string;
}): JSX.Element | null {
  const { t } = useTranslation();

  if (sources.length === 0 && !attachmentScanWarning) return null;
  const sourceLabel = (source: DownloadSourceView): string => {
    if (source.kind === "cloud-share") return "云盘分享文件";
    if (source.kind === "description-archive") return "描述中的压缩包链接";
    return "Jira 附件压缩包（下载后需解压）";
  };
  return (
    <div aria-label="待下载日志来源" style={{ marginTop: 12 }}>
      <strong>发现的待下载日志来源</strong>
      <p className="muted" style={{ margin: "4px 0" }}>
        {t("flow.logAgent.sourcesGuidance")}
      </p>
      {sources.length > 0 && (
        <ul style={{ margin: "6px 0", paddingLeft: 20 }}>
          {sources.map((source, index) => {
            const key = `${source.kind ?? "source"}-${source.attachmentId ?? source.url ?? source.name ?? index}`;
            return (
              <li key={key}>
                <strong>{sourceLabel(source)}</strong>：{source.name ?? (source.url ? filenameFromUrl(source.url) : "未命名文件")}
                {source.size !== undefined && <span className="muted">（{formatFileSize(source.size)}）</span>}
                {source.url && (
                  <>
                    {" · "}
                    <a href={source.url} target="_blank" rel="noreferrer">
                      打开下载链接
                    </a>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {attachmentScanWarning && <p className="error-message">{attachmentScanWarning}</p>}
    </div>
  );
}

function formatByteCount(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return "大小未知";
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB（${bytes.toLocaleString()} bytes）`;
}

function FlowConfirmationCard(props: {
  bridge: IpcBridge;
  taskId: string;
  pending: NonNullable<TaskView["pending"]>;
  analysisOnly: boolean;
  onDone: () => void;
  onConfigureSources?: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const tasks = taskApi(props.bridge);
  const p = props.pending.payload as {
    title?: string;
    transitions?: Array<{ id: string; name: string }>;
    checklist?: string[];
    prefill?: { targetStatus?: string; resolution?: string; comment?: string };
    reason?: string;
    downloadDir?: string;
    existingLogs?: { entryCount: number };
    agentDownloaded?: boolean;
    agentRetry?: boolean;
    plan?: string;
    revision?: number;
    conversation?: Array<{ role?: string; content?: string; revision?: number }>;
    repositories?: Array<{ id: string; name?: string; path: string }>;
    downloadSources?: DownloadSourceView[];
    attachmentScanWarning?: string;
    attachmentAdmission?: {
      inventory?: Array<{
        attachmentId?: string;
        filename?: string;
        sizeBytes?: number;
        mimeType?: string;
        created?: string;
      }>;
      totalBytes?: number;
      warningCount?: number;
      requiresSecondConfirmation?: boolean;
    };
    sourceRepository?: { id?: string; name?: string; path?: string };
    suspects?: Array<{ repoId?: string; file?: string; line?: number; symbol?: string; evidence?: string }>;
    agentResult?: { hypotheses?: Array<{ statement?: string; confidence?: number }> } | null;
    route?: { agents?: string[]; basis?: string };
    [k: string]: unknown;
  };
  const agentDownloaded = p.agentDownloaded === true;
  const existingLogCount = p.existingLogs?.entryCount;
  const hasExistingLogs = props.pending.gate === "LOG_DOWNLOAD_DECISION"
    && typeof existingLogCount === "number" && existingLogCount > 0;
  // 走单 skill 预填（主设计 §13.2：G4 弹窗默认值由走单 skill 提供，人工可修改本次参数）。
  const prefillTransitionId =
    p.transitions?.find((t) => t.name === p.prefill?.targetStatus)?.id ?? "";
  const [transitionId, setTransitionId] = useState(prefillTransitionId);
  const [resolution, setResolution] = useState(p.prefill?.resolution ?? "Fixed");
  const [comment, setComment] = useState(p.prefill?.comment ?? "");
  const automaticRouteAgents = Array.isArray(p.route?.agents)
    ? p.route.agents.filter((agent): agent is string => typeof agent === "string")
    : [];
  const [repositoryId, setRepositoryId] = useState("");
  const [feedback, setFeedback] = useState("");
  const [routeAgentInput, setRouteAgentInput] = useState(automaticRouteAgents.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const decide = async (decision: "approve" | "reject", payload?: unknown): Promise<void> => {
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      await tasks.approve({
        taskId: props.taskId,
        approvalId: props.pending.approvalId,
        decision,
        payload: props.pending.gate === "G4" ? { transitionId, resolution, comment } : payload,
      });
      props.onDone();
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const overrideRoute = async (): Promise<void> => {
    setError("");
    setSuccess("");
    const rawAgentIds = routeAgentInput.split(",").map((agentId) => agentId.trim());
    if (rawAgentIds.some((agentId) => !agentId)) {
      setError("请输入以英文逗号分隔的 Agent ID，不能包含空项");
      return;
    }
    const agentIds = [...new Set(rawAgentIds)];
    if (agentIds.length < 1 || agentIds.length > 16) {
      setError("请选择 1 到 16 个 Agent");
      return;
    }
    if (agentIds.some((agentId) => !AGENT_ID_PATTERN.test(agentId))) {
      setError("Agent ID 只能以字母开头，并包含字母、数字、点、下划线或连字符，最长 64 个字符");
      return;
    }

    setBusy(true);
    try {
      await tasks.overrideRoute(props.taskId, agentIds);
      setBusy(false);
      setSuccess("路由已改派，正在继续流程");
      props.onDone();
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const pauseForManualHandling = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await tasks.pause(props.taskId);
      props.onDone();
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section
      className="card flow-confirmation-card"
      aria-label="流程人工处理"
      style={{ marginBottom: 16, border: "1px solid #e2b96a" }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "baseline" }}>
        <h3 style={{ margin: 0 }}>
          {hasExistingLogs ? t("flow.logDownload.existingTitle") : (p.title ?? props.pending.gate)}（{props.pending.gate}）
        </h3>
        <span className="gate-hint">等待人工处理</span>
      </div>
      <p className="muted" style={{ marginTop: 8 }}>
        当前流程已在此节点暂停。请根据下方信息继续执行；如需线下或手动处理，可先保留此流程页处理上下文，完成后再继续。
      </p>
        {props.pending.gate === "G1" ? (
          <div>
            <p>
              <strong>第 {typeof p.revision === "number" ? p.revision : 1} 轮待确认方案</strong>
            </p>
            <p style={{ whiteSpace: "pre-wrap" }}>{p.plan ?? "待生成修复方案"}</p>
            {Array.isArray(p.conversation) && p.conversation.length > 0 && (
              <div aria-label="修复方案对话记录" style={{ maxHeight: 180, overflow: "auto" }}>
                {p.conversation.map((message, index) => (
                  <p key={index} style={{ whiteSpace: "pre-wrap", margin: "6px 0" }}>
                    <strong>{message.role === "human" ? "人工" : "系统"}：</strong>
                    {message.content}
                  </p>
                ))}
              </div>
            )}
            <label style={{ display: "block", marginTop: 12 }}>
              对当前修复方案的反馈
              <textarea
                aria-label="对当前修复方案的反馈"
                value={feedback}
                onChange={(event) => setFeedback(event.target.value)}
                placeholder="说明需要调整的范围、风险或验证要求；可多轮提交。"
                rows={4}
                style={{ display: "block", width: "100%", marginTop: 4 }}
              />
            </label>
          </div>
        ) : props.pending.gate === "LOG_DOWNLOAD_DECISION" ? (
          <div>
            <p>{hasExistingLogs
              ? t("flow.logDownload.existingGuidance")
              : (p.reason ?? "请确认当前问题是否需要下载并分析日志。")}</p>
            {p.attachmentAdmission && (
              <div aria-label="自动下载附件清单">
                <p>
                  <strong>主进程锁定的自动下载附件：</strong>
                  {p.attachmentAdmission.warningCount && p.attachmentAdmission.warningCount > 0
                    ? ` ${p.attachmentAdmission.warningCount} 个附件超过提示阈值。`
                    : ""}
                </p>
                <p>总计：{formatByteCount(p.attachmentAdmission.totalBytes)}</p>
                <ul>
                  {(p.attachmentAdmission.inventory ?? []).map((attachment, index) => (
                    <li key={attachment.attachmentId ?? index}>
                      {attachment.filename ?? attachment.attachmentId ?? "未知附件"} · {formatByteCount(attachment.sizeBytes)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <LogDownloadSources
              sources={Array.isArray(p.downloadSources) ? p.downloadSources : []}
              attachmentScanWarning={p.attachmentScanWarning}
            />
          </div>
        ) : props.pending.gate === "LOG_DOWNLOAD" ? (
          <div>
            {agentDownloaded ? (
              <>
                {p.reason && <p>{p.reason}</p>}
                <p className="muted">{t("flow.logAgent.privateArtifactsReady")}</p>
              </>
            ) : (
              <>
                <p>{p.reason ?? "未检测到可分析日志。"}</p>
                {p.downloadDir ? (
                  <>
                    <p>请先在工单详情页手动下载日志到以下目录，再返回此流程点击继续：</p>
                    <code style={{ display: "block", overflowWrap: "anywhere" }}>{p.downloadDir}</code>
                  </>
                ) : <p>自动下载未完成，可重试日志 Agent，或在工单详情页手动下载日志后继续。</p>}
              </>
            )}
            <LogDownloadSources
              sources={Array.isArray(p.downloadSources) ? p.downloadSources : []}
              attachmentScanWarning={p.attachmentScanWarning}
            />
            {!agentDownloaded && (
              <p style={{ color: "#666", fontSize: 12 }}>
                系统会校验目录中是否存在 .log、.txt 或 .gz 文件；未下载日志时可明确选择无需日志继续。
              </p>
            )}
          </div>
        ) : props.pending.gate === "ROUTE_CONFIRM" ? (
          <div>
            {p.reason && <p>{p.reason}</p>}
            <p>
              <strong>自动路由：</strong>
              {automaticRouteAgents.length > 0 ? automaticRouteAgents.join(", ") : "未提供"}
            </p>
            <p>
              <strong>路由理由：</strong>
              {p.route?.basis ?? "未提供"}
            </p>
            <label htmlFor={`route-agent-ids-${props.pending.approvalId}`} style={{ display: "block" }}>
              改派 Agent ID
            </label>
            <input
              id={`route-agent-ids-${props.pending.approvalId}`}
              type="text"
              value={routeAgentInput}
              onChange={(event) => setRouteAgentInput(event.target.value)}
              aria-describedby={`route-agent-ids-help-${props.pending.approvalId}`}
              aria-invalid={Boolean(error)}
              placeholder="例如：crash-agent, android-agent"
              autoComplete="off"
              style={{ width: "100%", marginTop: 4 }}
            />
            <p id={`route-agent-ids-help-${props.pending.approvalId}`} className="muted" style={{ marginTop: 4 }}>
              使用英文逗号分隔 1 到 16 个 Agent ID。
            </p>
          </div>
        ) : props.pending.gate === "SOURCE_CONFIG" ? (
          <div>
            <p>{p.reason ?? "未配置可用的本地源码路径。"}</p>
            <p>请先在“设置 → 源码”中添加本地源码路径，保存后返回本流程重新检测。</p>
          </div>
        ) : props.pending.gate === "SOURCE_SELECT" && Array.isArray(p.repositories) ? (
          <div>
            <p>{p.reason ?? "请选择本次分析要使用的源码。"}</p>
            <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
              <legend className="sr-only">选择源码</legend>
              {p.repositories.map((repository) => (
                <label key={repository.id} style={{ display: "block", margin: "8px 0" }}>
                  <input
                    type="radio"
                    name="source-repository"
                    value={repository.id}
                    checked={repositoryId === repository.id}
                    onChange={() => setRepositoryId(repository.id)}
                  />{" "}
                  <strong>{repository.name ?? repository.id}</strong>
                  <small style={{ display: "block", marginLeft: 22, overflowWrap: "anywhere" }}>
                    {repository.path}
                  </small>
                </label>
              ))}
            </fieldset>
          </div>
        ) : props.pending.gate === "SOURCE_LOCATE_CONFIRM" ? (
          <div>
            <p>{p.reason ?? "源码定位已完成，请确认定位结果后继续。"}</p>
            {p.sourceRepository && (
              <p>
                源码：<strong>{p.sourceRepository.name ?? p.sourceRepository.id ?? "—"}</strong>
                {p.sourceRepository.path && <code style={{ marginLeft: 8 }}>{p.sourceRepository.path}</code>}
              </p>
            )}
            {Array.isArray(p.suspects) && p.suspects.length > 0 ? (
              <div aria-label="源码定位候选">
                <strong>候选源码位置</strong>
                <ul>
                  {p.suspects.map((suspect, index) => (
                    <li key={`${suspect.repoId ?? "repo"}-${suspect.file ?? "file"}-${suspect.line ?? index}`}>
                      {suspect.file ?? "未知文件"}:{suspect.line ?? "—"}
                      {suspect.symbol ? ` · ${suspect.symbol}` : ""}
                      {suspect.evidence ? <span className="muted">（{suspect.evidence}）</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="muted">当前未得到具体文件候选，请确认后让修复方案 Agent 继续分析。</p>
            )}
            {p.agentResult?.hypotheses && p.agentResult.hypotheses.length > 0 && (
              <div>
                <strong>分析提示</strong>
                <ul>
                  {p.agentResult.hypotheses.map((hypothesis, index) => (
                    <li key={index}>{hypothesis.statement ?? "—"}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : props.pending.gate === "G4" && Array.isArray(p.transitions) ? (
          <div>
            <p>目标状态（当前可达流转，防误走）：</p>
            <select
              value={transitionId}
              onChange={(e) => setTransitionId(e.target.value)}
              aria-label="目标流转"
            >
              <option value="">请选择</option>
              {p.transitions.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <p>
              resolution:
              <input
                value={resolution}
                onChange={(e) => setResolution(e.target.value)}
                aria-label="resolution"
              />
            </p>
            <p>
              评论:
              <textarea
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                style={{ width: "100%" }}
                aria-label="走单评论"
              />
            </p>
          </div>
        ) : props.pending.gate === "LOG_DOWNLOAD_CONFIRMATION" ? (
          <div>
            <p>{p.reason ?? "请核对附件清单后继续。"}</p>
            {p.attachmentAdmission ? (
              <div aria-label="自动下载附件清单">
                <p>
                  <strong>主进程锁定的自动下载附件：</strong>
                  {p.attachmentAdmission.warningCount && p.attachmentAdmission.warningCount > 0
                    ? ` ${p.attachmentAdmission.warningCount} 个附件超过提示阈值。`
                    : ""}
                </p>
                <p>总计：{formatByteCount(p.attachmentAdmission.totalBytes)}</p>
                <ul>
                  {(p.attachmentAdmission.inventory ?? []).map((attachment, index) => (
                    <li key={attachment.attachmentId ?? index}>
                      {attachment.filename ?? attachment.attachmentId ?? "未知附件"} · {formatByteCount(attachment.sizeBytes)}
                    </li>
                  ))}
                </ul>
                {p.attachmentAdmission.requiresSecondConfirmation && (
                  <p className="error-message">其中含有需要二次确认的大附件。</p>
                )}
              </div>
            ) : (
              <p className="muted">主进程尚未取得可验证的 Jira 附件清单；确认后会重新读取并要求再次确认。</p>
            )}
          </div>
        ) : (
          <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, maxHeight: 200, overflow: "auto" }}>
            {JSON.stringify(p, null, 2)}
          </pre>
        )}
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        {success && (
          <p className="success-message" role="status">
            {success}
          </p>
        )}
        <div className="modal-actions" style={{ marginTop: 12 }}>
          <button type="button" disabled={busy} onClick={() => void pauseForManualHandling()}>
            暂停流程，人工处理
          </button>
          {props.pending.gate === "G1" ? (
            <>
              <button
                type="button"
                disabled={busy || !feedback.trim()}
                onClick={() => void decide("approve", { action: "revise", feedback: feedback.trim() })}
              >
                提交反馈，重新生成方案
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void decide("approve", { action: "confirm" })}
              >
                已处理，继续下一步
              </button>
            </>
          ) : props.pending.gate === "LOG_DOWNLOAD_DECISION" ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide("approve", { mode: hasExistingLogs ? "redownload" : "download" })}
              >
                {hasExistingLogs ? t("flow.logDownload.redownload") : "下载日志并分析"}
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void decide("approve", { mode: hasExistingLogs ? "reuse" : "skip" })}
              >
                {hasExistingLogs ? t("flow.logDownload.reuse") : props.analysisOnly ? t("flow.analysis.skipDownload") : "已处理，继续下一步"}
              </button>
            </>
          ) : props.pending.gate === "LOG_DOWNLOAD_CONFIRMATION" ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide("approve", { mode: "download" })}
              >
                确认下载这些附件
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void decide("approve", { mode: "skip" })}
              >
                {props.analysisOnly ? t("flow.analysis.skipDownload") : "不需要日志，直接源码定位"}
              </button>
            </>
          ) : props.pending.gate === "LOG_DOWNLOAD" ? (
            <>
              {p.agentRetry === true && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void decide("approve", { mode: "retry" })}
                >
                  {t("flow.logAgent.retry")}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide("approve", { mode: "manual" })}
              >
                {agentDownloaded ? t("flow.logAgent.useDownloadedLogs") : "已处理，继续下一步"}
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void decide("approve", { mode: "skip" })}
              >
                {props.analysisOnly ? t("flow.analysis.skipDownload") : "不需要日志，直接源码定位"}
              </button>
            </>
          ) : props.pending.gate === "LOG_ANALYSIS" ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide("approve", { mode: "analyze" })}
              >
                已处理，继续下一步
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void decide("approve", { mode: "skip" })}
              >
                {props.analysisOnly ? t("flow.analysis.skipAnalysis") : "不分析日志，直接源码定位"}
              </button>
            </>
          ) : props.pending.gate === "ROUTE_CONFIRM" ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide("approve")}
              >
                确认当前路由
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void overrideRoute()}
              >
                改派并继续
              </button>
            </>
          ) : props.pending.gate === "SOURCE_CONFIG" ? (
            <>
              <button type="button" disabled={busy} onClick={props.onConfigureSources}>
                配置源码
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void decide("approve", { mode: "retry" })}
              >
                已处理，继续下一步
              </button>
            </>
          ) : props.pending.gate === "SOURCE_SELECT" ? (
            <button
              type="button"
              className="primary"
              disabled={busy || !repositoryId}
              onClick={() => void decide("approve", { repositoryId })}
            >
              已处理，继续下一步
            </button>
          ) : props.pending.gate === "SOURCE_LOCATE_CONFIRM" ? (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void decide("approve")}
            >
              定位合理，继续生成修复方案
            </button>
          ) : (
            <>
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => void decide("reject")}
              >
                驳回
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || (props.pending.gate === "G4" && !transitionId)}
                onClick={() => void decide("approve")}
              >
                已处理，继续下一步
              </button>
            </>
          )}
      </div>
    </section>
  );
}
