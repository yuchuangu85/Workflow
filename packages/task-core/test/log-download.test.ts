import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JiraRestClient } from "@jira/jira-client";
import { downloadLogs } from "../src/log-download";

let server: http.Server;
let base = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/rest/api/3/attachment/content/1?redirect=false") {
      const body = zlib.gzipSync("FATAL test\n");
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(body);
      return;
    }
    if (req.url === "/rest/api/3/attachment/content/2?redirect=false") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.alloc(64, 1));
      return;
    }
    if (req.url === "/rest/api/3/attachment/content/3?redirect=false") {
      const bomb = zlib.gzipSync(Buffer.alloc(4096, 1));
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(bomb);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

describe("LogDownloader（S13）", () => {
  it("按单号目录落盘 + gz 自动解压", async () => {
    const jira = new JiraRestClient({ baseUrl: base, tokenProvider: async () => "t" });
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const files = await downloadLogs("MX-1", ["1"], { jira, destRoot: dest });
    expect(files.length).toBe(1);
    expect(files[0].endsWith(".log")).toBe(true);
    expect(fs.readFileSync(files[0], "utf8")).toContain("FATAL test");
    expect(files[0].includes(path.join("MX-1"))).toBe(true);
  });

  it("大小超限拒绝（E_PAYLOAD_TOO_LARGE）", async () => {
    const jira = new JiraRestClient({ baseUrl: base, tokenProvider: async () => "t" });
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl2-"));
    await expect(
      downloadLogs("MX-2", ["2"], { jira, destRoot: dest, maxBytes: 8 }),
    ).rejects.toThrow();
  });
});


it("gzip 解压后超过上限时拒绝并清理临时文件", async () => {
  const jira = new JiraRestClient({ baseUrl: base, tokenProvider: async () => "t" });
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl3-"));
  await expect(downloadLogs("MX-3", ["3"], { jira, destRoot: dest, maxBytes: 1024 })).rejects.toThrow(/解压后/);
  expect(fs.readdirSync(path.join(dest, "MX-3"))).toEqual([]);
});
