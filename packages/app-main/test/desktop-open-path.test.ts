import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { allowedDesktopPath } from "../src/desktop-open-path";

describe("desktop log folder grant", () => {
  it("allows an explicitly configured download root and its saved task folder", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-open-logs-"));
    const task = path.join(root, "MX-1"); fs.mkdirSync(task);
    expect(allowedDesktopPath(task, [root])).toBe(fs.realpathSync(task));
    expect(allowedDesktopPath(root, [root])).toBe(fs.realpathSync(root));
  });
  it("denies sibling, traversal and missing directories", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-open-logs-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-open-outside-"));
    expect(() => allowedDesktopPath(outside, [root])).toThrow();
    expect(() => allowedDesktopPath(path.join(root, "..", path.basename(outside)), [root])).toThrow();
    expect(() => allowedDesktopPath(path.join(root, "missing"), [root])).toThrow();
  });
  it("denies symlink and nested junction escapes", (context) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-open-logs-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-open-outside-"));
    fs.mkdirSync(path.join(outside, "child"));
    try { fs.symlinkSync(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir"); }
    catch { context.skip(); return; }
    expect(() => allowedDesktopPath(path.join(root, "link"), [root])).toThrow();
    expect(() => allowedDesktopPath(path.join(root, "link", "child"), [root])).toThrow();
  });
});
