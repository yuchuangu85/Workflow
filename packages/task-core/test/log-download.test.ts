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
    const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-artifacts-"));
    const files = await downloadLogs("MX-1", ["1"], { jira, destRoot: dest, artifactRoot });
    expect(files.length).toBe(1);
    expect(files[0].endsWith(".log")).toBe(true);
    expect(fs.readFileSync(files[0], "utf8")).toContain("FATAL test");
    expect(path.basename(files[0]!)).toBe("1.log");
    expect(fs.existsSync(path.join(dest, "MX-1"))).toBe(false);
    expect(path.dirname(files[0]!).startsWith(fs.realpathSync(artifactRoot) + path.sep)).toBe(true);
    fs.rmSync(path.dirname(files[0]!), { recursive: true, force: true });
    fs.rmSync(artifactRoot, { recursive: true, force: true });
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
  await expect(
    downloadLogs("MX-3", ["3"], { jira, destRoot: dest, maxBytes: 1024 }),
  ).rejects.toThrow(/解压后/);
  expect(fs.existsSync(path.join(dest, "MX-3"))).toBe(false);
});

it("按配置的每秒字节上限对流式附件下载节流", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-rate-"));
  let now = 0;
  const delays: number[] = [];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.from([1, 2, 3, 4]));
      controller.enqueue(Uint8Array.from([5, 6, 7, 8]));
      controller.close();
    },
  });
  const jira = {
    async downloadAttachmentStream(): Promise<Response> {
      return new Response(body, { headers: { "content-length": "8" } });
    },
  } as unknown as JiraRestClient & { downloadAttachmentStream(id: string): Promise<Response> };

  const files = await downloadLogs("MX-4", ["paced"], {
    jira,
    destRoot: dest,
    maxBytesPerSecond: 4,
    now: () => now,
    sleep: async (milliseconds) => {
      delays.push(milliseconds);
      now += milliseconds;
    },
  });

  expect(files).toHaveLength(1);
  expect(fs.readFileSync(files[0])).toEqual(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
  expect(delays.reduce((total, milliseconds) => total + milliseconds, 0)).toBe(2_000);
  fs.rmSync(path.dirname(files[0]!), { recursive: true, force: true });
});

it("拒绝无效的附件下载速率上限", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-rate-invalid-"));
  const jira = {} as JiraRestClient & { downloadAttachmentStream(id: string): Promise<Response> };
  await expect(
    downloadLogs("MX-5", ["paced"], { jira, destRoot: dest, maxBytesPerSecond: 0 }),
  ).rejects.toMatchObject({ code: "E_VALIDATION" });
});

it("仅从 canonical 附件文件名保留直接日志扩展，供 N3 自动发现", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-name-"));
  const jira = {
    async downloadAttachment(): Promise<Buffer> {
      return Buffer.from("FATAL EXCEPTION named attachment\n");
    },
  } as unknown as JiraRestClient;

  const files = await downloadLogs("MX-6", ["attachment-6"], {
    jira,
    destRoot: dest,
    attachmentFileNames: { "attachment-6": "device.log" },
  });

  expect(files).toHaveLength(1);
  expect(path.basename(files[0]!)).toBe("attachment-6.log");
  expect(fs.readFileSync(files[0]!, "utf8")).toContain("FATAL EXCEPTION");
  fs.rmSync(path.dirname(files[0]!), { recursive: true, force: true });
});

it.each(["log", "txt"] as const)(
  "canonical .%s 文件包含 gzip 数据时保留稳定文件名并返回可读结果",
  async (extension) => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), `mx-dl-gzip-${extension}-`));
    const attachmentId = `attachment-gzip-${extension}`;
    const jira = {
      async downloadAttachment(): Promise<Buffer> {
        return zlib.gzipSync(`FATAL EXCEPTION compressed ${extension} attachment\n`);
      },
    } as unknown as JiraRestClient;

    const files = await downloadLogs("MX-7", [attachmentId], {
      jira,
      destRoot: dest,
      attachmentFileNames: { [attachmentId]: `device.${extension}` },
    });

    expect(files).toHaveLength(1);
    expect(path.basename(files[0]!)).toBe(`${attachmentId}.${extension}`);
    expect(fs.existsSync(files[0]!)).toBe(true);
    expect(() => fs.accessSync(files[0]!, fs.constants.R_OK)).not.toThrow();
    expect(fs.readFileSync(files[0]!, "utf8")).toBe(
      `FATAL EXCEPTION compressed ${extension} attachment\n`,
    );
    expect(fs.readdirSync(path.dirname(files[0]!))).toEqual([path.basename(files[0]!)]);
    expect(fs.existsSync(path.join(dest, "MX-7"))).toBe(false);
    fs.rmSync(path.dirname(files[0]!), { recursive: true, force: true });
  },
);

it("keeps successful raw artifacts private instead of creating a task-directory commit target", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-private-"));
  const attachmentId = "attachment-private";
  const jira = {
    async downloadAttachment(): Promise<Buffer> {
      return zlib.gzipSync("FATAL EXCEPTION staged conversion\n");
    },
  } as unknown as JiraRestClient;

  const files = await downloadLogs("MX-8", [attachmentId], {
    jira,
    destRoot: dest,
    attachmentFileNames: { [attachmentId]: "device.log" },
  });

  expect(files).toHaveLength(1);
  expect(fs.readFileSync(files[0]!, "utf8")).toContain("staged conversion");
  expect(fs.existsSync(path.join(dest, "MX-8"))).toBe(false);
  fs.rmSync(path.dirname(files[0]!), { recursive: true, force: true });
});

it("does not write outside when a ticket directory is swapped during provider await", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-swap-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-outside-"));
  const ticketDir = path.join(fs.realpathSync(dest), "MX-9");
  const jira = {
    async downloadAttachment(): Promise<Buffer> {
      fs.rmSync(ticketDir, { recursive: true, force: true });
      fs.symlinkSync(outside, ticketDir, "dir");
      return Buffer.from("FATAL must remain in private staging\n");
    },
  } as unknown as JiraRestClient;

  const files = await downloadLogs("MX-9", ["attachment-swap"], {
    jira,
    destRoot: dest,
    attachmentFileNames: { "attachment-swap": "device.log" },
  });
  expect(fs.readdirSync(outside)).toEqual([]);
  expect(fs.readFileSync(files[0]!, "utf8")).toContain("private staging");
  fs.rmSync(path.dirname(files[0]!), { recursive: true, force: true });
});

it("拒绝用附件显示名注入路径或非日志扩展", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-name-invalid-"));
  const jira = {
    async downloadAttachment(): Promise<Buffer> {
      return Buffer.from("safe");
    },
  } as unknown as JiraRestClient;

  await expect(
    downloadLogs("MX-7", ["attachment-7"], {
      jira,
      destRoot: dest,
      attachmentFileNames: { "attachment-7": "../escape.log" },
    }),
  ).rejects.toMatchObject({ code: "E_VALIDATION" });
  await expect(
    downloadLogs("MX-7", ["attachment-7"], {
      jira,
      destRoot: dest,
      attachmentFileNames: { "attachment-7": "archive.tar.gz" },
    }),
  ).rejects.toMatchObject({ code: "E_VALIDATION" });
});
