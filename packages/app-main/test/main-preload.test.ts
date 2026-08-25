// main/preload 胶水测试（S21 覆盖率补充）：mock electron 验证装配路径。
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
  const ipcHandlers = new Map<string, unknown>();
  const exposed: Record<string, unknown> = {};
  class FakeWindow {
    webContents = { send: vi.fn() };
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
    expect(map.has("report.export")).toBe(true);
    expect(map.has("mcp.reconnect")).toBe(true);
    void ipcMain;
    if (origHome === undefined) delete process.env.MX_AGENT_HOME;
    else process.env.MX_AGENT_HOME = origHome;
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
