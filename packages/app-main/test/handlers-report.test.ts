// S19 报告导出测试：md/html 双格式、文件名默认 JIRA-KEY、导出审计、路径安全。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { GateManager } from "@jira/task-core";
import { TaskRegistry } from "../src/task-runner";
import { createReportHandlers, buildReportData } from "../src/handlers";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-report-"));
const db = openDatabase(path.join(dir, "t.db"));
const tickets = new TicketDao(db);
const tasks = new TaskDao(db);
const audit = new AuditWriter(db);
const gate = new GateManager();

const registry = new TaskRegistry({
  tickets,
  tasks,
  audit,
  gate,
  downloadRoot: path.join(dir, "downloads"),
  sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
  onEvent: () => undefined,
  upsertTicket: (t) =>
    tickets.upsert({
      ...t,
      components: JSON.stringify(t.components),
      labels: JSON.stringify(t.labels),
      fix_versions: JSON.stringify(t.fixVersions),
      affects_versions: JSON.stringify(t.affectsVersions),
      description_md: t.descriptionMd,
      created_at: t.createdAt,
      updated_at: t.updatedAt,
    }),
});

// 任务创建前置：本地库先有该单（外键约束）。
function seedTicket(key: string): void {
  const now = new Date().toISOString();
  tickets.upsert({
    key,
    title: "工单" + key,
    type: "Bug",
    status: "Open",
    priority: "P1",
    assignee: null,
    reporter: null,
    project: "MX",
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: "",
    environment: null,
    url: null,
    created_at: now,
    updated_at: now,
  });
}

describe("report handlers（S19）", () => {
  it("export md：文件名默认 JIRA-KEY + 写盘 + 审计（验收）", async () => {
    seedTicket("MX-20");
    const runner = await registry.create("MX-20");
    const h = createReportHandlers({ registry, audit, reportsRoot: path.join(dir, "reports") });
    const res = h.export({ taskId: runner.state.id, format: "md" });
    expect(res.fileName).toBe("MX-20-analysis-report.md");
    expect(fs.existsSync(res.path)).toBe(true);
    const content = fs.readFileSync(res.path, "utf8");
    expect(content).toContain("# MX-20 分析报告");
    expect(content).toContain("## 9. 审计摘要");
    const rows = audit.query({ action: "report.exported", taskId: runner.state.id });
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });

  it("export html：自包含单文件", async () => {
    seedTicket("MX-21");
    const runner = await registry.create("MX-21");
    const h = createReportHandlers({ registry, audit, reportsRoot: path.join(dir, "reports") });
    const res = h.export({ taskId: runner.state.id, format: "html" });
    expect(res.fileName).toBe("MX-21-analysis-report.html");
    const content = fs.readFileSync(res.path, "utf8");
    expect(content.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(content).toContain("<style>");
  });

  it("自定义文件名与非法字符清洗", async () => {
    seedTicket("MX-22");
    const runner = await registry.create("MX-22");
    const h = createReportHandlers({ registry, audit, reportsRoot: path.join(dir, "reports") });
    const res = h.export({ taskId: runner.state.id, format: "md", fileName: "../evil/name.md" });
    expect(res.fileName).not.toContain("/");
    expect(res.fileName).not.toContain("..");
  });

  it("buildReportData 组装时间线与审计摘要", async () => {
    seedTicket("MX-23");
    const runner = await registry.create("MX-23");
    audit.append({
      actor: "system",
      action: "node.finished",
      taskId: runner.state.id,
      payload: { node: "N1" },
    });
    const data = buildReportData(runner, audit);
    expect(data.ticketKey).toBe("MX-23");
    expect(data.timeline.length).toBeGreaterThanOrEqual(1);
    expect(data.auditSummary.total).toBeGreaterThanOrEqual(1);
    expect(data.hypotheses).toBeDefined();
  });

  it("读取并保存报告导出路径，导出默认使用已保存目录", async () => {
    seedTicket("MX-24");
    const runner = await registry.create("MX-24");
    const configFile = path.join(dir, "config-report.json");
    const configuredRoot = path.join(dir, "custom-reports");
    fs.mkdirSync(configuredRoot, { recursive: true });
    const h = createReportHandlers({
      registry,
      audit,
      reportsRoot: path.join(dir, "fallback-reports"),
      configFile,
      selectDirectory: async () => configuredRoot,
    });

    expect(h.getConfig()).toEqual({
      root: path.join(dir, "fallback-reports"),
      configured: false,
    });
    expect(await h.selectDirectory()).toBe(configuredRoot);
    expect(h.saveConfig({ root: configuredRoot })).toEqual({
      root: configuredRoot,
      configured: true,
    });
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toMatchObject({
      workspace: { reports: { root: configuredRoot } },
    });
    expect(h.getConfig()).toEqual({ root: configuredRoot, configured: true });

    const result = h.export({ taskId: runner.state.id, format: "md" });
    expect(result.path).toBe(path.join(configuredRoot, "MX-24", result.fileName));
    expect(fs.existsSync(result.path)).toBe(true);
  });

  it("参数校验与任务不存在", () => {
    const h = createReportHandlers({ registry, audit, reportsRoot: path.join(dir, "reports") });
    expect(() => h.export({ format: "md" })).toThrow();
    expect(() => h.export({ taskId: "nope", format: "md" })).toThrow();
  });
});

it("报告导出拒绝任意目录和目录符号链接", async () => {
  seedTicket("MX-25");
  const runner = await registry.create("MX-25");
  const reportRoot = path.join(dir, "reports-secure");
  const outside = path.join(dir, "outside-reports");
  fs.mkdirSync(outside, { recursive: true });
  const h = createReportHandlers({ registry, audit, reportsRoot: reportRoot });
  expect(() => h.export({ taskId: runner.state.id, format: "md", destDir: outside })).toThrow();
  fs.mkdirSync(reportRoot, { recursive: true });
  fs.symlinkSync(outside, path.join(reportRoot, "escape"), "dir");
  expect(() => h.export({ taskId: runner.state.id, format: "md", destDir: path.join(reportRoot, "escape") })).toThrow();
  expect(fs.readdirSync(outside)).toEqual([]);
});
