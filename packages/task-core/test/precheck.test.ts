import { describe, expect, it } from "vitest";
import { runPrecheck } from "../src/precheck";

describe("Precheck（S13）", () => {
  it("命令成功 exit 0", async () => {
    const r = await runPrecheck({ command: 'node -e "process.exit(0)"', cwd: "/tmp" });
    expect(r.ok).toBe(true);
    expect(r.exitCode).toBe(0);
  });

  it("命令失败捕获 exit code 与输出", async () => {
    const r = await runPrecheck({
      command: "node -e \"console.error('build fail'); process.exit(2)\"",
      cwd: "/tmp",
    });
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(2);
    expect(r.output).toContain("build fail");
  });
});
