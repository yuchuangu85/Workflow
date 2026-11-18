// The only Jira capabilities made available to the hosted analysis are three GETs.
// Attachment identities come from that ticket's live inventory, never from client paths/URLs.
import { createHash } from "node:crypto";
import { TypedError } from "@jira/shared-ipc";
import type { JiraRestClient } from "@jira/jira-client";

type ReadOnlyJira = Pick<JiraRestClient, "getIssue" | "listAttachments" | "downloadAttachment">;
export interface JiraFixEvidence {
  ticket: { key: string; title: string; description: string };
  evidence: { id: string; text: string; sha256: string }[];
}
const MAX_TOTAL = 512 * 1024;
const MAX_FILES = 8;

export function createJiraFixEvidenceLoader(
  resolveClient: () => ReadOnlyJira | undefined,
  hostCeiling?: () => number | undefined,
) {
  return async (ticketKey: string, signal: AbortSignal): Promise<JiraFixEvidence> => {
    if (ticketKey.length > 120 || !/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(ticketKey))
      throw new TypedError("E_VALIDATION", "无效的工单号");
    const client = resolveClient();
    if (!client) throw new TypedError("E_AUTH", "未配置 Jira 只读连接；请先配置 Jira 站点与凭证");
    const options = { signal, timeoutMs: 30_000 };
    signal.throwIfAborted();
    const ticket = await client.getIssue(ticketKey, options);
    if (ticket.key !== ticketKey) throw new TypedError("E_VALIDATION", "获取的工单与请求不一致");
    if (
      Buffer.byteLength(ticket.title) > 1024 ||
      Buffer.byteLength(ticket.descriptionMd) > 16 * 1024
    )
      throw new TypedError("E_PAYLOAD_TOO_LARGE", "工单描述超出本地分析预算");
    const files = await client.listAttachments(ticketKey, options);
    if (!files.length) throw new TypedError("E_NOT_FOUND", "工单没有可供分析的日志附件");
    if (
      files.length > MAX_FILES ||
      files.some(
        (f) =>
          !/\.(?:txt|log)$/i.test(f.filename) ||
          !/^[A-Za-z0-9_-]{1,100}$/.test(f.id) ||
          !Number.isSafeInteger(f.size) ||
          f.size < 1,
      ) ||
      new Set(files.map((f) => f.id)).size !== files.length
    )
      throw new TypedError(
        "E_VALIDATION",
        "目前仅支持最多 8 个唯一、非空的 UTF-8 .log/.txt 附件；不能将部分附件当完整证据",
      );
    if (files.some((f) => f.size > 256 * 1024))
      throw new TypedError("E_PAYLOAD_TOO_LARGE", "单份日志超过 256 KiB");
    const total = files.reduce((n, f) => n + f.size, 0);
    function checkBudget() {
      signal.throwIfAborted();
      const cap = hostCeiling?.() ?? Infinity;
      if (Number.isNaN(cap) || total > MAX_TOTAL || total >= cap)
        throw new TypedError("E_PAYLOAD_TOO_LARGE", "日志大小超出免确认的本地分析预算");
    }
    const evidence: JiraFixEvidence["evidence"] = [];
    for (const file of files) {
      checkBudget();
      const bytes = await client.downloadAttachment(file.id, { ...options, maxBytes: file.size });
      if (bytes.length !== file.size)
        throw new TypedError("E_VALIDATION", "附件长度与工单清单不符");
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new TypedError("E_VALIDATION", "日志不是有效的 UTF-8 文本");
      }
      if (text.includes("\0")) throw new TypedError("E_VALIDATION", "不支持二进制日志");
      evidence.push({
        id: file.id,
        text,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
    checkBudget();
    return {
      ticket: { key: ticketKey, title: ticket.title, description: ticket.descriptionMd },
      evidence,
    };
  };
}
