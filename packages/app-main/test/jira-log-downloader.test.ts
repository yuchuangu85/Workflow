import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { extractJiraLogUrls, JiraLogDownloader, type JiraLogDownloadClient } from "../src/jira-log-downloader";

function jira(overrides: Partial<JiraLogDownloadClient> = {}): JiraLogDownloadClient {
  return {
    getIssue: async () => ({ descriptionMd: "首次异常链接：https://file-cloud.example/old.zip" }),
    listComments: async () => [],
    listAttachments: async () => [],
    attachmentDownloadDescriptor: async (id) => ({ url: `https://jira.example/attachment/${id}`, headers: { authorization: "Bearer secret" } }),
    ...overrides,
  };
}

function response(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status: 200, headers });
}

describe("JiraLogDownloader", () => {
  it("过滤导航和本机链接，并去重保留可下载 URL", () => {
    expect(extractJiraLogUrls([
      "https://jira.tcl.com/browse/MX-1",
      "https://127.0.0.1/private.zip",
      "https://file-cloud.example/log.zip",
      "https://file-cloud.example/log.zip。",
    ].join(" "))).toEqual(["https://file-cloud.example/log.zip"]);
  });

  it("最新 comment 的首次异常链接优先于 description，并支持只列出", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-native-list-"));
    const downloader = new JiraLogDownloader({
      jira: jira({
        listComments: async () => [
          { id: "2", author: "b", created: "2026-09-10T02:00:00Z", body: "首次异常链接：https://file-cloud.example/new.zip" },
          { id: "1", author: "a", created: "2026-09-10T01:00:00Z", body: "首次异常链接：https://file-cloud.example/older.zip" },
        ],
        listAttachments: async () => [{ id: "7", filename: "mapping.txt", size: 12, mimeType: "text/plain", created: "" }],
      }),
      downloadRoot: () => root,
      now: () => new Date("2026-09-10T10:00:00+08:00"),
    });

    const result = await downloader.run({ defectId: "mx-9", listOnly: true });
    expect(result).toMatchObject({ defectId: "MX-9", logSource: "comment" });
    expect(result.directory).toBe(path.join(root, "0910_MX-9"));
    expect(result.items.map((item) => item.name)).toEqual(["mapping.txt", "new.zip"]);
    expect(fs.existsSync(result.directory)).toBe(false);
  });

  it("流式下载附件和日志，跨站重定向时移除 Jira Authorization", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-native-download-"));
    const calls: Array<{ url: string; authorization?: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, authorization: headers.get("authorization") ?? undefined });
      if (url === "https://jira.example/attachment/7") {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example/mapping.txt" } });
      }
      if (url === "https://cdn.example/mapping.txt") return response("mapping");
      if (url === "https://file-cloud.example/log.bin") {
        return response("log-data", { "content-disposition": "attachment; filename*=UTF-8''real%20log.bin" });
      }
      throw new Error(`unexpected ${url}`);
    });
    const downloader = new JiraLogDownloader({
      jira: jira({
        getIssue: async () => ({ descriptionMd: "首次异常链接：https://file-cloud.example/log.bin" }),
        listAttachments: async () => [{ id: "7", filename: "mapping.txt", size: 7, mimeType: "text/plain", created: "" }],
      }),
      downloadRoot: () => root,
      fetch: fetchMock as typeof fetch,
      maxBytesPerSecond: vi.fn(() => 1024 * 1024 * 1024),
      now: () => new Date("2026-09-10T00:00:00Z"),
    });

    const result = await downloader.run({ defectId: "MX-9", extractArchives: false });
    expect(result.items.map((item) => [item.name, item.status])).toEqual([
      ["mapping.txt", "downloaded"],
      ["real log.bin", "downloaded"],
    ]);
    expect(fs.readFileSync(path.join(result.directory, "mapping.txt"), "utf8")).toBe("mapping");
    expect(fs.readFileSync(path.join(result.directory, "real log.bin"), "utf8")).toBe("log-data");
    expect(calls).toEqual([
      { url: "https://jira.example/attachment/7", authorization: "Bearer secret" },
      { url: "https://cdn.example/mapping.txt", authorization: undefined },
      { url: "https://file-cloud.example/log.bin", authorization: undefined },
    ]);
  });

  it("T盘返回 HTML 登录页时给出可操作错误，不暴露 JSON.parse 异常", async () => {
    const fetchMock = vi.fn(async () =>
      new Response("<!DOCTYPE html><html><body>login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );
    const downloader = new JiraLogDownloader({
      jira: jira({ getIssue: async () => ({ descriptionMd: "首次异常链接：https://pan.tcl.com/s/share-1" }) }),
      downloadRoot: () => fs.mkdtempSync(path.join(os.tmpdir(), "jira-native-pan-html-")),
      fetch: fetchMock as typeof fetch,
    });

    await expect(downloader.run({ defectId: "MX-11" })).rejects.toMatchObject({
      code: "E_AUTH",
      message: expect.stringContaining("网页而不是 JSON"),
    });
    await expect(downloader.run({ defectId: "MX-11" })).rejects.not.toThrow("Unexpected token");
  });

  it("解析 pan.tcl.com 分享并在未确认时跳过超过 1GB 的文件", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-native-pan-"));
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("shareGetInfo")) {
        return Response.json({ stat: "OK", share: { files: [{ fid: "f1", name: "huge.zip", size: 2 * 1024 ** 3 }] } });
      }
      if (url.endsWith("shareDownloadRequest")) {
        return Response.json({ stat: "OK", downloadUrl: "https://download.example/huge.zip" });
      }
      throw new Error(`unexpected ${url}`);
    });
    const downloader = new JiraLogDownloader({
      jira: jira({ getIssue: async () => ({ descriptionMd: "首次异常链接：https://pan.tcl.com/s/share-1" }) }),
      downloadRoot: () => root,
      fetch: fetchMock as typeof fetch,
    });

    const result = await downloader.run({ defectId: "MX-10", extractArchives: false });
    expect(result.items).toEqual([
      expect.objectContaining({ name: "huge.zip", size: 2 * 1024 ** 3, status: "skipped" }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});


it("归档条目路径穿越和符号链接在提取前被拒绝", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-native-archive-safe-"));
  const command = path.join(root, "archive-command.sh");
  fs.writeFileSync(command, `#!/bin/sh
if [ "$1" = "-tf" ]; then
  echo "safe-entry"
elif [ "$1" = "-tvf" ]; then
  echo "lrwxrwxrwx user/group 0 2026-01-01 00:00 link -> /tmp/outside"
else
  exit 0
fi
`);
  fs.chmodSync(command, 0o755);
  const fetchMock = vi.fn(async () => response("fake archive"));
  const downloader = new JiraLogDownloader({
    jira: jira({
      getIssue: async () => ({ descriptionMd: "" }),
      listAttachments: async () => [{ id: "archive", filename: "logs.zip", size: 12, mimeType: "application/zip", created: "" }],
      attachmentDownloadDescriptor: async () => ({ url: "https://jira.example/archive", headers: {} }),
    }),
    downloadRoot: () => root,
    fetch: fetchMock as typeof fetch,
    archiveCommand: command,
  });
  const result = await downloader.run({ defectId: "MX-40" });
  expect(result.extractedDirectories).toEqual([]);
  expect(result.extractionErrors[0]?.message).toContain("符号链接");
  expect(fs.existsSync(path.join(result.directory, "logs"))).toBe(false);
});

