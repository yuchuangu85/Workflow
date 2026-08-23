// 工单详情页（UI 分册 §6）：字段/描述/附件下载（默认 Downloads/<KEY>/）/评论/任务卡缩略/状态驱动按钮。
import { useCallback, useEffect, useState } from "react";
import type { IpcBridge } from "../bridge";
import { ticketApi } from "../bridge";
import type { TicketDetail } from "../types";
import { StatusBadge } from "../components/StatusBadge";

interface Props {
  bridge: IpcBridge;
  key: string;
  onBack: () => void;
}

function formatBytes(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

export function TicketDetailPage({ bridge, key, onBack }: Props): JSX.Element {
  const tickets = ticketApi(bridge);
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [error, setError] = useState("");
  const [downloads, setDownloads] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      setDetail(await tickets.get(key));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [tickets, key]);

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
      <div>
        <button onClick={onBack}>← 返回</button>
        {error ? <p style={{ color: "red" }}>{error}</p> : <p>加载中…</p>}
      </div>
    );
  }

  const mainButton =
    detail.status === "Verified" || detail.status === "Resolved" ? "走单" : "开始分析";

  return (
    <div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
        <button onClick={onBack}>← 返回</button>
        <h2 style={{ margin: 0 }}>
          {detail.key} {detail.title}
        </h2>
        <StatusBadge text={detail.status ?? "—"} tone="blue" />
        <button onClick={() => void load()}>刷新</button>
      </div>
      {error && <p style={{ color: "red" }}>{error}</p>}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 300px", gap: 16 }}>
        <div>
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
        <div style={{ borderLeft: "1px solid #e0e0e0", paddingLeft: 12 }}>
          <h3>本地任务卡</h3>
          <p>当前: 无任务</p>
          <button
            disabled={mainButton === "开始分析"}
            onClick={() => void 0}
            title="S17 接入任务创建"
          >
            {mainButton}
          </button>
          <p style={{ color: "#888", fontSize: 12 }}>
            状态驱动按钮与时间线缩略在 S17 流程可视化接入。
          </p>
        </div>
      </div>
    </div>
  );
}
