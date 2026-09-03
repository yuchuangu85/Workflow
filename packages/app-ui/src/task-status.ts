// 本地任务状态徽标映射（UI 分册 §8.1 双徽标与颜色规范）。
// 相位 → 徽标文字/色调在这里集中定义，任务中心、工单列表和流程页共用一处，
// 避免同一个相位在三个界面显示成三种说法。
import type { BadgeTone } from "./components/StatusBadge";
import type { TaskGroup } from "./bridge";

export interface LocalStatusBadge {
  label: string;
  tone: BadgeTone;
}

/** §8.1 的相位 → 徽标表；未列出的相位回退成相位名本身（不隐藏未知状态）。 */
const PHASE_BADGES: Record<string, LocalStatusBadge> = {
  // 本地·进行（蓝）
  QUERYING: { label: "拉取中", tone: "blue" },
  FETCHED: { label: "已拉取", tone: "blue" },
  LOGS_DOWNLOADED: { label: "日志已下载", tone: "blue" },
  ANALYZING: { label: "分析中", tone: "blue" },
  ROUTING: { label: "路由中", tone: "blue" },
  LOCATING: { label: "定位中", tone: "blue" },
  FIXING: { label: "修复中", tone: "blue" },
  TRANSITIONING: { label: "走单中", tone: "blue" },
  // 本地·待人工（橙）
  REVIEWING: { label: "待审批", tone: "orange" },
  VERIFYING: { label: "待验证", tone: "orange" },
  // 本地·待执行（紫/靛）
  PLAN_READY: { label: "方案就绪", tone: "purple" },
  FIXED: { label: "待提交", tone: "purple" },
  COMMITTED: { label: "待推送", tone: "indigo" },
  VERIFIED: { label: "待走单", tone: "indigo" },
  // 本地·完成（青/绿）
  PUSHED: { label: "已推送", tone: "cyan" },
  RESOLVED_LOCAL: { label: "待验证", tone: "cyan" },
  DONE: { label: "已完成", tone: "green" },
  // 本地·异常（红）
  FAILED: { label: "失败", tone: "red" },
};

/** 任务中心展示的当前运行状态；终态优先于 FSM 的 RUNNING 标记。 */
export function taskCurrentStatusBadge(
  phase: string,
  status?: string,
  queueState?: string,
): LocalStatusBadge {
  if (queueState === "QUEUED") return { label: "排队中", tone: "purple" };
  if (phase === "DONE") return { label: "已完成", tone: "green" };
  if (phase === "FAILED") return { label: "失败", tone: "red" };
  if (status === "ABORTED") return { label: "已中止", tone: "gray" };
  if (status === "PAUSED") return { label: "已暂停", tone: "yellow" };
  if (status === "RUNNING") return { label: "运行中", tone: "blue" };
  return { label: status || phase, tone: "gray" };
}

export function localStatusBadge(phase: string, status?: string): LocalStatusBadge {
  // 控制状态盖过相位：暂停/中止时相位停在原处，显示相位会让人以为还在跑。
  if (status === "ABORTED") return { label: "已中止", tone: "gray" };
  if (status === "PAUSED") return { label: "已暂停", tone: "yellow" };
  return PHASE_BADGES[phase] ?? { label: phase, tone: "gray" };
}

/** Jira 状态徽标色（§8.1：Open 蓝 / In Progress 靛 / Resolved 绿 / Done 深绿 / 其余灰）。 */
export function jiraStatusTone(status: string): BadgeTone {
  const s = status.toUpperCase();
  if (s === "OPEN" || s === "ASSIGNED" || s === "NEW") return "blue";
  if (s === "IN PROGRESS" || s.includes("PROGRESS")) return "indigo";
  if (s === "RESOLVED" || s.startsWith("READY TO")) return "green";
  if (s === "DONE" || s === "CLOSED") return "green";
  return "gray";
}

/** 分组标签（UI §2 任务中心：进行中/待验证/已完成/失败）。 */
export const TASK_GROUP_LABELS: Record<TaskGroup, string> = {
  active: "进行中",
  human: "待人工",
  done: "已完成",
  failed: "失败",
};

/** Agent Tool Loop is projected from the TaskRunner checkpoint; no live-only state is required. */
export function toolLoopStatusBadge(output: Record<string, unknown>): LocalStatusBadge | undefined {
  const raw = output.agentToolLoop;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const loop = raw as Record<string, unknown>;
  if (loop.state === "running") return { label: "Skill 工具运行中", tone: "blue" };
  if (loop.state === "completed") return { label: "Skill 工具已完成", tone: "green" };
  if (loop.state !== "partial") return undefined;
  const detail =
    loop.stopDetail && typeof loop.stopDetail === "object" && !Array.isArray(loop.stopDetail)
      ? (loop.stopDetail as Record<string, unknown>)
      : {};
  if (loop.stopReason === "max_turns") {
    const maxTurns = typeof detail.maxTurns === "number" ? detail.maxTurns : 8;
    return { label: `Skill 部分完成：达到 ${maxTurns} Turn 上限`, tone: "yellow" };
  }
  if (loop.stopReason === "tool_call_limit") {
    const toolName = typeof detail.toolName === "string" ? `（${detail.toolName}）` : "";
    return { label: `Skill 部分完成：达到工具调用上限${toolName}`, tone: "yellow" };
  }
  return { label: "Skill 部分完成：运行已停止", tone: "yellow" };
}
