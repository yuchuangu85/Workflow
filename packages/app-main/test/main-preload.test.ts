// main/preload 胶水测试（S21 覆盖率补充）：mock electron 验证装配路径。
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
  const ipcHandlers = new Map<string, unknown>();
  const exposed: Record<string, unknown> = {};
  const navHandlers = new Map<string, (...a: unknown[]) => void>();
  const openHandlers: Array<(d: { url: string }) => unknown> = [];
  class FakeWindow {
    webContents = {
      send: vi.fn(),
      setWindowOpenHandler: (fn: (d: { url: string }) => unknown) => {
        openHandlers.push(fn);
      },
      on: (event: string, fn: (...a: unknown[]) => void) => {
        navHandlers.set(event, fn);
      },
    };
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
      on: vi.fn(),
      quit: vi.fn(),
    },
    dialog: {
      showSaveDialog: vi.fn().mockResolvedValue({ canceled: true }),
    },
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

const mainHome = fs.mkdtempSync(path.join(os.tmpdir(), "mx-main-home-"));
const origHome = process.env.MX_AGENT_HOME;

describe("main.ts 装配（S21）", () => {
  it("whenReady 后注册 IPC handlers 并创建窗口", async () => {
    process.env.MX_AGENT_HOME = mainHome;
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
    expect(map.has("report.getConfig")).toBe(true);
    expect(map.has("report.saveConfig")).toBe(true);
    expect(map.has("report.selectDirectory")).toBe(true);
    expect(map.has("report.export")).toBe(true);
    expect(map.has("app.openPath")).toBe(true);
    expect(map.has("mcp.reconnect")).toBe(true);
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
    void listener;
  });
});
