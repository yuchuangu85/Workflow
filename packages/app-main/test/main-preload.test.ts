// main/preload 胶水测试（S21 覆盖率补充）：mock electron 验证装配路径。
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
  const ipcHandlers = new Map<string, unknown>();
  const exposed: Record<string, unknown> = {};
  const navHandlers = new Map<string, (...a: unknown[]) => void>();
  const openHandlers: Array<(d: { url: string }) => unknown> = [];
  class FakeWindow {
    webContents = {
      id: 7,
      getURL: () => "file:///app/index.html",
      send: vi.fn(),
      setWindowOpenHandler: (fn: (d: { url: string }) => unknown) => {
        openHandlers.push(fn);
      },
      on: (event: string, fn: (...a: unknown[]) => void) => {
        navHandlers.set(event, fn);
      },
    };
    on = vi.fn();
    loadURL = vi.fn().mockResolvedValue(undefined);
    loadFile = vi.fn().mockResolvedValue(undefined);
    static getAllWindows(): FakeWindow[] {
      return [new FakeWindow()];
    }
  }
  return {
    app: {
      whenReady: vi.fn().mockResolvedValue(undefined),
      getPath: vi.fn(() => "/tmp"),
      setPath: vi.fn(),
      on: vi.fn(),
      quit: vi.fn(),
    },
    crashReporter: {
      start: vi.fn(),
      setUploadToServer: vi.fn(),
    },
    safeStorage: {
      isEncryptionAvailable: vi.fn(() => true),
      encryptString: vi.fn((plain: string) => Buffer.from(`safe:${plain}`)),
      decryptString: vi.fn((encrypted: Buffer) => encrypted.toString().slice(5)),
      getSelectedStorageBackend: vi.fn(() => "gnome_libsecret"),
    },
    dialog: {
      showSaveDialog: vi.fn().mockResolvedValue({ canceled: true }),
      showOpenDialog: vi.fn().mockResolvedValue({ canceled: true, filePaths: [] }),
      showMessageBox: vi.fn().mockResolvedValue({ response: 0 }),
    },
    powerMonitor: { on: vi.fn() },
    shell: {
      openExternal: vi.fn().mockResolvedValue(undefined),
      openPath: vi.fn().mockResolvedValue(""),
      showItemInFolder: vi.fn(),
    },
    BrowserWindow: FakeWindow,
    ipcMain: {
      handle: (ch: string, fn: unknown) => {
        ipcHandlers.set(ch, fn);
      },
      invoke: () => Promise.resolve(undefined),
    },
    contextBridge: {
      exposeInMainWorld: (name: string, obj: unknown) => {
        exposed[name] = obj;
      },
    },
    ipcRenderer: {
      invoke: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      removeListener: vi.fn(),
    },
    __ipcHandlers: ipcHandlers,
    __exposed: exposed,
    __openHandlers: openHandlers,
    __navHandlers: navHandlers,
  };
});

import * as electron from "electron";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CHANNELS, TOPICS } from "@jira/shared-ipc";

const mainHome = fs.mkdtempSync(path.join(os.tmpdir(), "mx-main-home-"));
const origHome = process.env.MX_AGENT_HOME;

