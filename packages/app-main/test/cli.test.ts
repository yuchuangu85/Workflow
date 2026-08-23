import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { banner, tailLogs } from "../src/cli";

describe("CLI（S0 + S3）", () => {
  it("banner 包含包名与版本", () => {
    expect(banner()).toContain("@mx/app-main v0.1.0");
    expect(banner()).toContain("S0");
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
import { agentHome, workspacePaths } from "@mx/core-config";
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
