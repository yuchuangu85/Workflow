import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  conversationAnswerPlan,
  offlineConversationAnswer,
  renderConversationAnswer,
} from "../src/conversation-answer.mjs";

const sha = (v) => createHash("sha256").update(v).digest("hex");
const evidence = ["log-8", "log-88", "125"].map((id) => ({
  id,
  sha256: sha(id),
  text: "private raw attachment",
}));
const summary = "Crash 分析：已核验候选引用。尚不能确认业务根因。";
const lines = [
  summary,
  "- Crash 候选证据：Java FATAL EXCEPTION [log-8:1-1]",
  "- Crash 候选证据：java.lang.IllegalStateException [log-88:2-4, 125:1-2]",
  "时间线条目 1 [log-8:1-1]",
  "时间线条目 2 [log-88:2-4]",
  "限制：未独立验证源码归属、进程退出或真实设备复现；仅报告经核验的证据引用。",
];
const snapshot = {
  ticketKey: "MX-123",
  phase: "analyzed",
  evidence,
  summary,
  report: lines.join("\n"),
  pending: { prompt: "private approval prompt" },
  error: { message: "private error detail" },
};
function ask(question, history = [], other = {}) {
  return offlineConversationAnswer({ snapshot: { ...snapshot, ...other }, question, history });
}

test("an exact line citation binds the original report and only its actual attachment IDs, never private text", () => {
  const a = ask("引用 log-88:3-3 的日志");
  assert.ok(a.text.includes(lines[2]));
  assert.ok(!a.text.includes(lines[1]));
  assert.deepEqual(a.citations, [
    { kind: "report", id: "report", sha256: sha(snapshot.report), quote: lines[2] },
    ...evidence.slice(1).map(({ id, sha256 }) => ({ kind: "evidence", id, sha256 })),
    { kind: "report", id: "report", sha256: sha(snapshot.report), quote: lines[4] },
  ]);
  assert.doesNotMatch(JSON.stringify(a), /private|raw attachment/);
  for (const [q, contain] of [
    ["当前状态", "analyzed"],
    ["时间线", lines[3]],
    ["还有什么限制？", lines[5]],
    ["summary", summary],
  ])
    assert.ok(ask(q).text.includes(contain));
});
test("completed history can recover a topic and current references, but never propagate removed data or an old SHA", () => {
  const old = {
    status: "completed",
    question: "解释日志 log-8",
    answer: { ...ask("解释日志 log-8"), text: "private prior model output" },
  };
  const follow = ask("能再说说它吗？", [
    old,
    { status: "failed", question: "private prior failed turn", answer: { citations: [] } },
  ]);
  assert.ok(follow.text.includes("log-8:1-1"));
  assert.doesNotMatch(JSON.stringify(follow), /log-88|private prior/);
  const changed = ask("more about it", [old], {
    evidence: [{ ...evidence[0], sha256: sha("different bytes") }, ...evidence.slice(1)],
  });
  assert.deepEqual(changed.citations, []);
  assert.match(changed.text, /no verifiable/);
  assert.deepEqual(ask("换工单，解释 OTHER-123 的日志", [old]).citations, []);
});
test("unknown attachments, unknown ranges and empty evidence do not substitute unrelated report lines", () => {
  for (const q of [
    "log-999 的日志",
    "附件 199 的证据",
    "evidence log-88:6-7",
    "evidence log-88:7.",
    "引用 log-8:2-1",
    "evidence log-8:0",
    "evidence log-8:1 and log-88:99",
    "unrelated geography question",
  ])
    assert.deepEqual(ask(q).citations, []);
  assert.deepEqual(ask("哪段日志", [], { evidence: [], report: "" }).citations, []);
  assert.ok(ask("evidence log-88:3.").text.includes(lines[2]));
});
test("business writes have data-only review hints; unsupported writes do not suggest delivery or transition", () => {
  for (const [q, stage] of [
    ["修复它", "repair"],
    ["fix MX-123", "repair"],
    ["帮我修一下", "repair"],
    ["commit that patch", "deliver"],
    ["请发评论", "deliver"],
    ["将它走单", "transition"],
    ["transition the ticket", "transition"],
  ]) {
    const a = ask(q);
    assert.deepEqual(Object.keys(a).sort(), ["citations", "suggestedStage", "text"]);
    assert.equal(a.suggestedStage, stage);
    assert.deepEqual(a.citations, []);
  }
  for (const q of ["删除文件", "run a shell command", "请推送并发布"]) {
    const p = conversationAnswerPlan({ snapshot, question: q });
    assert.ok(p.direct);
    assert.deepEqual(p.choices, []);
    assert.equal(p.direct.suggestedStage, undefined);
  }
  assert.equal(ask("有哪些修复建议？").suggestedStage, undefined);
});
test("malicious or ambiguous model selections cannot introduce facts or execute an action", () => {
  const plan = conversationAnswerPlan({ snapshot, question: "证据" });
  for (const keys of [
    [],
    ["f1000"],
    ["f0", "f0"],
    ["f0", "f1", "f2", "f3"],
    ["__proto__"],
    [{}],
    { command: "deliver" },
  ])
    assert.throws(() => renderConversationAnswer(plan, keys), /Invalid fact/);
  const a = renderConversationAnswer(plan, ["f1"]);
  assert.ok(a.text.includes(lines[2]));
  assert.equal(a.suggestedStage, undefined);
});
