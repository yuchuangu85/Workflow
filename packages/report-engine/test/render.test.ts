// 报告渲染单测（S19：md/html 双格式、转义防注入、默认文件名）。
import { describe, expect, it } from "vitest";
import { renderHtml, renderMarkdown } from "../src/render";
import { defaultReportFileName } from "../src/types";
import type { ReportData } from "../src/types";

const data: ReportData = {
  ticketKey: "MX-1234",
  generatedAt: "2026-02-04T10:00:00Z",
  task: { id: "task_x", phase: "DONE", status: "RUNNING", updatedAt: "2026-02-04T10:00:00Z" },
  ticket: {
    key: "MX-1234",
    title: "启动时偶发崩溃",
    type: "Bug",
    status: "Resolved",
    priority: "P1",
    project: "MX",
    assignee: "zhangsan",
    components: ["启动"],
  },
  evidence: {
    summary: "logcat 08:12:33 FATAL LaunchTask",
    exceptionType: ["NullPointerException"],
    stackFrames: ["LaunchTask.kt:87"],
  },
  hypotheses: ["LaunchTask 并发回调触发 NPE"],
  suspects: ["main-app:LaunchTask.kt:87"],
  plan: { summary: "加空判断保护", rootCause: "配置未就绪时被并发回调" },
  fileChanges: ["LaunchTask.kt"],
  diffStat: "+12 -3",
  verification: { verifier: "zhangsan", testResult: "12/12 通过" },
  commit: {
    branch: "fix/MX-1234",
    hash: "a1b2c3d",
    subject: "fix(MX-1234): 修复启动 NPE",
    message: "fix(MX-1234): 修复启动 NPE",
  },
  walkOrder: { transitionId: "21", status: "Resolved", previousStatus: "Verified", applied: true },
  route: { agent: "crash-agent", basis: "L1 规则" },
  timeline: [{ ts: "09:10:02", action: "system", text: "N1 拉取工单 finished" }],
  auditSummary: { total: 12, actions: [{ action: "node.finished", count: 8 }] },
};

describe("renderMarkdown（S19）", () => {
  it("九节内容齐全", () => {
    const md = renderMarkdown(data);
    expect(md).toContain("# MX-1234 分析报告");
    expect(md).toContain("## 1. 工单信息");
    expect(md).toContain("| 标题 | 启动时偶发崩溃 |");
    expect(md).toContain("## 3. 证据");
    expect(md).toContain("## 7. 走单结果");
    expect(md).toContain("## 9. 审计摘要");
    expect(md).toContain("LaunchTask 并发回调触发 NPE");
  });

  it("缺失数据回退占位", () => {
    const md = renderMarkdown({ ...data, ticket: undefined, commit: undefined });
    expect(md).toContain("（无工单数据）");
    expect(md).toContain("分支: —");
  });
});

describe("renderHtml（S19）", () => {
  it("自包含单文件 + 目录锚点", () => {
    const html = renderHtml(data);
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).toContain('href="#s3"');
    expect(html).toContain('id="s3"');
    expect(html).toContain("MX-1234 分析报告");
  });

  it("用户数据转义防注入", () => {
    const evil: ReportData = {
      ...data,
      ticket: { title: "<script>alert(1)</script>" },
    };
    const html = renderHtml(evil);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("defaultReportFileName（S19 验收：文件名默认 JIRA-KEY）", () => {
  it("默认命名", () => {
    expect(defaultReportFileName("MX-1234", "md")).toBe("MX-1234-analysis-report.md");
    expect(defaultReportFileName("WEB-88", "html")).toBe("WEB-88-analysis-report.html");
  });
});