it("归档路径穿越列表在提取前被拒绝", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-native-archive-slip-"));
  const command = path.join(root, "archive-command.sh");
  fs.writeFileSync(command, `#!/bin/sh
if [ "$1" = "-tf" ]; then
  echo "../outside.log"
else
  exit 0
fi
`);
  fs.chmodSync(command, 0o755);
  const downloader = new JiraLogDownloader({
    jira: jira({
      getIssue: async () => ({ descriptionMd: "" }),
      listAttachments: async () => [{ id: "archive", filename: "logs.zip", size: 12, mimeType: "application/zip", created: "" }],
      attachmentDownloadDescriptor: async () => ({ url: "https://jira.example/archive", headers: {} }),
    }),
    downloadRoot: () => root,
    fetch: vi.fn(async () => response("fake archive")) as typeof fetch,
    archiveCommand: command,
  });
  const result = await downloader.run({ defectId: "MX-41" });
  expect(result.extractionErrors[0]?.message).toContain("越界路径");
  expect(fs.existsSync(path.join(root, "outside.log"))).toBe(false);
});

it("归档解压后的累计大小超过上限时清理 staging 结果", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-native-archive-budget-"));
  const command = path.join(root, "archive-command.sh");
  fs.writeFileSync(command, `#!/bin/sh
if [ "$1" = "-tf" ]; then
  echo "large.log"
elif [ "$1" = "-xf" ]; then
  mkdir -p "$4"
  dd if=/dev/zero of="$4/large.log" bs=1024 count=2 2>/dev/null
else
  exit 0
fi
`);
  fs.chmodSync(command, 0o755);
  const downloader = new JiraLogDownloader({
    jira: jira({
      getIssue: async () => ({ descriptionMd: "" }),
      listAttachments: async () => [{ id: "archive", filename: "logs.zip", size: 12, mimeType: "application/zip", created: "" }],
      attachmentDownloadDescriptor: async () => ({ url: "https://jira.example/archive", headers: {} }),
    }),
    downloadRoot: () => root,
    fetch: vi.fn(async () => response("fake archive")) as typeof fetch,
    archiveCommand: command,
  });
  const result = await downloader.run({ defectId: "MX-42", extractedSizeLimitBytes: 1024 });
  expect(result.extractionErrors[0]?.message).toContain("资源上限");
  expect(fs.existsSync(path.join(result.directory, "logs"))).toBe(false);
});
