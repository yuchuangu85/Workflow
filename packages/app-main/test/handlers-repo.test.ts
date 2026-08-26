import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { createRepoHandlers } from "../src/handlers";

describe("源码路径配置 IPC", () => {
  it("添加、读取、去重更新和移除本地源码路径，同时保留已有配置", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-repo-config-"));
    const sourcePath = fs.mkdtempSync(path.join(root, "source-"));
    const configFile = path.join(root, "config.json");
    fs.writeFileSync(
      configFile,
      JSON.stringify({ version: 1, jira: { instanceUrl: "https://jira.example" } }),
    );
    const repo = createRepoHandlers({ configFile });

    const added = repo.add({ path: sourcePath, name: "主源码" });
    expect(repo.list()).toEqual([added]);
    const updated = repo.add({ path: sourcePath, name: "主源码（更新）" });
    expect(updated.id).toBe(added.id);
    expect(repo.list()).toEqual([{ ...added, name: "主源码（更新）" }]);
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toMatchObject({
      jira: { instanceUrl: "https://jira.example" },
      repositories: [{ id: added.id, kind: "local", path: sourcePath }],
    });

    expect(repo.remove({ id: added.id })).toEqual({ ok: true });
    expect(repo.list()).toEqual([]);
  });

  it("拒绝空、缺失和非目录源码路径", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-repo-invalid-"));
    const repo = createRepoHandlers({ configFile: path.join(root, "config.json") });
    expect(() => repo.add({ path: "" })).toThrow("请输入源码路径");
    expect(() => repo.add({ path: path.join(root, "missing") })).toThrow("源码路径不存在");
    const file = path.join(root, "not-a-directory");
    fs.writeFileSync(file, "x");
    expect(() => repo.add({ path: file })).toThrow("源码路径必须是目录");
  });

  it("调用系统目录选择器，并将取消明确返回为空", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-repo-picker-"));
    const selectedPath = fs.mkdtempSync(path.join(root, "selected-"));
    const selectDirectory = vi.fn(async () => selectedPath);
    const repo = createRepoHandlers({ configFile: path.join(root, "config.json"), selectDirectory });

    await expect(repo.selectDirectory()).resolves.toBe(selectedPath);
    expect(selectDirectory).toHaveBeenCalledTimes(1);

    const canceled = createRepoHandlers({
      configFile: path.join(root, "config.json"),
      selectDirectory: async () => null,
    });
    await expect(canceled.selectDirectory()).resolves.toBeNull();
  });

});
