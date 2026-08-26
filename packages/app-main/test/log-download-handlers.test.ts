import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { createLogDownloadHandlers, readConfiguredDownloadRoot } from "../src/log-download-handlers";

describe("日志下载目录配置与文件管理 IPC", () => {
  it("保存目录时保留现有配置，并让读取立即返回新路径", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-log-config-"));
    const downloadRoot = path.join(root, "downloads");
    fs.mkdirSync(downloadRoot);
    const configFile = path.join(root, "config.json");
    fs.writeFileSync(
      configFile,
      JSON.stringify({ version: 1, jira: { instanceUrl: "https://jira.example" }, repositories: [] }),
    );
    const logs = createLogDownloadHandlers({ configFile, defaultRoot: path.join(root, "default") });

    expect(logs.getConfig()).toEqual({ root: path.join(root, "default"), configured: false });
    expect(logs.saveConfig({ root: downloadRoot })).toEqual({ root: downloadRoot, configured: true });
    expect(readConfiguredDownloadRoot(configFile, path.join(root, "default"))).toBe(downloadRoot);
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toMatchObject({
      jira: { instanceUrl: "https://jira.example" },
      repositories: [],
      workspace: { downloads: { root: downloadRoot } },
    });
  });

  it("列出工单目录中的日志文件并支持多选安全删除", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-log-files-"));
    const downloadRoot = path.join(root, "downloads");
    fs.mkdirSync(path.join(downloadRoot, "MX-1"), { recursive: true });
    fs.mkdirSync(path.join(downloadRoot, "MX-2", "nested"), { recursive: true });
    fs.writeFileSync(path.join(downloadRoot, "MX-1", "app.bin"), "one");
    fs.writeFileSync(path.join(downloadRoot, "MX-2", "nested", "crash.log"), "two");
    fs.writeFileSync(path.join(downloadRoot, "other.txt"), "not a managed log");
    fs.mkdirSync(path.join(downloadRoot, "not-a-ticket"), { recursive: true });
    fs.writeFileSync(path.join(downloadRoot, "not-a-ticket", "skip.log"), "skip");
    const logs = createLogDownloadHandlers({ configFile: path.join(root, "config.json"), defaultRoot: downloadRoot });

    const files = logs.list();
    expect(files.map((file) => file.relativePath).sort()).toEqual([
      path.join("MX-1", "app.bin"),
      path.join("MX-2", "nested", "crash.log"),
    ]);
    expect(logs.delete({ paths: files.map((file) => file.relativePath) })).toEqual({
      deleted: files.map((file) => file.relativePath),
    });
    expect(logs.list()).toEqual([]);
    expect(fs.existsSync(path.join(downloadRoot, "other.txt"))).toBe(true);
  });

  it("拒绝无效下载目录和越界删除路径", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-log-invalid-"));
    const downloadRoot = path.join(root, "downloads");
    fs.mkdirSync(path.join(downloadRoot, "MX-1"), { recursive: true });
    fs.writeFileSync(path.join(downloadRoot, "MX-1", "app.log"), "one");
    const logs = createLogDownloadHandlers({ configFile: path.join(root, "config.json"), defaultRoot: downloadRoot });

    expect(() => logs.saveConfig({ root: path.join(root, "missing") })).toThrow("日志下载路径不存在");
    expect(() => logs.delete({ paths: ["../outside.log"] })).toThrow("超出下载目录");
    expect(() => logs.delete({ paths: ["MX-1"] })).toThrow("只能删除工单目录内的日志文件");
  });
});
