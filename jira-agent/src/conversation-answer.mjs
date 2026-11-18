// Pure projection of one public analysis. History can select a topic, never supply new facts.
// This module has no IO, task service, command dispatch, model or credential capability.
import { createHash } from "node:crypto";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const validEvidence = (e) =>
  e &&
  typeof e.id === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(e.id) &&
  /^[a-f0-9]{64}$/.test(e.sha256);
const following =
  /接着|继续|刚才|上[一面]|这[个段条份]|它|那[个条份]|详细|再说|为什么|然后|\b(it|that|these|those|elaborate|continue|why|previous|more|follow.up)\b/i;
const unrelated = /天气|诗歌|写首诗|讲笑话|\b(weather|poem|joke)\b/i;
const unhandledWrite =
  /部署|推送|删(?:除|掉)|运行命令|执行命令|发布|\b(push|deploy|release|delete|run (?:a |the )?(?:shell|command)|execute (?:a |the )?command)\b/i;
const phases = new Set([
  "queued",
  "analyzing",
  "needs_input",
  "needs_permission",
  "cancelling",
  "analyzed",
  "blocked",
  "failed",
  "cancelled",
  "interrupted",
]);
const namedRange = /(?<![\w.-])([\w.-]+):([1-9]\d{0,7})-([1-9]\d{0,7})(?![\w.-])/g;
function intent(q) {
  if (/走单|流转|\b(transition|resolve(?:\s+the)?\s+(?:ticket|issue))\b/i.test(q))
    return "transition";
  if (/提交|发(?:布)?评论|写评论|修复记录|\b(commit|post a comment|deliver)\b/i.test(q))
    return "deliver";
  if (
    /修(?:复|理|改)(?:此|这|它|一下|该|吧|问题)|(?:帮我|请|立即|开始)修(?:复|一下)|修一下|改代码|应用补丁|生成补丁|^修复(?:\s|[!！。]?$)|^打补丁|\b(?:fix|repair)\s+(?:it\b|this\b|the\b|[a-z][\w]+-\d+)|\bapply (?:the |a )?patch\b/i.test(
      q,
    )
  )
    return "repair";
}
function topic(q) {
  if (
    /证据|依据|引用|日志|附件|行号|哪[段行]|\b(cite|citations?|sources?|attachments?|logs?|evidence|lines?|references?|hash)\b/i.test(
      q,
    )
  )
    return "evidence";
  if (/时序|时间线|先后|过程|\b(timeline|order|sequence)\b/i.test(q)) return "timeline";
  if (
    /缺口|局限|限制|复现|置信|没有|未知|还缺|验证|\b(limitations?|unknowns?|missing|confidence|reproduc\w*|verify|verified|uncertain)\b/i.test(
      q,
    )
  )
    return "limits";
  if (/状态|进度|卡住|阻塞|\b(status|phase|progress|blocked|waiting)\b/i.test(q)) return "status";
  if (
    /结论|根因|原因|诊断|报告|分析|摘要|\b(report|root cause|finding|analysis|summary|summarize|happen\w*|crash|explain)\b/i.test(
      q,
    )
  )
    return "summary";
}
function references(line) {
  return Array.from(line.matchAll(namedRange), ([, id, first, last]) => ({
    id,
    first: Number(first),
    last: Number(last),
  }));
}
const cite = (e) => ({ kind: "evidence", id: e.id, sha256: e.sha256 });

