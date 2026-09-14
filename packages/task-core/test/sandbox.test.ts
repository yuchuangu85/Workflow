import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { FileSandbox, isSafeExtractPath } from "../src/sandbox";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-sb-"));

describe("FileSandbox（S13）", () => {
  it("白名单内写入 ok；越界拒（E_SANDBOX_DENIED）", () => {
    const sb = new FileSandbox([root]);
    sb.write("src/a.kt", "x");
    expect(fs.readFileSync(path.join(root, "src/a.kt"), "utf8")).toBe("x");
    expect(() => sb.write("../outside.kt", "x")).toThrow();
    expect(() => sb.write(".git/config", "x")).toThrow();
  });

  it("符号链接逃逸被拒", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mx-out-"));
    const link = path.join(root, "linkdir");
    fs.symlinkSync(outside, link, "dir");
    const sb = new FileSandbox([root]);
    expect(() => sb.write(path.join("linkdir", "evil.kt"), "x")).toThrow();
  });

  it("zip-slip 路径校验", () => {
    expect(isSafeExtractPath("a/b.log")).toBe(true);
    expect(isSafeExtractPath("../evil")).toBe(false);
    expect(isSafeExtractPath("/abs/evil")).toBe(false);
  });
});

it("拒绝同前缀目录、绝对路径、反斜杠父级路径和文件符号链接", () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mx-sb-prefix-out-"));
  const sibling = root + "-repository";
  fs.mkdirSync(sibling, { recursive: true });
  const sb = new FileSandbox([root]);
  expect(() => sb.write(path.join("..", path.basename(sibling), "evil"), "x")).toThrow();
  expect(() => sb.write(sibling, "x")).toThrow();
  expect(() => sb.write(path.join(outside, "evil"), "x")).toThrow();
  const link = path.join(root, "linked-file");
  fs.symlinkSync(path.join(outside, "real.txt"), link);
  expect(() => sb.read("linked-file")).toThrow();
  expect(() => sb.write("linked-file", "x")).toThrow();
});
