// 报告渲染（Markdown / 自包含 HTML 单文件，UI §7.5 + 主设计 N18）。
// 所有用户数据经 esc 转义（防注入；HTML 上下文）。
import type { ReportData } from "./types";

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function str(v: unknown, fallback = "—"): string {
  if (v === undefined || v === null || v === "") return fallback;
  if (Array.isArray(v)) return v.length > 0 ? v.join(", ") : fallback;
  return String(v);
}

function kvTable(rows: Array<[string, unknown]>): string[] {
  const lines: string[] = [];
  for (const [k, v] of rows) {
    if (v === undefined || v === null) continue;
    lines.push("| " + k + " | " + str(v).replace(/\|/g, "\\|") + " |");
  }
  return lines;
}

function mdSection(n: number, title: string, body: string[]): string {
  return "#".repeat(n) + " " + title + "\n\n" + body.join("\n") + "\n";
}

export function renderMarkdown(data: ReportData): string {
  const parts: string[] = [];
  parts.push("# " + data.ticketKey + " 分析报告");
  parts.push("");
  parts.push(
    "> 生成时间：" + data.generatedAt + " · 任务 " + data.task.id + " · 状态 " + data.task.status,
  );
  parts.push("");
  const t = data.ticket ?? {};
  const ticketRows = kvTable([
    ["单号", t.key],
    ["标题", t.title],
    ["类型", t.type],
    ["Jira 状态", t.status],
    ["优先级", t.priority],
    ["项目", t.project],
    ["组件", t.components],
    ["指派人", t.assignee],
    ["报告人", t.reporter],
    ["环境", t.environment],
    ["链接", t.url],
  ]);
  parts.push(
    mdSection(
      2,
      "1. 工单信息",
      ticketRows.length > 0 ? ["| 字段 | 值 |", "|---|---|", ...ticketRows] : ["（无工单数据）"],
    ),
  );
  const hyp = data.hypotheses?.length ? data.hypotheses : ["（无记录）"];
  parts.push(
    mdSection(2, "2. 分析结论", [
      "路由 Agent: " + str(data.route?.agent) + "（" + str(data.route?.basis) + "）",
      "",
      "根因假设:",
      ...hyp.map((h) => "- " + h),
    ]),
  );
  const ev = data.evidence ?? {};
  parts.push(
    mdSection(2, "3. 证据", [
      "证据摘要: " + str(ev.summary),
      "异常类型: " + str(ev.exceptionType),
      "错误码: " + str(ev.errorCodes),
      "关键字: " + str(ev.keywords),
      "堆栈帧: " + str(ev.stackFrames),
    ]),
  );
  parts.push(
    mdSection(2, "4. 修复方案与变更", [
      "方案摘要: " + str(data.plan?.summary),
      "根因结论: " + str(data.plan?.rootCause),
      "改动文件: " + str(data.fileChanges?.length ? data.fileChanges : data.plan?.files),
      "diff 统计: " + str(data.diffStat),
      "嫌疑点: " + str(data.suspects?.length ? data.suspects : "（无记录）"),
    ]),
  );
  const v = data.verification ?? {};
  parts.push(
    mdSection(2, "5. 验证结论", [
      "验证人: " + str(v.verifier),
      "构建结果: " + str(v.buildResult),
      "测试结果: " + str(v.testResult),
      "diff 复核: " + str(v.diffReviewed),
    ]),
  );
  const c = data.commit ?? {};
  parts.push(
    mdSection(2, "6. 提交", [
      "分支: " + str(c.branch),
      "hash: " + str(c.hash),
      "提交标题: " + str(c.subject),
      "提交说明:",
      "```",
      str(c.message),
      "```",
    ]),
  );
  const w = data.walkOrder ?? {};
  parts.push(
    mdSection(2, "7. 走单结果", [
      "目标流转: " + str(w.transitionId),
      "Jira 新状态: " + str(w.status),
      "走单前状态: " + str(w.previousStatus),
      "状态已变更: " + str(w.applied),
    ]),
  );
  parts.push(
    mdSection(
      2,
      "8. 时间线",
      data.timeline.length > 0
        ? data.timeline.map((e) => "- " + e.ts + " [" + e.action + "] " + e.text)
        : ["（无记录）"],
    ),
  );
  parts.push(
    mdSection(2, "9. 审计摘要", [
      "审计事件总数: " + data.auditSummary.total,
      ...data.auditSummary.actions.map((a) => "- " + a.action + ": " + a.count),
    ]),
  );
  return parts.join("\n") + "\n";
}
function htmlSection(id: string, title: string, bodyHtml: string): string {
  return (
    "<section>\n" + '<h2 id="' + id + '">' + esc(title) + "</h2>\n" + bodyHtml + "\n</section>"
  );
}

