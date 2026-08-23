// CLI 形态入口（S0 空壳 + S3 logs tail 雏形）。
// 其余命令体系（mcp/skill/report/diag/eval）在对应 S 步骤接入。
import * as fs from "fs";
import * as path from "path";
import { agentHome, workspacePaths } from "@mx/core-config";
import { McpConfigStore, McpManager } from "@mx/mcp-client";
import type { McpServerConfig } from "@mx/mcp-client";
import { SkillStore } from "@mx/skill-engine";
import * as pkg from "../package.json";

export function banner(): string {
  return pkg.name + " v" + pkg.version + "（S0 空壳：三形态骨架已就绪）";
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

function main(args: string[]): void {
  if (args[0] === "mcp") {
    mcpCommand(args.slice(1), (t) => console.log(t));
    return;
  }
  if (args[0] === "skill") {
    skillCommand(args.slice(1), (t) => console.log(t));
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
    "用法：jira-agent mcp list|add|remove|test · jira-agent logs tail [--lines N] [-f] · jira-agent skill list|import <file>|export <id>",
  );
}

if (typeof require !== "undefined" && require.main === module) {
  main(process.argv.slice(2));
}
