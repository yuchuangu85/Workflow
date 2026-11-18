// 任务中心（UI 分册 §2 进行中/待验证/已完成/失败 + §8.1 双徽标 + §5 操作列）。
// 数据来自 task.list（内存 runner + task_session 归档行合并），靠 IPC 事件实时刷新，
// 不做轮询（§8.2 推送优先）。
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { taskApi } from "../bridge";
import type { IpcBridge, TaskGroup, TaskView } from "../bridge";
import type { TaskQueueSnapshot } from "@jira/shared-ipc";
import { JiraFixPanel } from "../components/JiraFixPanel";
import { StatusBadge } from "../components/StatusBadge";
import {
  jiraStatusTone,
  localStatusBadge,
  taskCurrentStatusBadge,
  TASK_GROUP_LABELS,
} from "../task-status";

interface Props {
  bridge: IpcBridge;
  /** 进入流程可视化页（查看/继续/审批都跳同一页，审批卡在那里弹出）。 */
  onOpenFlow: (taskId: string) => void;
  /** 打开工单详情。 */
  onOpenTicket: (key: string) => void;
}

type GroupTab = TaskGroup | "all";

const TABS: GroupTab[] = ["all", "active", "human", "done", "failed"];

export function TaskCenterPage({ bridge, onOpenFlow, onOpenTicket }: Props): JSX.Element {
  const { t } = useTranslation();
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const [rows, setRows] = useState<TaskView[]>([]);
  const [tab, setTab] = useState<GroupTab>("all");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [queueSnapshot, setQueueSnapshot] = useState<TaskQueueSnapshot | null>(null);
  const [queueAction, setQueueAction] = useState("");

  const load = useCallback(async () => {
    try {
      // 一次取全量，分组在前端切：切标签不再走 IPC，也不会闪空列表。
      const [nextRows, nextQueueSnapshot] = await Promise.all([
        tasks.list(),
        tasks.queueSnapshot(),
      ]);
      setRows(nextRows);
      setQueueSnapshot(nextQueueSnapshot);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [tasks]);

  useEffect(() => {
    void load();
  }, [load]);

  // 事件订阅（§8.2 推送优先）：任何任务状态/门禁变化都重取列表。
  useEffect(() => {
    const topics = ["task.state_changed", "task.waiting_human", "task.done", "queue.changed"];
    const offs = topics.map((topic) => bridge.on(topic, () => void load()));
    return () => offs.forEach((off) => off());
  }, [bridge, load]);

  const counts = useMemo(() => {
    const acc: Record<GroupTab, number> = {
      all: rows.length,
      active: 0,
      human: 0,
      done: 0,
      failed: 0,
    };
    for (const r of rows) acc[r.group] += 1;
    return acc;
  }, [rows]);

  const filtered = tab === "all" ? rows : rows.filter((r) => r.group === tab);

  const runQueueAction = useCallback(
    async (action: string, invoke: () => Promise<unknown>): Promise<void> => {
      setQueueAction(action);
      setError("");
      try {
        await invoke();
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setQueueAction("");
      }
    },
    [load],
  );

  return (
    <section className="page">
      <div className="page-toolbar">
        <h2 style={{ margin: 0 }}>{t("任务中心")}</h2>
        <div className="segmented-control" aria-label={t("任务分组")}>
          {TABS.map((id) => (
            <button
              key={id}
              type="button"
              className={tab === id ? "active" : undefined}
              aria-pressed={tab === id}
              onClick={() => setTab(id)}
            >
              {id === "all" ? t("全部") : t(TASK_GROUP_LABELS[id])}
              <span className="tab-count">{counts[id]}</span>
            </button>
          ))}
        </div>
        <span className="toolbar-spacer">
          {queueSnapshot && (
            <>
              <span className="muted">
                {t("排队")} {queueSnapshot.queued.length} · {t("等待锁")} {queueSnapshot.waitingLock.length}
                {" · "}{t("并发")} {queueSnapshot.maxConcurrentTasks}
              </span>
              <button
                disabled={queueAction === "queue-global"}
                onClick={() =>
                  void runQueueAction(
                    "queue-global",
                    queueSnapshot.paused ? tasks.resumeQueue : tasks.pauseQueue,
                  )
                }
              >
                {queueSnapshot.paused ? t("恢复队列") : t("暂停队列")}
              </button>
            </>
          )}
          <button onClick={() => void load()}>{t("刷新")}</button>
        </span>
      </div>

      {error && <p className="error-message">{error}</p>}
      {!loaded ? (
        <p className="muted">{t("加载任务中…")}</p>
      ) : filtered.length === 0 ? (
        <div className="empty-state">
          <p>{t("暂无任务：到工单中心选择工单后点击「开始」即可创建分析任务")}</p>
        </div>
      ) : (
        <div className="task-table-scroll">
          <table className="task-table">
            <thead>
              <tr>
                <th scope="col">{t("工单")}</th>
                <th scope="col">{t("标题")}</th>
                <th scope="col">{t("Jira 状态")}</th>
                <th scope="col">{t("本地状态")}</th>
                <th scope="col">{t("状态")}</th>
                <th scope="col">{t("更新时间")}</th>
                <th scope="col">{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => (
                <TaskRow
                  key={r.taskId}
                  row={r}
                  onOpenFlow={onOpenFlow}
                  onOpenTicket={onOpenTicket}
                  queueAction={queueAction}
                  onQueueAction={runQueueAction}
                  tasks={tasks}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <JiraFixPanel bridge={bridge} />
    </section>
  );
}

function TaskRow(props: {
  row: TaskView;
  onOpenFlow: (taskId: string) => void;
  onOpenTicket: (key: string) => void;
  queueAction: string;
  onQueueAction: (action: string, invoke: () => Promise<unknown>) => Promise<void>;
  tasks: ReturnType<typeof taskApi>;
}): JSX.Element {
  const { t } = useTranslation();
  const { row } = props;
  const local = localStatusBadge(row.phase, row.status);
  const current = taskCurrentStatusBadge(row.phase, row.status, row.queueState);
  return (
    <tr>
      <td>
        <button className="link-button" onClick={() => props.onOpenTicket(row.ticketKey)}>
          {row.ticketKey}
        </button>
      </td>
      <td title={row.ticketTitle ?? ""} className="cell-ellipsis">
        {row.ticketTitle ?? "—"}
      </td>
      <td>
        {row.jiraStatus ? (
          <StatusBadge text={row.jiraStatus} tone={jiraStatusTone(row.jiraStatus)} />
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td>
        <StatusBadge text={t(local.label)} tone={local.tone} />
        {/* 等待人工的任务把门禁号显出来，用户不用点进流程页才知道卡在哪一关。 */}
        {row.pending && <span className="gate-hint">{row.pending.gate}</span>}
        <AgentSkillRunSummary output={row.output} />
        {row.lastError && (
          <div className="error-message task-row-error" title={row.lastError}>
            {row.lastError}
          </div>
        )}
      </td>
      <td>
        <StatusBadge text={t(current.label)} tone={current.tone} />
      </td>
      <td className="cell-nowrap">{new Date(row.updatedAt).toLocaleString()}</td>
      <td className="task-actions">
        <button onClick={() => props.onOpenFlow(row.taskId)}>{t("查看")}</button>
        {(row.queueState === "QUEUED" || row.queueState === "WAITING_LOCK") && row.live && (
          <>
            <button
              disabled={props.queueAction === `${row.taskId}:front`}
              onClick={() =>
                void props.onQueueAction(`${row.taskId}:front`, () =>
                  props.tasks.moveToFront(row.taskId),
                )
              }
            >
              {t("移到队首")}
            </button>
            <button
              disabled={props.queueAction === `${row.taskId}:remove`}
              onClick={() =>
                void props.onQueueAction(`${row.taskId}:remove`, () =>
                  props.tasks.removeFromQueue(row.taskId),
                )
              }
            >
              {t("移出队列")}
            </button>
            <button
              disabled={props.queueAction === `${row.taskId}:pause`}
              onClick={() =>
                void props.onQueueAction(`${row.taskId}:pause`, () =>
                  props.tasks.pauseInQueue(row.taskId),
                )
              }
            >
              {t("暂停排队")}
            </button>
          </>
        )}
      </td>
    </tr>
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function AgentSkillRunSummary({ output }: { output: Record<string, unknown> }): JSX.Element | null {
  const activation = record(output.agentSkillActivation);
  const run = record(output.agentSkillRun);
  const recovery = record(output.agentSkillRecovery);
  if (!activation && !run && !recovery) return null;
  const artifacts = Array.isArray(run?.artifacts)
    ? run.artifacts.flatMap((artifact) => {
        const item = record(artifact);
        return item && typeof item.path === "string" && typeof item.bytes === "number"
          ? [{ path: item.path, bytes: item.bytes }]
          : [];
      })
    : [];
  return (
    <div aria-label="Application Skill 运行摘要" style={{ marginTop: 5, fontSize: 12 }}>
      {activation && (
        <div>
          <strong>Skill Activation：</strong>
          {typeof activation.status === "string" ? activation.status : "—"}
          {typeof activation.skillId === "string" ? ` · ${activation.skillId}` : ""}
          {typeof activation.errorCode === "string" ? ` · 停止：${activation.errorCode}` : ""}
        </div>
      )}
      {recovery && (
        <div>
          <strong>恢复：</strong>
          {typeof recovery.reason === "string" ? recovery.reason : "检测到中断调用"}
          {typeof recovery.pendingAction === "string" ? ` · 待处理：${recovery.pendingAction}` : ""}
          {typeof recovery.status === "string" ? ` · ${recovery.status}` : ""}
        </div>
      )}
      {run && (
        <div>
          <strong>调用：</strong>
          {typeof run.toolName === "string" ? run.toolName : "script"}
          {typeof run.status === "string" ? ` · ${run.status}` : ""}
          {typeof run.stopReason === "string" ? ` · 停止：${run.stopReason}` : ""}
          {artifacts.length > 0
            ? ` · Artifact：${artifacts.map((item) => `${item.path} (${item.bytes} B)`).join("，")}`
            : ""}
        </div>
      )}
    </div>
  );
}
