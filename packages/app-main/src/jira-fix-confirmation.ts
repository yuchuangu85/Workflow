import type { AgentInteraction } from "@jira/shared-ipc";
import type { MessageBoxOptions } from "electron";

/** Only installed by the desktop owner. A renderer/CLI choice proposes a decision; it is not attestation. */
export async function confirmFixDecision(
  pending: AgentInteraction,
  allow: boolean,
  show: (options: MessageBoxOptions) => Promise<{ response: number }>,
): Promise<boolean> {
  const expires = Date.parse(pending.expiresAt);
  const remaining = expires - Date.now();
  if (
    pending.kind !== "permission" ||
    pending.state !== "pending" ||
    !pending.humanOnly ||
    !Number.isFinite(remaining) ||
    remaining <= 0
  )
    return false;
  const { response } = await show({
    type: "warning",
    title: "只读故障分析：本机模型授权",
    message: allow ? "确认允许本次模型分析？" : "确认拒绝本次模型分析？",
    detail: [
      pending.prompt,
      `运行：${pending.agentRunId}`,
      `请求：${pending.id} / r${pending.revision}`,
      `授权内容 SHA-256：${pending.intentHash}`,
      `有效期至：${pending.expiresAt}`,
    ].join("\n"),
    buttons: ["返回，暂不决定", allow ? "允许本次分析" : "拒绝本次分析"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal: AbortSignal.timeout(remaining),
  });
  return response === 1 && Date.now() < expires;
}
