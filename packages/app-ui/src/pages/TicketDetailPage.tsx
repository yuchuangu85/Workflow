// 工单详情页（UI 分册 §6）：字段/描述/附件下载（默认 Downloads/<KEY>/）/评论/任务卡缩略/状态驱动按钮。
import { useCallback, useEffect, useState } from "react";
import type { IpcBridge } from "../bridge";
import { taskApi, ticketApi } from "../bridge";
import type { TaskView } from "../bridge";
import type { TicketDetail } from "../types";
import { DuplicatePanel } from "../components/DuplicatePanel";
import { StatusBadge } from "../components/StatusBadge";

interface Props {
  bridge: IpcBridge;
  key: string;
  onBack: () => void;
  onOpenFlow: (taskId: string) => void;
}

function formatBytes(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

export function TicketDetailPage({ bridge, key, onBack, onOpenFlow }: Props): JSX.Element {
  const tickets = ticketApi(bridge);
  const tasks = taskApi(bridge);
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [task, setTask] = useState<TaskView | null>(null);
  const [error, setError] = useState("");
  const [downloads, setDownloads] = useState<Record<string, string>>({});
  const [showDup, setShowDup] = useState(false);

  const load = useCallback(async () => {
    try {
      setDetail(await tickets.get(key));
      const list = await tasks.list();
      const mine = list
        .filter((t) => t.ticketKey === key)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      setTask(mine[0] ?? null);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [tickets, tasks, key]);

  useEffect(() => {
    void load();
  }, [load]);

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
      const { jobId } = await tickets.attachmentDownload(key, attachmentId);
      setDownloads((prev) => ({ ...prev, [jobId]: "queued" }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!detail) {
    return (
      <section className="page">
        <button onClick={onBack}>← 返回</button>
        {error ? <p className="error-message">{error}</p> : <p className="muted">加载中…</p>}
      </section>
    );
  }

  const mainButton =
    detail.status === "Verified" || detail.status === "Resolved" ? "走单" : "开始分析";

  return (
    <section className="page">
      <div className="page-toolbar">
        <button onClick={onBack}>← 返回</button>
        <h2 style={{ margin: 0 }}>
          {detail.key} {detail.title}
        </h2>
        <StatusBadge text={detail.status ?? "—"} tone="blue" />
        <button onClick={() => void load()}>刷新</button>
        <button onClick={() => setShowDup(true)}>查找重复问题</button>
      </div>
      {error && <p className="error-message">{error}</p>}
      <div className="split-grid">
        <div className="card">
          <h3>描述</h3>
          <p style={{ whiteSpace: "pre-wrap" }}>{detail.descriptionMd || "（无描述）"}</p>
          <h3>字段</h3>
          <table>
            <tbody>
              <tr>
                <td>类型</td>
                <td>{detail.type ?? "—"}</td>
                <td>优先级</td>
                <td>{detail.priority ?? "—"}</td>
              </tr>
              <tr>
                <td>项目</td>
                <td>{detail.project ?? "—"}</td>
                <td>组件</td>
                <td>{detail.components.join(",") || "—"}</td>
              </tr>
              <tr>
                <td>影响版本</td>
                <td>{detail.affectsVersions.join(",") || "—"}</td>
                <td>修复版本</td>
                <td>{detail.fixVersions.join(",") || "—"}</td>
              </tr>
              <tr>
                <td>指派人</td>
                <td>{detail.assignee ?? "—"}</td>
                <td>报告人</td>
                <td>{detail.reporter ?? "—"}</td>
              </tr>
              <tr>
                <td>环境</td>
                <td colSpan={3}>{detail.environment ?? "—"}</td>
              </tr>
            </tbody>
          </table>
          <h3>附件列表（默认下载到 Downloads/&lt;单号&gt;/）</h3>
          {detail.attachments.length === 0 && <p style={{ color: "#888" }}>无附件</p>}
          {detail.attachments.map((a) => (
            <div key={a.id} style={{ display: "flex", gap: 8, marginBottom: 4 }}>
              <span>
                {a.filename}（{formatBytes(a.size)}）
              </span>
              <button onClick={() => void startDownload(a.id)}>下载</button>
            </div>
          ))}
          {Object.entries(downloads).map(([jobId, text]) => (
            <p key={jobId} style={{ color: "#666", fontSize: 12 }}>
              下载任务 {jobId}: {text}
            </p>
          ))}
          <h3>评论</h3>
          {detail.comments.length === 0 && <p style={{ color: "#888" }}>无评论</p>}
          {detail.comments.map((c) => (
            <div key={c.id} style={{ marginBottom: 8 }}>
              <strong>{c.author}</strong> <span style={{ color: "#888" }}>{c.created}</span>
              <p style={{ margin: "2px 0", whiteSpace: "pre-wrap" }}>{c.body}</p>
            </div>
          ))}
        </div>
        <aside className="card inspector-panel">
          <h3>本地任务卡</h3>
          {task ? (
            <>
              <p>
                当前: {task.phase}（{task.status}）
              </p>
              {task.lastError && <p style={{ color: "red", fontSize: 12 }}>{task.lastError}</p>}
              <button onClick={() => onOpenFlow(task.taskId)}>▶ 继续查看流程</button>
              {task.phase === "FAILED" && (
                <button onClick={() => void tasks.retry(task.taskId)}>重试</button>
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
                onClick={() => {
                  void tasks.create(key).then(({ taskId }) => onOpenFlow(taskId));
                }}
              >
                {mainButton}
              </button>
            </>
          )}
          <p style={{ color: "#888", fontSize: 12 }}>状态驱动按钮与时间线缩略见流程页（S17）。</p>
        </aside>
      </div>

      {showDup && (
        <DuplicatePanel
          bridge={bridge}
          mode="byKey"
          baseKey={key}
          onClose={() => setShowDup(false)}
        />
      )}
    </section>
  );
}
