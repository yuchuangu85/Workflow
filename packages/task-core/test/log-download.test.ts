import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JiraRestClient } from "@jira/jira-client";
import { TypedError } from "@jira/shared-ipc";
import { createTransferThrottle, downloadLogs } from "../src/log-download";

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

describe("download cancellation and host authorization", () => {
  let dest: string;
  let artifactRoot: string;

  beforeEach(() => {
    dest = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-cancel-"));
    artifactRoot = path.join(dest, "artifacts");
    fs.mkdirSync(artifactRoot);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(dest, { recursive: true, force: true });
  });

  it("does not request attachments or create staging when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const stream = vi.fn();
    const buffered = vi.fn();
    const authorize = vi.fn();
    const jira = {
      downloadAttachmentStream: stream,
      downloadAttachment: buffered,
    } as unknown as JiraRestClient;

    await expect(
      downloadLogs("MX-10", ["first"], {
        jira,
        destRoot: dest,
        artifactRoot,
        signal: controller.signal,
        authorize,
      }),
    ).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(stream).not.toHaveBeenCalled();
    expect(buffered).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(fs.readdirSync(artifactRoot)).toEqual([]);
  });

  it.each(["E_PERMISSION", "E_GATE_REQUIRED"] as const)(
    "does not request or retry attachments when host authority throws %s",
    async (code) => {
      const download = vi.fn();
      const error = new TypedError(code, "revoked");
      const jira = { downloadAttachmentStream: download } as unknown as JiraRestClient;

      await expect(
        downloadLogs("MX-10", ["first"], {
          jira,
          destRoot: dest,
          artifactRoot,
          retries: 3,
          authorize: () => {
            throw error;
          },
        }),
      ).rejects.toBe(error);
      expect(download).not.toHaveBeenCalled();
      expect(fs.readdirSync(artifactRoot)).toEqual([]);
    },
  );

  it("aborts a held read promptly, cancels the body and cleans only owned staging", async () => {
    const controller = new AbortController();
    const reason = new TypedError("E_ABORTED", "cancelled by host");
    const added = vi.spyOn(controller.signal, "addEventListener");
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const destroy = vi.spyOn(fs.WriteStream.prototype, "destroy");
    let reading!: () => void;
    const started = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          reading();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const download = vi.fn(async () => new Response(body));
    const jira = { downloadAttachmentStream: download } as unknown as JiraRestClient;
    const unrelated = path.join(artifactRoot, "jira-log-download-unrelated");
    fs.mkdirSync(unrelated);
    fs.writeFileSync(path.join(unrelated, "keep.txt"), "preserve");

    const pending = downloadLogs("MX-10", ["first", "second"], {
      jira,
      destRoot: dest,
      artifactRoot,
      signal: controller.signal,
      retries: 3,
    });
    const rejected = expect(pending).rejects.toBe(reason);
    await started;
    controller.abort(reason);
    await rejected;

    expect(download).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(destroy).toHaveBeenCalled();
    expect(destroy.mock.contexts[0]).toMatchObject({ destroyed: true, closed: true });
    const abortListeners = added.mock.calls.filter(([event]) => event === "abort");
    expect(abortListeners.length).toBeGreaterThan(0);
    for (const [, listener] of abortListeners) {
      expect(removed).toHaveBeenCalledWith("abort", listener);
    }
    expect(fs.readdirSync(artifactRoot)).toEqual([path.basename(unrelated)]);
    expect(fs.readFileSync(path.join(unrelated, "keep.txt"), "utf8")).toBe("preserve");
  }, 1_000);

  it("cancels the default throttle without retaining its rate-limit timer", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const throttle = createTransferThrottle({ maxBytesPerSecond: 1, signal: controller.signal });
    const pending = throttle(60);
    const rejected = expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels during a held custom throttle without requesting the next attachment", async () => {
    const controller = new AbortController();
    let sleeping!: () => void;
    const started = new Promise<void>((resolve) => {
      sleeping = resolve;
    });
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(stream) {
          stream.enqueue(Uint8Array.from([1, 2, 3, 4]));
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const download = vi.fn(async () => new Response(body));
    const jira = { downloadAttachmentStream: download } as unknown as JiraRestClient;

    const pending = downloadLogs("MX-10", ["first", "second"], {
      jira,
      destRoot: dest,
      artifactRoot,
      signal: controller.signal,
      maxBytesPerSecond: 1,
      now: () => 0,
      sleep: () => {
        sleeping();
        return new Promise<void>(() => undefined);
      },
    });
    const rejected = expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
    await started;
    controller.abort();
    await rejected;
    expect(download).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(fs.readdirSync(artifactRoot)).toEqual([]);
  }, 1_000);

  it.each([{ attachmentIds: ["first"] }, { attachmentIds: ["first", "second"] }])(
    "cleans completed artifacts after late cancellation: $attachmentIds",
    async ({ attachmentIds }) => {
      const controller = new AbortController();
      let staging = "";
      let completedArtifactSeen = false;
      const download = vi.fn(async () => {
        staging = path.join(artifactRoot, fs.readdirSync(artifactRoot)[0]!);
        return Buffer.from("complete");
      });
      const jira = { downloadAttachment: download } as unknown as JiraRestClient;

      await expect(
        downloadLogs("MX-10", attachmentIds, {
          jira,
          destRoot: dest,
          artifactRoot,
          signal: controller.signal,
          authorize: () => {
            if (staging && fs.existsSync(path.join(staging, "first.bin"))) {
              completedArtifactSeen = true;
              controller.abort();
            }
          },
        }),
      ).rejects.toMatchObject({ code: "E_ABORTED" });
      expect(completedArtifactSeen).toBe(true);
      expect(download).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(artifactRoot)).toEqual([]);
    },
  );

  it.each(["response", "read", "throttle", "eof"] as const)(
    "rechecks host authority after an awaited %s boundary without retrying",
    async (boundary) => {
      let authorized = true;
      let reads = 0;
      const error = new TypedError("E_PERMISSION", "revoked during await");
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(stream) {
            await Promise.resolve();
            reads += 1;
            if (boundary === "read" || (boundary === "eof" && reads === 2)) authorized = false;
            if (reads === 1) stream.enqueue(Uint8Array.from([1, 2, 3, 4]));
            else stream.close();
          },
        },
        { highWaterMark: 0 },
      );
      const download = vi.fn(async () => {
        await Promise.resolve();
        if (boundary === "response") authorized = false;
        return new Response(body);
      });
      const jira = { downloadAttachmentStream: download } as unknown as JiraRestClient;

      await expect(
        downloadLogs("MX-10", ["first", "second"], {
          jira,
          destRoot: dest,
          artifactRoot,
          retries: 3,
          maxBytesPerSecond: 1,
          now: () => 0,
          sleep: async () => {
            await Promise.resolve();
            if (boundary === "throttle") authorized = false;
          },
          authorize: () => {
            if (!authorized) throw error;
          },
        }),
      ).rejects.toBe(error);
      expect(download).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
      expect(fs.readdirSync(artifactRoot)).toEqual([]);
    },
  );

  it.each(["abort", "permission"] as const)(
    "rechecks %s after a buffered provider await",
    async (failure) => {
      const controller = new AbortController();
      let authorized = true;
      const download = vi.fn(async () => {
        await Promise.resolve();
        if (failure === "abort") controller.abort();
        else authorized = false;
        return Buffer.from("must not be persisted");
      });
      const jira = { downloadAttachment: download } as unknown as JiraRestClient;

      await expect(
        downloadLogs("MX-10", ["first", "second"], {
          jira,
          destRoot: dest,
          artifactRoot,
          signal: controller.signal,
          retries: 3,
          authorize: () => {
            if (!authorized) throw new TypedError("E_GATE_REQUIRED", "gate revoked");
          },
        }),
      ).rejects.toMatchObject({ code: failure === "abort" ? "E_ABORTED" : "E_GATE_REQUIRED" });
      expect(download).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(artifactRoot)).toEqual([]);
    },
  );

  it("does not retry a transient failure after host authority is revoked", async () => {
    let authorized = true;
    const error = new TypedError("E_PERMISSION", "revoked before retry");
    const download = vi.fn(async () => {
      await Promise.resolve();
      authorized = false;
      throw new Error("transient failure");
    });
    const jira = { downloadAttachmentStream: download } as unknown as JiraRestClient;

    await expect(
      downloadLogs("MX-10", ["first"], {
        jira,
        destRoot: dest,
        artifactRoot,
        retries: 3,
        authorize: () => {
          if (!authorized) throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(download).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(artifactRoot)).toEqual([]);
  });

  it.each(["E_ABORTED", "E_PERMISSION", "E_GATE_REQUIRED"] as const)(
    "preserves provider %s errors without retrying",
    async (code) => {
      const error = Object.assign(new Error("terminal failure"), { code });
      const download = vi.fn(async () => {
        throw error;
      });
      const jira = { downloadAttachmentStream: download } as unknown as JiraRestClient;

      await expect(
        downloadLogs("MX-10", ["first"], { jira, destRoot: dest, artifactRoot, retries: 3 }),
      ).rejects.toBe(error);
      expect(download).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(artifactRoot)).toEqual([]);
    },
  );

  it.each(["stream", "buffer"] as const)(
    "preserves the %s receiver and forwards signal/maxBytes on every transient retry",
    async (mode) => {
      const controller = new AbortController();
      const authorize = vi.fn();
      let attempts = 0;
      const download = vi.fn(async function (this: unknown) {
        expect(this).toBe(jira);
        attempts += 1;
        if (attempts === 1) throw new Error("transient failure");
        return mode === "stream" ? new Response("safe") : Buffer.from("safe");
      });
      const jira = (mode === "stream"
        ? { downloadAttachmentStream: download }
        : { downloadAttachment: download }) as unknown as JiraRestClient;

      const files = await downloadLogs("MX-10", ["first"], {
        jira,
        destRoot: dest,
        artifactRoot,
        signal: controller.signal,
        authorize,
        maxBytes: 16,
        retries: 1,
      });
      expect(download).toHaveBeenCalledTimes(2);
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        expect(download).toHaveBeenNthCalledWith(attempt, "first", {
          signal: controller.signal,
          maxBytes: 16,
        });
      }
      expect(authorize.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(fs.readFileSync(files[0]!, "utf8")).toBe("safe");
    },
  );

  it.each(["declared", "streamed", "buffered"] as const)(
    "preserves the %s size guard without retrying or leaving staging",
    async (mode) => {
      const download = vi.fn(async () =>
        mode === "buffered"
          ? Buffer.alloc(9)
          : new Response(Buffer.alloc(9), {
              headers: mode === "declared" ? { "content-length": "9" } : {},
            }),
      );
      const jira = (mode === "buffered"
        ? { downloadAttachment: download }
        : { downloadAttachmentStream: download }) as unknown as JiraRestClient;

      await expect(
        downloadLogs("MX-10", ["first"], {
          jira,
          destRoot: dest,
          artifactRoot,
          maxBytes: 8,
          retries: 3,
        }),
      ).rejects.toMatchObject({ code: "E_PAYLOAD_TOO_LARGE" });
      expect(download).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(artifactRoot)).toEqual([]);
    },
  );
});
