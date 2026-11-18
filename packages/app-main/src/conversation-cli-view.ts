// Read-only presentation. Selecting a conversation never sends a question or resumes a task.
import type { ConversationListPage, ConversationView } from "@jira/shared-ipc";
import type { AttachKeys } from "./fix-follow";

function terminal(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, (c) =>
    c === "\n" || c === "\t" ? c : "\\u{" + c.codePointAt(0)!.toString(16) + "}",
  );
}
export function renderConversation(view: ConversationView): string {
  const s = view.session;
  const lines = [
    `${s.ticketKey} · ${s.conversationId} · task ${s.taskId} · r${s.revision} · ${s.mode}${s.archived ? " (archived)" : ""}`,
    "Read-only. No native provider thread. A follow-up uses bounded recorded history only with --use-history.",
  ];
  for (const turn of view.turns) {
    lines.push(`#${turn.seq} [${turn.status}] ${turn.question}`);
    if (turn.answer) {
      lines.push(turn.answer.text);
      for (const ref of turn.answer.citations)
        lines.push(
          `  ${ref.kind}:${ref.id} · SHA-256 ${ref.sha256}${ref.quote ? " · " + ref.quote : ""}`,
        );
      if (turn.answer.suggestedStage)
        lines.push(
          `Review separately: ${turn.answer.suggestedStage} (not authorized or executed).`,
        );
    }
    if (turn.error) lines.push(turn.error);
  }
  if (view.nextBefore !== undefined)
    lines.push(`Older turns: chat show ${s.conversationId} --before ${view.nextBefore} --text`);
  return terminal(lines.join("\n"));
}

export async function selectConversation(
  taskId: string,
  read: (name: string, payload: Record<string, unknown>) => Promise<unknown>,
  print: (s: string) => void,
  keys?: AttachKeys,
  signal?: AbortSignal,
) {
  if (!keys)
    throw new Error("chat select requires a terminal; use chat list TASK_ID --json instead");
  let before: number | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = (await read("conversation.list", {
      taskId,
      ...(before ? { before } : {}),
      limit: 10,
    })) as ConversationListPage;
    if (!Array.isArray(page.sessions) || page.sessions.some((s) => s.taskId !== taskId))
      throw new Error("Invalid conversation list");
    if (!page.sessions.length) {
      print("No conversations. Use chat create TASK_ID to start one.");
      return;
    }
    print(
      terminal(
        page.sessions
          .map(
            (s, i) =>
              `${i + 1}) ${s.conversationId} · ${s.mode} · r${s.revision}${s.archived ? " · archived" : ""}`,
          )
          .join("\n"),
      ),
    );
    print("Select number" + (page.nextBefore ? ", n for older sessions" : "") + ", or q to quit:");
    let end: (() => void) | undefined, onAbort: (() => void) | undefined;
    let line: string;
    try {
      line = await new Promise<string>((resolve, reject) => {
        onAbort = () => reject(signal?.reason ?? new Error("Selection cancelled"));
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        end = keys(
          (v) => resolve(v.trim()),
          () => resolve("q"),
        );
      });
    } finally {
      end?.();
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    if (line === "q") return;
    if (line === "n" && page.nextBefore && (!before || page.nextBefore < before)) {
      before = page.nextBefore;
      continue;
    }
    const index = Number(line) - 1;
    if (!/^[1-9]\d*$/.test(line) || !page.sessions[index]) {
      print("Invalid selection.");
      continue;
    }
    const target = page.sessions[index].conversationId;
    const view = (await read("conversation.get", { conversationId: target })) as ConversationView;
    if (view.session.conversationId !== target || view.session.taskId !== taskId)
      throw new Error("Conversation identity changed");
    print(renderConversation(view));
    return;
  }
}
