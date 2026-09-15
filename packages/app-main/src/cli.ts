#!/usr/bin/env node
// CLI 形态入口（S0 空壳 + S3 logs tail 雏形；S22 shebang 供 npm bin 直接执行）。
// 其余命令体系（mcp/skill/report/diag/eval）在对应 S 步骤接入。
import * as fs from "fs";
import * as path from "path";
import { agentHome, workspacePaths } from "@jira/core-config";
import { McpConfigStore, McpManager } from "@jira/mcp-client";
import type { McpServerConfig } from "@jira/mcp-client";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { FileSink, createLogger, runWithTrace, setSpanEmitter, withSpan } from "@jira/shared-telemetry";
import { renderHtml, renderMarkdown } from "@jira/report-engine";
import { defaultReportFileName } from "@jira/report-engine";
import { SkillStore } from "@jira/skill-engine";
import {
  buildReportDataFromDb,
  createDiagHandlers,
  readConfiguredSkillProviderIds,
} from "./handlers";
import * as pkg from "../package.json";

export function banner(): string {
  return pkg.name + " v" + pkg.version + "（Jira 故障自愈 Agent：查单/分析/修复/走单全链路）";
}

export interface TailOptions {
  lines: number;
  follow: boolean;
  print: (text: string) => void;
}

// 读取目录内全部 *.log 的尾部 N 行；follow 时持续输出新增内容（日志分册 §8.1 CLI tail 雏形）。
export function tailLogs(dir: string, opts: TailOptions): void {
  const files = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".log"))
        .map((f) => path.join(dir, f))
    : [];
  if (files.length === 0) {
    opts.print("无日志文件：" + dir);
    return;
  }
  const sizes = new Map<string, number>();
  const emit = (file: string, from: number): void => {
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split("\n").filter(Boolean);
    const start = Math.max(0, lines.length - opts.lines);
    for (const line of lines.slice(start)) {
      opts.print("[" + path.basename(file) + "] " + line);
    }
    sizes.set(file, content.length);
    void from;
  };
  for (const f of files) emit(f, 0);
  if (opts.follow) {
    const tick = (): void => {
      for (const f of files) {
        const size = fs.statSync(f).size;
        const prev = sizes.get(f) ?? 0;
        if (size > prev) {
          const content = fs.readFileSync(f, "utf8").slice(prev);
          for (const line of content.split("\n").filter(Boolean))
            opts.print("[" + path.basename(f) + "] " + line);
          sizes.set(f, size);
        }
      }
    };
    setInterval(tick, 1000).unref();
  }
}

// MCP CLI 命令（MCP 分册 §3.5）：list/add/remove/test。
export function mcpCommand(args: string[], print: (t: string) => void): void {
  const store = new McpConfigStore(path.join(agentHome(), "mcp-servers.json"));
  const manager = new McpManager(store);
  manager.sync();
  if (args[0] === "list") {
    for (const s of manager.listServers()) {
      print(s.id + "\t" + s.state + "\t工具 " + s.toolsCount);
    }
    return;
  }
  if (args[0] === "add" && args[1]) {
    const cfg = JSON.parse(args[1]) as McpServerConfig;
    store.upsertServer(cfg);
    manager.sync();
    print("已添加 " + cfg.id);
    return;
  }
  if (args[0] === "remove" && args[1]) {
    store.removeServer(args[1]);
    manager.sync();
    print("已移除 " + args[1]);
    return;
  }
  if (args[0] === "test" && args[1]) {
    const cfg = JSON.parse(args[1]) as McpServerConfig;
    void manager
      .test(cfg)
      .then((r) =>
        print(
          "协议 " +
            r.protocolVersion +
            " · 工具 " +
            r.tools.length +
            " · 延迟 " +
            r.latencyMs +
            "ms",
        ),
      )
      .catch((err: Error) => print("测试失败: " + err.message));
    return;
  }
  print("用法：jira-agent mcp list | add <json> | remove <id> | test <json>");
}

// S18 Skill CLI（UI §10.3：与 UI 同源）：list / import <json> / export <id>。
export function skillCommand(args: string[], print: (t: string) => void): void {
  const home = agentHome();
  const paths = workspacePaths(home);
  const store = new SkillStore({
    userDir: paths.skills,
    stateFile: path.join(paths.root, "skills-state.json"),
    providerIds: () => readConfiguredSkillProviderIds(path.join(paths.root, "config.json")),
  });
  if (args[0] === "list") {
    for (const e of store.list()) {
      print(
        e.id + "\t" + e.bindTo + "\t" + e.level + "\t" + e.status + (e.isDefault ? "\t默认" : ""),
      );
    }
    return;
  }
  if (args[0] === "export" && args[1]) {
    print(store.export(args[1]));
    return;
  }
  if (args[0] === "import" && args[1]) {
    const content = fs.readFileSync(args[1], "utf8");
    const res = store.import(content);
    print(
      "导入 " +
        res.imported +
        " 个" +
        (res.conflicts.length > 0 ? "；冲突：" + res.conflicts.map((c) => c.id).join(",") : ""),
    );
    return;
  }
  print("用法：jira-agent skill list | import <file> | export <id>");
}