export function conversationAnswerPlan({ snapshot, question, history = [] }) {
  if (
    typeof question !== "string" ||
    !question.trim() ||
    Buffer.byteLength(question) > 8192 ||
    !snapshot ||
    !phases.has(snapshot.phase) ||
    !Array.isArray(history)
  )
    throw Error("Invalid bounded conversation input");
  const english = !/[\u3400-\u9fff]/u.test(question);
  const tr = (zh, en) => (english ? en : zh);
  const choices = [];
  const direct = (text, stage) => ({
    choices,
    direct: { text, citations: [], ...(stage ? { suggestedStage: stage } : {}) },
  });
  const gap = () =>
    direct(
      tr(
        "当前工单快照没有与此问题匹配的可核验条目；不能补造日志、时间线或根因。",
        "This task's snapshot has no verifiable entry for that question; no log, timeline or root cause can be inferred.",
      ),
    );
  const push = (kind, text, citations = []) =>
    choices.push({ key: "f" + choices.length, kind, text, citations });
  const ev = (snapshot.evidence ?? []).filter(validEvidence).slice(0, 32);
  if (
    snapshot.ticketKey &&
    Array.from(
      question.matchAll(/(?<![A-Za-z0-9_-])([A-Z][A-Z0-9_]+-[1-9]\d*)(?![A-Za-z0-9_-])/g),
      (m) => m[1],
    ).some((k) => k !== snapshot.ticketKey && !ev.some((e) => e.id === k))
  )
    return gap();
  if (unhandledWrite.test(question))
    return direct(
      tr(
        "会话不能执行此操作；不会调用任何工具、推送或发布。",
        "This conversation cannot perform that operation. No tools, push or release are available.",
      ),
    );
  const handoff = intent(question);
  if (handoff)
    return direct(
      tr(
        "这是对业务写入的请求。会话不会执行或批准它；请在任务的受控写入审阅中检查具体范围。",
        "This is a request for a business change. This conversation neither executes nor approves it. Inspect the exact scope in the task's controlled write review.",
      ),
      handoff,
    );
  if (unrelated.test(question)) return gap();

  const words = (question.match(/[A-Za-z0-9][\w.-]*/g) ?? []).map((w) =>
    ev.some((e) => e.id === w) ? w : w.replace(/\.+$/, ""),
  );
  const explicit = ev.filter((e) => words.includes(e.id));
  // Questions may name a complete report range or a single line. Check the requested
  // span against the indexed ranges; an attachment digest alone cannot answer it.
  const requested = Array.from(
    question.matchAll(/(?<![\w.-])([\w.-]+):(\d+)(?:-(\d+))?(?![\w-]|\.\w)/g),
    ([, id, first, last]) => ({ id, first: Number(first), last: Number(last ?? first) }),
  );
  const namedIds = [
    ...words.filter((w) => /^log-[A-Za-z0-9][\w.-]*$/.test(w)),
    ...Array.from(
      question.matchAll(/(?:附件|日志|\b(?:attachment|log)\b)\s*#?\s*(\d+)(?![\w.-])/gi),
      (m) => m[1],
    ),
    ...requested.map((r) => r.id),
  ];
  if (
    namedIds.some((rid) => !ev.some((e) => e.id === rid)) ||
    requested.some((r) => !Number.isSafeInteger(r.last) || r.first < 1 || r.first > r.last)
  )
    return gap();
  const completed = history
    .filter((t) => t.status === "completed" && typeof t.question === "string")
    .slice(-8);
  const prev = completed.at(-1);
  const prevRefs = prev?.answer?.citations.filter((c) => c.kind === "evidence") ?? [];
  const isFollow = following.test(question);
  const focused = explicit.length
    ? explicit
    : isFollow
      ? ev.filter((e) => prevRefs.some((c) => c.id === e.id && c.sha256 === e.sha256))
      : [];
  if (!explicit.length && isFollow && prevRefs.length && !focused.length) return gap();
  const mode =
    topic(question) ??
    (isFollow
      ? completed
          .toReversed()
          .map((t) => topic(t.question))
          .find(Boolean)
      : undefined) ??
    (focused.length ? "evidence" : undefined);
  if (!mode) return gap();
  const report =
    typeof snapshot.report === "string" && Buffer.byteLength(snapshot.report) <= 32768
      ? snapshot.report
      : "";
  if (mode === "status" || snapshot.phase !== "analyzed") {
    const err = /^[A-Z_]{1,64}$/.test(snapshot.error?.code ?? "")
      ? " (" + snapshot.error.code + ")"
      : "";
    push(
      "status",
      tr(`本次分析状态：${snapshot.phase}${err}。`, `Analysis phase: ${snapshot.phase}${err}.`),
    );
    if (!report && !ev.length)
      push(
        "limits",
        tr(
          "当前快照没有已核验的报告或证据引用，不能确认原因。",
          "This snapshot has no verified report or evidence references; a cause cannot be established.",
        ),
      );
    return { choices };
  }
  const digest = sha(report);
  const reportRef = (line) => ({
    kind: "report",
    id: "report",
    sha256: digest,
    ...(Buffer.byteLength(line) <= 512 ? { quote: line } : {}),
  });
  const lines = report.split(/\r?\n/).filter((l) => l.trim() && Buffer.byteLength(l) <= 1536);
  const selected =
    mode === "timeline"
      ? lines.filter((l) => /时间线|timeline|chronolog/i.test(l))
      : mode === "limits"
        ? lines.filter((l) =>
            /限制|缺口|尚不能|未独立|未验证|不足|limit|unknown|cannot|not (?:verified|confirmed)/i.test(
              l,
            ),
          )
        : mode === "evidence"
          ? lines.filter((l) => /\[[^\]]+\]|候选证据|evidence|citation/i.test(l))
          : lines.filter(
              (l) =>
                l === snapshot.summary ||
                /候选证据|finding|candidate|evidence|exception|error/i.test(l),
            );
  const covered = new Set();
  for (const line of selected) {
    if (choices.length === 8) break;
    const ranges = references(line);
    // Do not render stale report lines referencing an unregistered attachment.
    if (ranges.length > 8 || ranges.some((r) => r.first > r.last || !ev.some((e) => e.id === r.id)))
      continue;
    if (focused.length && !ranges.some((r) => focused.some((e) => e.id === r.id))) continue;
    if (requested.length) {
      const hits = requested.filter((q) =>
        ranges.some((r) => r.id === q.id && r.first <= q.first && r.last >= q.last),
      );
      if (!hits.length) continue;
      for (const q of hits) covered.add(q);
    }
    const refs = ev.filter((e) => ranges.some((r) => r.id === e.id)).map(cite);
    push(mode, tr("报告记载：", "The report records: ") + line, [reportRef(line), ...refs]);
  }
  if (covered.size !== requested.length) return gap(); // An attachment index is not proof of a specific line.
  if (mode === "evidence" || focused.length) {
    for (const e of (focused.length ? focused : ev).slice(0, 4)) {
      if (choices.some((c) => c.citations.some((r) => r.kind === "evidence" && r.id === e.id)))
        continue;
      push(
        "evidence",
        tr(
          `已登记证据 ${e.id}，SHA-256：${e.sha256}。这是索引，不是原始日志内容。`,
          `Registered evidence ${e.id}, SHA-256: ${e.sha256}. This is an index entry, not the raw log.`,
        ),
        [cite(e)],
      );
    }
  }
  return choices.length ? { choices } : gap();
}

export function renderConversationAnswer(plan, selected) {
  if (plan.direct) return plan.direct;
  const keys = selected ?? plan.choices.slice(0, 3).map((x) => x.key);
  if (
    !Array.isArray(keys) ||
    keys.length < 1 ||
    keys.length > 3 ||
    new Set(keys).size !== keys.length ||
    !keys.every((k) => typeof k === "string" && plan.choices.some((x) => x.key === k))
  )
    throw Error("Invalid fact selection");
  const chosen = keys.map((k) => plan.choices.find((x) => x.key === k));
  const citations = [
    ...new Map(chosen.flatMap((x) => x.citations).map((c) => [JSON.stringify(c), c])).values(),
  ];
  return { text: chosen.map((x) => x.text).join("\n"), citations };
}
export function offlineConversationAnswer(input) {
  return renderConversationAnswer(conversationAnswerPlan(input));
}