describe("main.ts 装配（S21）", () => {
  it("whenReady 后注册 IPC handlers 并创建窗口", async () => {
    process.env.MX_AGENT_HOME = mainHome;
    const nativeCleanupReport = path.join(mainHome, "reports", "native-confirm", "report.md");
    fs.mkdirSync(path.dirname(nativeCleanupReport), { recursive: true });
    fs.writeFileSync(nativeCleanupReport, "native-dialog-report");
    await import("../src/main");
    await vi.waitFor(() => {
      const app = electron.app as unknown as { whenReady: ReturnType<typeof vi.fn> };
      expect(app.whenReady).toHaveBeenCalled();
    });
    const ipcMain = electron.ipcMain as unknown as { handle: ReturnType<typeof vi.fn> };
    const map = (electron as unknown as { __ipcHandlers: Map<string, unknown> }).__ipcHandlers;
    expect(map.size).toBeGreaterThan(20);
    expect(map.has("ticket.searchLocal")).toBe(true);
    expect(map.has("task.create")).toBe(true);
    for (const channel of [
      "task.moveToFront",
      "task.removeFromQueue",
      "task.pauseInQueue",
      "task.pauseQueue",
      "task.resumeQueue",
      "task.queueSnapshot",
    ]) {
      expect(map.has(channel)).toBe(true);
    }
    expect(map.has("report.getConfig")).toBe(true);
    expect(map.has("report.saveConfig")).toBe(true);
    expect(map.has("report.selectDirectory")).toBe(true);
    expect(map.has("report.export")).toBe(true);
    expect(map.has("app.openPath")).toBe(true);
    expect(map.has("mcp.reconnect")).toBe(true);
    expect(map.has("scheduler.status")).toBe(true);
    expect(map.has("scheduler.setEnabled")).toBe(true);
    expect(map.has("applicationSkill.list")).toBe(true);
    expect(map.has("applicationSkill.testActivate")).toBe(true);
    expect(map.has("applicationSkill.testTool")).toBe(true);
    const powerMonitor = electron as unknown as { powerMonitor: { on: ReturnType<typeof vi.fn> } };
    expect(powerMonitor.powerMonitor.on).toHaveBeenCalledWith("suspend", expect.any(Function));
    expect(powerMonitor.powerMonitor.on).toHaveBeenCalledWith("resume", expect.any(Function));
    const crashReporter = (electron as unknown as {
      crashReporter: { start: ReturnType<typeof vi.fn>; setUploadToServer: ReturnType<typeof vi.fn> };
    }).crashReporter;
    expect(crashReporter.start).toHaveBeenCalledWith(
      expect.objectContaining({ uploadToServer: false }),
    );
    expect(crashReporter.setUploadToServer).toHaveBeenCalledWith(false);
    expect(map.has("logs.query")).toBe(true);
    expect(map.has("logs.stream.subscribe")).toBe(true);
    expect(map.has("logs.stream.unsubscribe")).toBe(true);
    expect(map.has("logs.ingestRenderer")).toBe(true);
    expect(map.has("diag.export")).toBe(true);
    const getState = map.get("app.getState") as (event: unknown, request: unknown) => Promise<unknown>;
    const trustedEvent = {
      sender: { id: 7, getURL: () => "file:///app/index.html" },
      senderFrame: { url: "file:///app/index.html", parent: null },
    };
    await expect(
      getState(trustedEvent, {
        kind: "req",
        requestId: "renderer-request-1",
        channel: "app.getState",
        payload: {},
        meta: { ts: Date.now(), traceId: "renderer-trace-1", taskId: "renderer-task-1" },
      }),
    ).resolves.toMatchObject({ kind: "res", ok: true, meta: { traceId: "renderer-trace-1" } });

    const previewHandler = map.get("dataLifecycle.manualCleanup.preview") as (
      event: unknown,
      request: unknown,
    ) => Promise<{ ok: true; data: { inventoryDigest: string; inventory: Array<{ handle: string; kind: string }> } }>;
    const previewResponse = await previewHandler(trustedEvent, {
      kind: "req",
      requestId: "manual-cleanup-preview",
      channel: "dataLifecycle.manualCleanup.preview",
      payload: {},
      meta: { ts: Date.now() },
    });
    expect(previewResponse.ok).toBe(true);
    const reportCandidate = previewResponse.data.inventory.find((item) => item.kind === "reports")!;
    expect(reportCandidate).toBeDefined();
    const showMessageBox = (electron.dialog as unknown as {
      showMessageBox: ReturnType<typeof vi.fn>;
    }).showMessageBox;
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    const confirmHandler = map.get("dataLifecycle.manualCleanup.confirm") as (
      event: unknown,
      request: unknown,
    ) => Promise<{ ok: boolean; data?: unknown }>;
    await expect(
      confirmHandler(trustedEvent, {
        kind: "req",
        requestId: "manual-cleanup-confirm",
        channel: "dataLifecycle.manualCleanup.confirm",
        payload: {
          inventoryDigest: previewResponse.data.inventoryDigest,
          handles: [reportCandidate.handle],
          confirmed: true,
        },
        meta: { ts: Date.now() },
      }),
    ).resolves.toMatchObject({
      ok: true,
      data: { status: "completed", erasedCount: 1, totalBytes: 20 },
    });
    const nativeDialogOptions = showMessageBox.mock.calls.at(-1)?.[1] as
      | { message?: string; detail?: string }
      | undefined;
    expect(nativeDialogOptions).toMatchObject({ message: "确认永久清理 1 项数据吗？" });
    expect(nativeDialogOptions?.detail).toContain("reports：1 项，已知体积 20 字节，创建恢复备份");
    expect(nativeDialogOptions?.detail).toContain(previewResponse.data.inventoryDigest);
    expect(nativeDialogOptions?.detail).not.toContain(nativeCleanupReport);
    expect(nativeDialogOptions?.detail).not.toContain("native-confirm");
    expect(fs.existsSync(nativeCleanupReport)).toBe(false);
    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(mainHome, "logs", "renderer.log"))).toBe(true);
    });
    const rendererLog = fs.readFileSync(path.join(mainHome, "logs", "renderer.log"), "utf8");
    expect(rendererLog).toContain('"traceId":"renderer-trace-1"');
    expect(rendererLog).toContain('"taskId":"renderer-task-1"');
    expect(rendererLog).toContain('"channel":"app.getState"');

    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(mainHome, "logs", "main.log"))).toBe(true);
      expect(fs.existsSync(path.join(mainHome, "logs", "spans.log"))).toBe(true);
    });
    const mainLog = fs.readFileSync(path.join(mainHome, "logs", "main.log"), "utf8");
    const spansLog = fs.readFileSync(path.join(mainHome, "logs", "spans.log"), "utf8");
    expect(mainLog).toContain('"remoteCrashUpload":false');
    expect(mainLog).toMatch(/"traceId":"app-start-/);
    expect(spansLog).toContain('"name":"app.bootstrap"');
    void ipcMain;
    if (origHome === undefined) delete process.env.MX_AGENT_HOME;
    else process.env.MX_AGENT_HOME = origHome;
  });

  it("工单描述里的外链走系统浏览器，不在应用内开窗/导航", async () => {
    await import("../src/main");
    const hooks = electron as unknown as {
      __openHandlers: Array<(d: { url: string }) => { action: string }>;
      __navHandlers: Map<string, (e: { preventDefault: () => void }, url: string) => void>;
      shell: { openExternal: ReturnType<typeof vi.fn> };
    };
    await vi.waitFor(() => expect(hooks.__openHandlers.length).toBeGreaterThan(0));

    // window.open：一律拒绝新窗口，http/mailto 交给系统浏览器。
    const openHandler = hooks.__openHandlers[0]!;
    expect(openHandler({ url: "https://jira.example.com/browse/LAUNCHER-1" })).toEqual({
      action: "deny",
    });
    expect(hooks.shell.openExternal).toHaveBeenCalledWith(
      "https://jira.example.com/browse/LAUNCHER-1",
    );
    expect(openHandler({ url: "mailto:someone@example.com" })).toEqual({ action: "deny" });

    // will-navigate：本地页面放行，外链拦下后外跳。
    const navigate = hooks.__navHandlers.get("will-navigate")!;
    const localEvent = { preventDefault: vi.fn() };
    navigate(localEvent, "file:///app/index.html");
    expect(localEvent.preventDefault).not.toHaveBeenCalled();
    const remoteEvent = { preventDefault: vi.fn() };
    navigate(remoteEvent, "https://evil.example.com/");
    expect(remoteEvent.preventDefault).toHaveBeenCalled();
    expect(hooks.shell.openExternal).toHaveBeenCalledWith("https://evil.example.com/");
  });
});