// S19 CLI：jira-agent report export --format md|html --task <taskId> --name <文件名>（主设计 N18）。
export function reportCommand(args: string[], print: (t: string) => void): void {
  if (args[0] !== "export") {
    print("用法：jira-agent report export --format md|html --task <taskId> [--name <文件名>]");
    return;
  }
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const taskId = get("--task");
  if (!taskId) {
    print("缺少 --task <taskId>");
    return;
  }
  const format = get("--format") === "html" ? "html" : "md";
  const home = agentHome();
  const paths = workspacePaths(home);
  const db = openDatabase(path.join(paths.root, "storage.db"));
  const tasks = new TaskDao(db);
  const tickets = new TicketDao(db);
  const audit = new AuditWriter(db);
  const data = buildReportDataFromDb(taskId, tasks, tickets, audit);
  if (!data) {
    print("任务不存在: " + taskId);
    db.close();
    return;
  }
  const fileName = get("--name") ?? defaultReportFileName(data.ticketKey, format);
  const destDir = path.join(paths.reports, data.ticketKey);
  fs.mkdirSync(destDir, { recursive: true });
  const full = path.join(destDir, path.basename(fileName));
  const content = format === "html" ? renderHtml(data) : renderMarkdown(data);
  fs.writeFileSync(full, content);
  audit.append({
    actor: "cli",
    action: "report.exported",
    taskId,
    payload: { format, path: full },
  });
  print("已导出: " + full);
  db.close();
}

// P2-04 CLI：与 Electron 的 diag.export 复用同一个本地结构化诊断包实现。
export function diagCommand(args: string[], print: (t: string) => void): void {
  if (args[0] !== "export") {
    print("用法：jira-agent diag export");
    return;
  }
  const home = agentHome();
  const paths = workspacePaths(home);
  fs.mkdirSync(paths.logs, { recursive: true });
  const db = openDatabase(path.join(paths.root, "storage.db"));
  try {
    const result = createDiagHandlers({
      audit: new AuditWriter(db),
      homeRoot: paths.root,
      dbPath: path.join(paths.root, "storage.db"),
      logsDir: paths.logs,
      diagDir: path.join(paths.root, "diagnostics"),
      crashDir: path.join(paths.root, "crashes"),
      actor: "cli",
    }).export();
    print("已导出诊断包: " + result.path);
    if (result.missing.length > 0) {
      print(
        "缺项: " +
          result.missing.map((item) => `${item.component}(${item.reason})`).join(", "),
      );
    }
  } finally {
    db.close();
  }
}

function dispatch(args: string[]): void {
  if (args[0] === "mcp") {
    mcpCommand(args.slice(1), (t) => console.log(t));
    return;
  }
  if (args[0] === "skill") {
    skillCommand(args.slice(1), (t) => console.log(t));
    return;
  }
  if (args[0] === "report") {
    reportCommand(args.slice(1), (t) => console.log(t));
    return;
  }
  if (args[0] === "diag") {
    diagCommand(args.slice(1), (t) => console.log(t));
    return;
  }
  if (args[0] === "logs" && args[1] === "tail") {
    const linesIdx = args.indexOf("--lines");
    const lines = linesIdx >= 0 ? Number(args[linesIdx + 1] ?? "20") : 20;
    const follow = args.includes("-f");
    const dir = workspacePaths(agentHome()).logs;
    tailLogs(dir, { lines, follow, print: (t) => console.log(t) });
    return;
  }
  console.log(banner());
  console.log(
    "用法：jira-agent mcp list|add|remove|test · jira-agent logs tail [--lines N] [-f] · jira-agent skill list|import <file>|export <id> · jira-agent report export --format md|html --task <taskId> · jira-agent diag export",
  );
}

if (typeof require !== "undefined" && require.main === module) {
  const paths = workspacePaths(agentHome());
  const sink = new FileSink({ dir: paths.logs });
  const logger = createLogger("app.cli", { fileSink: sink });
  setSpanEmitter({ emit: (span) => sink.span({ ...span }) });
  const traceId = `cli-${process.pid}-${Date.now()}`;
  void runWithTrace({ traceId }, () =>
    withSpan("cli.command", async (span) => {
      span.setAttribute("command", process.argv[2] ?? "help");
      dispatch(process.argv.slice(2));
      logger.info({ command: process.argv[2] ?? "help" }, "CLI command completed");
    }),
  )
    .catch((error: unknown) => {
      logger.error({ err: error }, "CLI command failed");
      process.exitCode = 1;
    })
    .finally(() => {
      setSpanEmitter(undefined);
      sink.close();
    });
}
