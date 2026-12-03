#!/usr/bin/env node
// CLI 与 stdio MCP 入口；业务操作复用持久宿主，stdout 保持可机器读取。
import * as fs from "fs";
import * as path from "path";
import { agentHome, workspacePaths } from "@jira/core-config";
import { McpConfigStore } from "@jira/mcp-client";
import { TypedError } from "@jira/shared-ipc";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { FileSink, createLogger, runWithTrace, setSpanEmitter, withSpan } from "@jira/shared-telemetry";
import { renderHtml, renderMarkdown } from "@jira/report-engine";
import { defaultReportFileName } from "@jira/report-engine";
import { SkillStore } from "@jira/skill-engine";
import {
  buildReportDataFromDb,
  createDiagHandlers,
  readConfiguredReportFormat,
  readConfiguredSkillProviderIds,
  resolveReportFormat,
} from "./handlers";
import * as pkg from "../package.json";
import { ExternalHostClient } from "./external-host";
import { parseExternalGrants } from "./external-operations";
import { createInterface } from "node:readline";
import type { AttachKeys } from "./fix-follow";
import { EXTERNAL_CLI_HELP, runExternalCli } from "./external-cli";
import { serveExternalMcp } from "./external-mcp";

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
    setInterval(tick, 1000);
  }
}

// MCP CLI 命令（MCP 分册 §3.5）：list/add/remove/test。
export async function mcpCommand(args: string[], print: (t: string) => void): Promise<void> {
  const client = new ExternalHostClient(agentHome(), "cli");
  if (args[0] === "list" && args.length === 1) {
    try { print(JSON.stringify(await client.call("mcp.list", {}))); }
    catch (error) {
      if (!(error instanceof TypedError && error.code === "E_NOT_FOUND")) throw error;
      const store = new McpConfigStore(path.join(agentHome(), "mcp-servers.json"));
      print(JSON.stringify(store.load().config.servers.map(server => ({ id: server.id, state: "disconnected" }))));
    }
  } else if ((args[0] === "add" || args[0] === "test") && args.length === 2) {
    print(JSON.stringify(await client.call(`mcp.${args[0]}`, JSON.parse(args[1]) as Record<string, unknown>)));
  } else if (args[0] === "remove" && args.length === 2) {
    print(JSON.stringify(await client.call("mcp.remove", { id: args[1] })));
  } else throw new TypedError("E_VALIDATION", "用法：jira-agent mcp list | add <json> | remove <id> | test <json>");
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
    print("用法：jira-agent report export --task <taskId> [--format md|html] [--name <文件名>]");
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
  const home = agentHome();
  const paths = workspacePaths(home);
  const format = resolveReportFormat(get("--format"), readConfiguredReportFormat(paths.userConfigFile));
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

function commandFlags(args: string[], values: readonly string[], switches: readonly string[] = []): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flags.has(flag)) throw new TypedError("E_VALIDATION", `重复参数: ${flag}`);
    if (switches.includes(flag)) flags.set(flag, "true");
    else if (values.includes(flag) && args[i + 1] && !args[i + 1].startsWith("--")) flags.set(flag, args[++i]);
    else throw new TypedError("E_VALIDATION", `未知参数或缺少值: ${flag}`);
  }
  return flags;
}