describe("preload.ts 桥（S21）", () => {
  it("sandboxed preload 的静态白名单与 shared-ipc 契约保持一致", () => {
    const source = fs.readFileSync(path.join(__dirname, "../src/preload.ts"), "utf8");
    const flatten = (value: unknown): string[] =>
      typeof value === "string"
        ? [value]
        : value && typeof value === "object"
          ? Object.values(value as Record<string, unknown>).flatMap(flatten)
          : [];
    for (const name of [...flatten(CHANNELS), ...flatten(TOPICS)]) {
      expect(source).toContain(JSON.stringify(name));
    }
    expect(source).toContain(JSON.stringify(CHANNELS.caseLibrary.metrics));
  });
  it("暴露 mxBridge 且 on 过滤事件包络", async () => {
    await import("../src/preload");
    const exposed = (
      electron as unknown as {
        __exposed: Record<
          string,
          {
            on: (topic: string, h: (p: unknown) => void) => void;
            invoke: (c: string, p: unknown) => Promise<unknown>;
          }
        >;
      }
    ).__exposed;
    expect(exposed.mxBridge).toBeDefined();
    expect(typeof exposed.mxBridge.invoke).toBe("function");
    expect(typeof exposed.mxBridge.on).toBe("function");
    // on 注册 listener：事件包络过滤
    const ipcRenderer = electron.ipcRenderer as unknown as { on: ReturnType<typeof vi.fn> };
    exposed.mxBridge.on("task.node", () => undefined);
    expect(ipcRenderer.on).toHaveBeenCalled();
    const reg = ipcRenderer.on.mock.calls[0];
    const listener = reg[1] as (_e: unknown, envelope: unknown) => void;
    let got: unknown = null;
    const handler = (p: unknown) => {
      got = p;
    };
    exposed.mxBridge.on("task.node", handler);
    const reg2 = ipcRenderer.on.mock.calls[1];
    const listener2 = reg2[1] as (_e: unknown, envelope: unknown) => void;
    listener2(undefined, {
      kind: "req",
      requestId: "x",
      channel: "c",
      payload: null,
      meta: { ts: 0 },
    });
    expect(got).toBeNull();
    listener2(undefined, {
      kind: "evt",
      eventId: "e1",
      topic: "task.node",
      payload: { n: 1 },
      meta: { ts: 0 },
    });
    expect(got).toEqual({ n: 1 });
    listener2(undefined, {
      kind: "evt",
      eventId: "bad",
      topic: "task.node",
      payload: {},
      meta: { ts: "bad" },
    });
    expect(got).toEqual({ n: 1 });
    const off = exposed.mxBridge.on("task.node", () => undefined);
    off();
    off();
    expect(
      (electron.ipcRenderer as unknown as { removeListener: ReturnType<typeof vi.fn> })
        .removeListener,
    ).toHaveBeenCalled();
    void listener;
  });

  it("preload rejects undeclared channels and topics, and wraps requests in req envelopes", async () => {
    const exposed = (
      electron as unknown as {
        __exposed: Record<
          string,
          {
            invoke: (c: string, p: unknown) => Promise<unknown>;
            on: (t: string, h: (p: unknown) => void) => () => void;
          }
        >;
      }
    ).__exposed;
    expect(() => exposed.mxBridge.invoke("renderer.arbitrary", {})).toThrow(/未声明/);
    expect(() => exposed.mxBridge.on("renderer.arbitrary", () => undefined)).toThrow(/未声明/);
    const invoke = electron.ipcRenderer.invoke as unknown as ReturnType<typeof vi.fn>;
    await exposed.mxBridge.invoke("app.getState", {});
    expect(invoke).toHaveBeenCalledWith(
      "app.getState",
      expect.objectContaining({
        kind: "req",
        channel: "app.getState",
        payload: {},
        meta: expect.objectContaining({
          traceId: expect.stringMatching(/^ipc-/),
          correlationId: expect.any(String),
        }),
      }),
    );
    const offs = Array.from({ length: 32 }, () =>
      exposed.mxBridge.on("task.done", () => undefined),
    );
    expect(() => exposed.mxBridge.on("task.done", () => undefined)).toThrow(/订阅数量/);
    for (const off of offs) off();
  });
});