export function renderHtml(data: ReportData): string {
  const t = data.ticket ?? {};
  const ev = data.evidence ?? {};
  const c = data.commit ?? {};
  const w = data.walkOrder ?? {};
  const hyp = data.hypotheses?.length ? data.hypotheses : ["（无记录）"];
  const toc = [
    "1. 工单信息",
    "2. 分析结论",
    "3. 证据",
    "4. 修复方案与变更",
    "5. 验证结论",
    "6. 提交",
    "7. 走单结果",
    "8. 时间线",
    "9. 审计摘要",
  ]
    .map((s, i) => '<li><a href="#s' + (i + 1) + '">' + esc(s) + "</a></li>")
    .join("");
  const ticketRows = kvTable([
    ["单号", t.key],
    ["标题", t.title],
    ["类型", t.type],
    ["Jira 状态", t.status],
    ["优先级", t.priority],
    ["项目", t.project],
    ["指派人", t.assignee],
    ["报告人", t.reporter],
    ["环境", t.environment],
  ]);
  const ticketHtml =
    "<table><tbody>" +
    ticketRows
      .map(
        (row) =>
          "<tr>" +
          row
            .replace(/^\| /, "")
            .replace(/ \|$/, "")
            .split(" | ")
            .map((cell) => "<td>" + esc(cell) + "</td>")
            .join("") +
          "</tr>",
      )
      .join("") +
    "</tbody></table>";
  const body =
    htmlSection("s1", "1. 工单信息", ticketHtml) +
    htmlSection(
      "s2",
      "2. 分析结论",
      "<p>路由 Agent: " +
        esc(data.route?.agent) +
        "</p><ul>" +
        hyp.map((h) => "<li>" + esc(h) + "</li>").join("") +
        "</ul>",
    ) +
    htmlSection(
      "s3",
      "3. 证据",
      "<p>摘要: " + esc(ev.summary) + "</p><p>堆栈: " + esc(ev.stackFrames) + "</p>",
    ) +
    htmlSection(
      "s4",
      "4. 修复方案与变更",
      "<p>方案: " +
        esc(data.plan?.summary) +
        "</p><p>改动文件: " +
        esc(data.fileChanges?.length ? data.fileChanges : data.plan?.files) +
        "</p><p>diff: " +
        esc(data.diffStat) +
        "</p>",
    ) +
    htmlSection(
      "s5",
      "5. 验证结论",
      "<p>测试结果: " + esc(data.verification?.testResult) + "</p>",
    ) +
    htmlSection(
      "s6",
      "6. 提交",
      "<p>分支: " +
        esc(c.branch) +
        " · hash: " +
        esc(c.hash) +
        "</p><pre>" +
        esc(c.message) +
        "</pre>",
    ) +
    htmlSection("s7", "7. 走单结果", "<p>Jira 新状态: " + esc(w.status) + "</p>") +
    htmlSection(
      "s8",
      "8. 时间线",
      "<ul>" +
        data.timeline
          .map((e) => "<li>" + esc(e.ts) + " [" + esc(e.action) + "] " + esc(e.text) + "</li>")
          .join("") +
        "</ul>",
    ) +
    htmlSection("s9", "9. 审计摘要", "<p>审计事件总数: " + data.auditSummary.total + "</p>");
  return [
    "<!DOCTYPE html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8" />',
    "<title>" + esc(data.ticketKey + " 分析报告") + "</title>",
    "<style>",
    "body{font-family:system-ui,-apple-system,sans-serif;margin:24px auto;max-width:860px;line-height:1.6;color:#222}",
    "h1{border-bottom:2px solid #1565c0;padding-bottom:8px}",
    "h2{margin-top:24px;border-left:4px solid #1565c0;padding-left:8px}",
    "table{border-collapse:collapse;width:100%}",
    "td,th{border:1px solid #ddd;padding:6px 10px}",
    "pre{background:#f5f5f5;padding:10px;border-radius:6px;overflow:auto}",
    "nav ul{columns:2;list-style:none;padding:0}",
    "</style>",
    "</head>",
    "<body>",
    "<h1>" + esc(data.ticketKey + " 分析报告") + "</h1>",
    '<p style="color:#888">生成时间: ' +
      esc(data.generatedAt) +
      " · 任务 " +
      esc(data.task.id) +
      " · 状态 " +
      esc(data.task.status) +
      "</p>",
    "<nav><ul>" + toc + "</ul></nav>",
    body,
    "</body>",
    "</html>",
  ].join("\n");
}
