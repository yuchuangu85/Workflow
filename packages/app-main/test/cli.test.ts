import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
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
