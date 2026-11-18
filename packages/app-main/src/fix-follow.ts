// Stateful *client* presentation: the host remains the sole task owner. No reconnect sends a write.
import { randomUUID } from "node:crypto";
import { pinFixEventPage, type FixEventPage, type FixSnapshot } from "@jira/shared-ipc";

export type FixRead = (name: string, payload: Record<string, unknown>) => Promise<unknown>;
export type AttachKeys = (onLine: (line: string) => void, detach: () => void) => () => void;
const done = new Set(["analyzed", "blocked", "failed", "cancelled", "interrupted"]);
function clean(value: string) {
  // Terminal data is not terminal control, even when a provider supplied it.
  return value.replace(
    // eslint-disable-next-line no-control-regex -- the removed ranges are intentional terminal controls
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
    " ",
  );
}
export function transportDown(error: unknown): boolean {
  const e = error as { code?: string; detail?: string } | undefined;
  return (
    !!e &&
    ["E_SERVER", "E_TIMEOUT", "E_NOT_FOUND"].includes(e.code ?? "") &&
    e.detail === "host_unavailable"
  );
}

export function createFixFollower(opts: {
  taskId: string;
  after: number;
  text: boolean;
  invoke: FixRead;
  print: (text: string) => void;
  keys?: AttachKeys;
  detach: () => void;
}) {
  let cursor = opts.after;
  let last: FixSnapshot | undefined;
  let connected = false;
  let busy = false;
  let open = true;
  let messageShown = false;
  // Cache one ambiguous command for an explicitly requested retry of that exact command only.
  let attempt: { identity: string; commandId: string } | undefined;
  const display = (value: string) => {
    if (open) opts.print(clean(value));
  };
  function commands(s: FixSnapshot) {
    const p = s.pending;
    if (p) {
      display(
        `Pending: ${p.kind} — ${p.prompt}\nRequest ${p.requestId} r${p.revision}; intent ${p.intentHash}; expires ${p.expiresAt}; confirmation ${p.confirmation}.`,
      );
      if (
        p.canRespond &&
        (!p.humanOnly || p.confirmation === "owner-native") &&
        Date.parse(p.expiresAt) > Date.now()
      ) {
        const action = p.kind === "input" ? "answer" : "permit";
        if (opts.keys) display(`Type: ${action} yes ${s.revision}  OR  ${action} no ${s.revision}`);
        display(
          `Separate command: jira-agent fix ${action} ${s.taskId} --revision ${s.revision} --request ${p.requestId} --request-revision ${p.revision} --intent ${p.intentHash} --decision CHOOSE_yes_OR_no`,
        );
      } else
        display(
          "Cannot respond from this entry. Required grant or owner-native confirmation is unavailable. No permission has been granted.",
        );
    }
    if (s.canCancel)
      display(
        opts.keys
          ? `To request cancellation: cancel ${s.revision}`
          : `Separate command: jira-agent fix cancel ${s.taskId} --revision ${s.revision}`,
      );
  }
  async function poll() {
    const s = (await opts.invoke("fix.snapshot", { taskId: opts.taskId })) as FixSnapshot;
    if (
      s?.taskId !== opts.taskId ||
      !Number.isSafeInteger(s.highWatermark) ||
      cursor > s.highWatermark
    )
      throw new Error("Invalid fix snapshot or --after cursor beyond its highWatermark");
    connected = true;
    messageShown = false;
    const changed =
      !last ||
      last.revision !== s.revision ||
      last.pending?.requestId !== s.pending?.requestId ||
      last.pending?.revision !== s.pending?.revision ||
      last.pending?.canRespond !== s.pending?.canRespond ||
      last.canCancel !== s.canCancel ||
      last.pending?.confirmation !== s.pending?.confirmation;
    if (opts.text && changed)
      display(
        `${s.ticketKey ?? ""} ${s.taskId}: ${s.phase} · revision ${s.revision} · watermark ${s.highWatermark}`,
      );
    do {
      const raw = await opts.invoke("fix.events", {
        taskId: opts.taskId,
        after: cursor,
        limit: 100,
      });
      const events = pinFixEventPage(opts.taskId, cursor, s.highWatermark, raw as FixEventPage);
      if (opts.text) {
        for (const e of events.events) display(`#${e.seq} ${e.at} ${e.type}`);
      } else opts.print(JSON.stringify({ taskId: opts.taskId, snapshot: s, events }));
      cursor = events.nextCursor; // commit only after the page reached the consumer
    } while (cursor < s.highWatermark);
    if (opts.text && changed) {
      commands(s);
      if (s.error) display(`${s.error.code}: ${s.error.message}`);
      if (s.report || s.summary) display(s.report || s.summary!);
    }
    last = s;
    return done.has(s.phase);
  }
  async function input(line: string) {
    const text = line.trim();
    if (!text || !open) return;
    if (text === "q" || text === "detach") {
      opts.detach();
      return;
    }
    const match = /^(?:(answer|permit) (yes|no)|(cancel)) ([1-9][0-9]*)$/.exec(text);
    const s = last;
    if (busy || !s || !match || Number(match[4]) !== s.revision) {
      display("No action sent. Use the command and revision from the current snapshot, or detach.");
      return;
    }
    const action = match[1] || match[3];
    const p = s.pending;
    if (
      action === "cancel"
        ? !s.canCancel
        : !p?.canRespond ||
          (p.humanOnly && p.confirmation !== "owner-native") ||
          (p.kind === "input" ? "answer" : "permit") !== action ||
          !(Date.parse(p.expiresAt) > Date.now())
    ) {
      display("No action sent. The current snapshot does not offer this action.");
      return;
    }
    const payload = {
      taskId: s.taskId,
      expectedRevision: s.revision,
      ...(action === "cancel"
        ? {}
        : {
            requestId: p!.requestId,
            requestRevision: p!.revision,
            intentHash: p!.intentHash,
            decision: match[2] === "yes",
          }),
    };
    const identity = JSON.stringify([action, payload]);
    if (attempt?.identity !== identity) attempt = { identity, commandId: randomUUID() };
    busy = true;
    try {
      const receipt = await opts.invoke("fix." + action, {
        ...payload,
        commandId: attempt.commandId,
      });
      display("Host receipt: " + JSON.stringify(receipt));
      attempt = undefined;
    } catch (error) {
      display(
        "Action not confirmed: " +
          (error instanceof Error ? error.message : String(error)) +
          ". Refreshing; no automatic replay.",
      );
    } finally {
      last = undefined;
      busy = false;
    }
  }
  if (opts.text)
    display(
      "Attached to " +
        opts.taskId +
        ". Ctrl-C detaches; it never cancels the task." +
        (opts.keys
          ? " Type detach to leave."
          : " Read-only observation; use a separate explicit command to respond."),
    );
  const unbind = opts.text
    ? opts.keys?.((line) => {
        void input(line);
      }, opts.detach)
    : undefined;
  return {
    poll,
    reconnect(error: unknown) {
      if (!connected || !transportDown(error)) return false;
      last = undefined;
      if (!messageShown && opts.text)
        display(`Disconnected; reconnecting read-only from #${cursor}. No actions replayed.`);
      messageShown = true;
      return true;
    },
    close() {
      open = false;
      unbind?.();
    },
  };
}
