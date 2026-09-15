import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { banner, diagCommand, tailLogs } from "../src/cli";

function storedZipEntries(file: string): Map<string, Buffer> {
  const bytes = fs.readFileSync(file);
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 4 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const method = bytes.readUInt16LE(offset + 8);
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    if (method !== 0) throw new Error("测试仅支持 store ZIP entry");
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = bytes.subarray(nameStart, nameStart + nameLength).toString("utf8");
    entries.set(name, bytes.subarray(dataStart, dataStart + size));
    offset = dataStart + size;
  }
  return entries;
}

describe("CLI（S0 + S3）", () => {
  it("banner 包含包名与版本", () => {
    expect(banner()).toContain("@jira/app-main v0.1.0");
    expect(banner()).toContain("Jira 故障自愈 Agent");
  });

  it("logs tail 输出目录内日志尾部", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-tail-"));
    fs.writeFileSync(path.join(dir, "main.log"), "a\nb\nc\nd\n");
    const out: string[] = [];
    tailLogs(dir, { lines: 2, follow: false, print: (t) => out.push(t) });
    expect(out).toEqual(["[main.log] c", "[main.log] d"]);
  });
});

// —— S18 skill CLI ——
import { agentHome, workspacePaths } from "@jira/core-config";
import { skillCommand } from "../src/cli";

const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), "mx-skill-cli-home-"));
const origHome = process.env.MX_AGENT_HOME;

describe("CLI skill 命令（S18）", () => {
  beforeAll(() => {
    process.env.MX_AGENT_HOME = cliHome;
  });
  afterAll(() => {
    if (origHome === undefined) delete process.env.MX_AGENT_HOME;
    else process.env.MX_AGENT_HOME = origHome;
  });

  it("list 输出内置 skill 与默认标记", () => {
    const out: string[] = [];
    skillCommand(["list"], (t) => out.push(t));
    const commit = out.find((l) => l.startsWith("commit.conventional"));
    expect(commit).toContain("默认");
    expect(commit).toContain("builtin");
  });

  it("import 文件导入（冲突清单）", () => {
    const paths = workspacePaths(agentHome());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-skill-cli-"));
    fs.writeFileSync(
      path.join(dir, "custom.json"),
      JSON.stringify({
        skillManifest: 1,
        id: "commit.cli",
        name: "CLI 导入",
        version: "1.0.0",
        bindTo: "n12.commit",
        prompt: "cli: $plan.summary",
        variables: { summary: "$plan.summary" },
        rules: [],
      }),
    );
    // 隔离：使用临时 MX_AGENT_HOME 会影响 agentHome()，改用真实工作区但唯一 id。
    void paths;
    const out: string[] = [];
    skillCommand(["import", path.join(dir, "custom.json")], (t) => out.push(t));
    expect(out[0]).toContain("导入 1 个");
    // 再次导入同名 → 冲突
    const out2: string[] = [];
    skillCommand(["import", path.join(dir, "custom.json")], (t) => out2.push(t));
    expect(out2[0]).toContain("冲突：commit.cli");
  });

  it("export 输出 manifest JSON", () => {
    const out: string[] = [];
    skillCommand(["export", "commit.conventional"], (t) => out.push(t));
    expect(JSON.parse(out.join("")).id).toBe("commit.conventional");
  });
});

// —— S19 report CLI ——
import { reportCommand } from "../src/cli";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";

describe("CLI report 命令（S19）", () => {
  beforeAll(() => {
    process.env.MX_AGENT_HOME = cliHome;
  });
  afterAll(() => {
    if (origHome === undefined) delete process.env.MX_AGENT_HOME;
    else process.env.MX_AGENT_HOME = origHome;
  });

  it("export 从持久化任务导出 md", () => {
    // 先造一条任务与工单数据（DB 路径 = cliHome/storage.db）。
    const db = openDatabase(path.join(cliHome, "storage.db"));
    const nowIso = new Date().toISOString();
    new TicketDao(db).upsert({
      key: "MX-30",
      title: "CLI 报告单",
      type: "Bug",
      status: "Resolved",
      priority: null,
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
      created_at: nowIso,
      updated_at: nowIso,
    });
    new TaskDao(db).upsert({
      id: "task_cli_1",
      ticket_key: "MX-30",
      phase: "DONE",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      created_at: nowIso,
      updated_at: nowIso,
    });
    new AuditWriter(db).append({
      actor: "system",
      action: "node.finished",
      taskId: "task_cli_1",
      payload: {},
    });
    db.close();
    const out: string[] = [];
    reportCommand(["export", "--format", "md", "--task", "task_cli_1"], (t) => out.push(t));
    expect(out[0]).toContain("已导出:");
    expect(out[0]).toContain("MX-30-analysis-report.md");
    expect(fs.existsSync(out[0].replace("已导出: ", ""))).toBe(true);
  });
});

describe("CLI diag 命令（P2-04）", () => {
  beforeAll(() => {
    process.env.MX_AGENT_HOME = cliHome;
  });
  afterAll(() => {
    if (origHome === undefined) delete process.env.MX_AGENT_HOME;
    else process.env.MX_AGENT_HOME = origHome;
  });

  it("export 复用本地结构化诊断包并报告缺项", () => {
    const paths = workspacePaths(agentHome());
    fs.mkdirSync(paths.logs, { recursive: true });
    fs.writeFileSync(path.join(paths.logs, "main.log"), "Bearer abcdefghijklmnop\n");
    const out: string[] = [];

    diagCommand(["export"], (text) => out.push(text));

    expect(out[0]).toMatch(/^已导出诊断包: /);
    const exported = out[0]!.replace("已导出诊断包: ", "");
    expect(exported.endsWith(".zip")).toBe(true);
    const entries = storedZipEntries(exported);
    const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8")) as {
      remoteUpload: { enabled: boolean };
    };
    expect(manifest.remoteUpload.enabled).toBe(false);
    expect(entries.get("logs/main.log")!.toString("utf8")).not.toContain("abcdefghijklmnop");
    expect(out.some((line) => line.startsWith("缺项: "))).toBe(true);
  });
});