export async function dispatch(args: string[], print: (text: string) => void = console.log): Promise<void> {
  if (args[0] === "host" && args[1] === "start") {
    const flags = commandFlags(args.slice(2), ["--allow", "--mcp-allow"], ["--allow-file-vault"]);
    const grants = { cli: parseExternalGrants(flags.get("--allow")), mcp: parseExternalGrants(flags.get("--mcp-allow")) };
    const { startHeadlessHost } = await import("./external-runtime");
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    let host: Awaited<ReturnType<typeof startHeadlessHost>> | undefined;
    try {
      host = await startHeadlessHost({ grants, allowFileVault: flags.has("--allow-file-vault"), onStop: stop });
      print(JSON.stringify(host.status()));
      await stopped;
      await host.close();
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    return;
  }
  if (args[0] === "mcp" && args[1] === "serve") {
    const flags = commandFlags(args.slice(2), ["--allow"]);
    const grants = parseExternalGrants(flags.get("--allow"));
    const stop = () => process.stdin.destroy();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try { await serveExternalMcp(new ExternalHostClient(agentHome(), "mcp", grants)); }
    finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    return;
  }
  const attachKeys: AttachKeys | undefined = process.stdin.isTTY && process.stdout.isTTY ?
    (onLine, detach) => {
      const lines = createInterface({ input: process.stdin,output: process.stdout });
      lines.on("line", onLine);
      lines.on("SIGINT", detach);
      lines.on("close", detach);
      return () => {
        lines.off("close", detach); lines.off("SIGINT", detach); lines.off("line", onLine);
        lines.close();
      };
    } : undefined;
  if (await runExternalCli(args, { home: agentHome(), print, attachKeys })) return;
  if (args[0] === "mcp") {
    await mcpCommand(args.slice(1), print);
    return;
  }
  if (args[0] === "skill") {
    const client = new ExternalHostClient(agentHome(), "cli");
    if (args[1] === "list" && args.length === 2) {
      try { print(JSON.stringify(await client.call("skill.list", {}))); }
      catch (error) {
        if (!(error instanceof TypedError && error.code === "E_NOT_FOUND")) throw error;
        skillCommand(["list"], print);
      }
    } else if (args[1] === "import" && args.length === 3) {
      print(JSON.stringify(await client.call("skill.import", { content: fs.readFileSync(args[2], "utf8") })));
    } else if (args[1] === "export" && args.length === 3) {
      print(JSON.stringify(await client.call("skill.export", { id: args[2] })));
    } else throw new TypedError("E_VALIDATION", "用法：jira-agent skill list | import <file> | export <id>");
    return;
  }
  if (args[0] === "report") {
    if (args[1] !== "export") throw new TypedError("E_VALIDATION", "用法：jira-agent report export --task <id> [--format md|html] [--name <file>]");
    const flags = commandFlags(args.slice(2), ["--task", "--format", "--name"], ["--json"]);
    const format = flags.get("--format");
    if (!flags.get("--task") || (format !== undefined && format !== "md" && format !== "html")) throw new TypedError("E_VALIDATION", "缺少任务 id 或报告格式无效");
    print(JSON.stringify(await new ExternalHostClient(agentHome(), "cli").call("report.export", {
      taskId: flags.get("--task"), ...(format !== undefined ? { format } : {}),
      ...(flags.has("--name") ? { fileName: flags.get("--name") } : {}),
    })));
    return;
  }
  if (args[0] === "diag") {
    if (args.length !== 2 || args[1] !== "export") throw new TypedError("E_VALIDATION", "用法：jira-agent diag export");
    print(JSON.stringify(await new ExternalHostClient(agentHome(), "cli").call("diag.export", {})));
    return;
  }
  if (args[0] === "logs" && args[1] === "tail") {
    const linesIdx = args.indexOf("--lines");
    const lines = linesIdx >= 0 ? Number(args[linesIdx + 1] ?? "20") : 20;
    const follow = args.includes("-f");
    const dir = workspacePaths(agentHome()).logs;
    if (!Number.isInteger(lines) || lines < 1 || lines > 10000) throw new TypedError("E_VALIDATION", "lines 必须在 1 到 10000 之间");
    tailLogs(dir, { lines, follow, print });
    return;
  }
  if (args.length > 0 && !["help", "--help", "-h", "--version"].includes(args[0])) throw new TypedError("E_VALIDATION", `未知命令: ${args[0]}`);
  print(banner());
  if (args[0] !== "--version") print(EXTERNAL_CLI_HELP + "\nhost start [--allow read,control,approve,configure,automatic] [--mcp-allow read,control] [--allow-file-vault]\nmcp serve [--allow read,control]\nmcp list|add|remove|test · skill list|import|export · report export --task <id> · diag export · logs tail");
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
      await dispatch(process.argv.slice(2));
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
