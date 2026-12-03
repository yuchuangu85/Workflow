// 工单详情页（UI 分册 §6）：字段/描述/附件下载（默认 Downloads/<KEY>/）/评论/任务卡缩略/状态驱动按钮。
import { useCallback, useEffect, useMemo, useState } from "react";
import type { IpcBridge } from "../bridge";
import { taskApi, ticketApi } from "../bridge";
import type { TaskView } from "../bridge";
import type { TicketDetail } from "../types";
import { DuplicatePanel } from "../components/DuplicatePanel";
import { RichText } from "../components/RichText";
import { JiraFixPanel } from "../components/JiraFixPanel";
import { StatusBadge } from "../components/StatusBadge";
import { TaskExecutionDialog } from "../components/TaskExecutionDialog";
import { useTranslation } from "react-i18next";

interface Props {
  bridge: IpcBridge;
  ticketKey: string;
  onBack: () => void;
  onOpenFlow: (taskId: string) => void;
}

function formatBytes(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

function recoveryState(output: Record<string, unknown>): "checking" | "manual_required" | null {
  const recovery = output.recovery;
  if (!recovery || typeof recovery !== "object" || Array.isArray(recovery)) return null;
  const state = (recovery as { state?: unknown }).state;
  return state === "checking" || state === "manual_required" ? state : null;
}

export function TicketDetailPage({ bridge, ticketKey, onBack, onOpenFlow }: Props): JSX.Element {
  const { t } = useTranslation();
  const tickets = useMemo(() => ticketApi(bridge), [bridge]);
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [task, setTask] = useState<TaskView | null>(null);
  const [error, setError] = useState("");
  const [downloads, setDownloads] = useState<Record<string, string>>({});
  const [showDup, setShowDup] = useState(false);
  const [taskAction, setTaskAction] = useState<"create" | "retry" | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [showAutomatic, setShowAutomatic] = useState(false);

  const load = useCallback(async () => {
    try {
      setDetail(await tickets.get(ticketKey));
      const list = await tasks.list();
      const mine = list
        .filter((t) => t.ticketKey === ticketKey)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      setTask(mine[0] ?? null);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [tickets, tasks, ticketKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshJiraStatus = useCallback(async (): Promise<void> => {
    setRefreshing(true);
    setError("");
    try {
      await tickets.refreshStatus(ticketKey);
      await load();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(`Jira 状态刷新失败：${message}。当前显示的是本地缓存数据，可能已过期。`);
    } finally {
      setRefreshing(false);
    }
  }, [tickets, ticketKey, load]);

  const startTask = useCallback(async (analysisOnly = false): Promise<void> => {
    setTaskAction("create");
    setError("");
    try {
      const { taskId } = await tasks.create(ticketKey, analysisOnly ? { mode: "analysis-only" } : undefined);
      onOpenFlow(taskId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTaskAction(null);
    }
  }, [tasks, ticketKey, onOpenFlow]);

  const retryTask = useCallback(
    async (taskId: string): Promise<void> => {
      setTaskAction("retry");
      setError("");
      try {
        await tasks.retry(taskId);
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setTaskAction(null);
      }
    },
    [tasks, load],
  );

  // 附件下载长任务进度（task.progress 事件，IPC 契约 §6）。
  useEffect(() => {
    const off = bridge.on("task.progress", (payload) => {
      const p = payload as { jobId: string; phase: string; message: string };
      setDownloads((prev) => ({ ...prev, [p.jobId]: p.phase + " " + p.message }));
    });
    return off;
  }, [bridge]);

  const startDownload = async (attachmentId: string): Promise<void> => {
    try {
      const { jobId } = await tickets.attachmentDownload(ticketKey, attachmentId);
      setDownloads((prev) => ({ ...prev, [jobId]: "queued" }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!detail) {
    return (
      <section className="page">
        <button onClick={onBack}>← {t("返回")}</button>
        {error ? <p className="error-message">{error}</p> : <p className="muted">{t("加载中…")}</p>}
      </section>
    );
  }

  const mainButton =
    detail.status === "Verified" || detail.status === "Resolved" ? t("走单") : t("开始分析");
  const taskRecoveryState = task ? recoveryState(task.output) : null;

  return (
    <section className="page">
      <div className="page-toolbar">
        <button onClick={onBack}>← {t("返回")}</button>
        <h2 style={{ margin: 0 }}>
          {detail.key} {detail.title}
        </h2>
        <StatusBadge text={detail.status ?? "—"} tone="blue" />
        <button disabled={refreshing} onClick={() => void refreshJiraStatus()}>
          {refreshing ? t("刷新中…") : t("刷新")}
        </button>
        <button onClick={() => setShowDup(true)}>{t("查找重复问题")}</button>
      </div>
      {error && <p className="error-message" role="alert">{error}</p>}
      <div className="split-grid">
        <div className="card">
          <h3>{t("描述")}</h3>
          <RichText
            value={detail.descriptionMd}
            emptyText={t("（无描述）")}
            aria-label={t("工单描述")}
            bridge={bridge}
          />
          <h3>{t("字段")}</h3>
          <table>
            <tbody>
              <tr>
                <td>{t("类型")}</td>
                <td>{detail.type ?? "—"}</td>
                <td>{t("优先级")}</td>
                <td>{detail.priority ?? "—"}</td>
              </tr>
              <tr>
                <td>{t("模块")}</td>
                <td>{detail.project ?? "—"}</td>
                <td>{t("组件")}</td>
                <td>{detail.components.join(",") || "—"}</td>
              </tr>
              <tr>
                <td>{t("影响版本")}</td>
                <td>{detail.affectsVersions.join(",") || "—"}</td>
                <td>{t("修复版本")}</td>
                <td>{detail.fixVersions.join(",") || "—"}</td>
              </tr>
              <tr>
                <td>{t("指派人")}</td>
                <td>{detail.assignee ?? "—"}</td>
                <td>{t("报告人")}</td>
                <td>{detail.reporter ?? "—"}</td>
              </tr>
              <tr>
                <td>{t("环境")}</td>
                <td colSpan={3}>{detail.environment ?? "—"}</td>
              </tr>
            </tbody>
          </table>
          <h3>{t("附件列表（默认下载到 Downloads/<单号>/）")}</h3>
          {detail.attachments.length === 0 && <p style={{ color: "#888" }}>{t("无附件")}</p>}
          {detail.attachments.map((a) => (
            <div key={a.id} style={{ display: "flex", gap: 8, marginBottom: 4 }}>
              <span>
                {a.filename}（{formatBytes(a.size)}）
              </span>
              <button onClick={() => void startDownload(a.id)}>{t("下载")}</button>
            </div>
          ))}
          {Object.entries(downloads).map(([jobId, text]) => (
            <p key={jobId} style={{ color: "#666", fontSize: 12 }}>
              下载任务 {jobId}: {text}
            </p>
          ))}
          <h3>{t("评论")}</h3>
          {detail.comments.length === 0 && <p style={{ color: "#888" }}>{t("无评论")}</p>}
          {detail.comments.map((c) => (
            <div key={c.id} style={{ marginBottom: 8 }}>
              <strong>{c.author}</strong> <span style={{ color: "#888" }}>{c.created}</span>
              <RichText
                value={c.body}
                emptyText={t("（无内容）")}
                aria-label={t("评论内容")}
                bridge={bridge}
              />
            </div>
          ))}
        </div>
        <aside className="card inspector-panel">
          <h3>{t("本地任务卡")}</h3>
          {task ? (
            <>
              <p>
                当前: {task.phase}（{task.status}）
              </p>
              {task.lastError && <p style={{ color: "red", fontSize: 12 }}>{task.lastError}</p>}
              {taskRecoveryState === "checking" && (
                <p role="status" style={{ color: "#666", fontSize: 12 }}>
                  正在核对任务恢复状态，暂不可执行恢复操作
                </p>
              )}
              {taskRecoveryState === "manual_required" && (
                <p role="alert" style={{ color: "#b45309", fontSize: 12 }}>
                  需人工核对后新建任务
                </p>
              )}
              <button onClick={() => onOpenFlow(task.taskId)}>▶ {t("继续查看流程")}</button>
              {task.phase === "FAILED" && taskRecoveryState === null && (
                <button
                  disabled={taskAction !== null}
                  onClick={() => void retryTask(task.taskId)}
                >
                  {taskAction === "retry" ? t("重试中…") : t("重试")}
                </button>
              )}
              {task.pending && (
                <p style={{ color: "#ef6c00", fontSize: 12 }}>等待审批：{task.pending.gate}</p>
              )}
            </>
          ) : (
            <>
              <p>当前: 无任务</p>
              <button
                className="primary"
                disabled={taskAction !== null}
                onClick={() => void startTask()}
              >
                {taskAction === "create" ? t("启动中…") : mainButton}
              </button>
              <button disabled={taskAction !== null} onClick={() => void startTask(true)}>
                {t("execution.analysisOnly")}
              </button>
              <button disabled={taskAction !== null} onClick={() => setShowAutomatic(true)}>
                {t("execution.automaticAction")}
              </button>
            </>
          )}
          <p style={{ color: "#888", fontSize: 12 }}>状态驱动按钮与时间线缩略见流程页（S17）。</p>
        </aside>
      </div>

      <JiraFixPanel key={ticketKey} bridge={bridge} ticketKey={ticketKey} />

      {showDup && (
        <DuplicatePanel
          bridge={bridge}
          mode="byKey"
          baseKey={ticketKey}
          onClose={() => setShowDup(false)}
        />
      )}
      {showAutomatic && (
        <TaskExecutionDialog key={ticketKey} bridge={bridge} ticketKey={ticketKey}
          onClose={() => setShowAutomatic(false)}
          onStarted={(taskId) => { setShowAutomatic(false); onOpenFlow(taskId); }} />
      )}
    </section>
  );
}
