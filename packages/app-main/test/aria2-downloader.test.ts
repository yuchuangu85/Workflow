import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Aria2Downloader, resolveAria2Binary } from "../src/aria2-downloader";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aria2-test-"));
});

afterEach(() => {
  delete process.env.MX_ARIA2C;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("resolveAria2Binary", () => {
  it("MX_ARIA2C 指向不存在的路径时返回 null", async () => {
    process.env.MX_ARIA2C = path.join(tmpDir, "nope-aria2c");
    expect(await resolveAria2Binary()).toBeNull();
  });

  it("MX_ARIA2C 指向存在的文件时返回该路径并补上执行位", async () => {
    const fake = path.join(tmpDir, "aria2c");
    fs.writeFileSync(fake, "#!/bin/sh\n");
    fs.chmodSync(fake, 0o644); // 无执行位
    process.env.MX_ARIA2C = fake;
    const resolved = await resolveAria2Binary();
    expect(resolved).toBe(fake);
    if (process.platform !== "win32") {
      expect(fs.statSync(fake).mode & 0o111).not.toBe(0);
    }
  });
});

describe("Aria2Downloader.isAvailable", () => {
  it("注入的 resolveBinary 返回 null 时不可用", async () => {
    const dl = new Aria2Downloader({ resolveBinary: async () => null });
    expect(await dl.isAvailable()).toBe(false);
  });

  it("注入的 resolveBinary 返回路径时可用", async () => {
    const dl = new Aria2Downloader({ resolveBinary: async () => "/usr/bin/aria2c" });
    expect(await dl.isAvailable()).toBe(true);
  });
});
