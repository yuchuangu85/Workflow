import { describe, expect, it, vi } from "vitest";
import { CHANNELS, TOPICS, TypedError, MAX_IPC_EVENT_BYTES } from "@jira/shared-ipc";
import { currentTrace } from "@jira/shared-telemetry";
import {
  createSecureIpcMain,
  createTrustedRendererGuard,
  createSecureBroadcast,
} from "../src/ipc-security";

const request = (channel: string, payload: unknown, requestId = "r1") => ({
  kind: "req" as const,
  requestId,
  channel,
  payload,
  meta: { ts: Date.now() },
});

function flatten(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>).flatMap(flatten);
}

describe("IPC security boundary", () => {
  it("uses the shared channel/topic allowlists and rejects unregistered channels", () => {
    expect(flatten(CHANNELS)).toContain("mcp.callTool");
    expect(flatten(CHANNELS)).toEqual(
      expect.arrayContaining([
        "task.moveToFront",
        "task.removeFromQueue",
        "task.pauseInQueue",
        "task.pauseQueue",
        "task.resumeQueue",
        "task.queueSnapshot",
      ]),
    );
    expect(flatten(TOPICS)).toContain("task.progress");
    const registered = new Map<string, unknown>();
    expect(() =>
      createSecureIpcMain(
        { handle: (channel, listener) => registered.set(channel, listener) },
        {
          isTrustedSender: () => true,
        },
      ).handle("renderer.arbitrary", () => undefined),
    ).toThrow("未声明");
  });

  it("checks exact sender/frame origin before invoking the handler", async () => {
    const listener = vi.fn(() => ({ ok: true }));
    let wrapped: ((event: unknown, payload: unknown) => Promise<unknown>) | undefined;
    createSecureIpcMain(
      {
        handle: (_channel, handler) => {
          wrapped = handler as typeof wrapped;
        },
      },
      {
        isTrustedSender: createTrustedRendererGuard({
          trustedWebContentsIds: () => new Set([7]),
          developmentUrl: "http://127.0.0.1:5173/",
        }),
      },
    ).handle(CHANNELS.app.getState, listener);
    const req = request(CHANNELS.app.getState, {});
    await expect(
      wrapped?.(
        {
          sender: { id: 7, getURL: () => "http://127.0.0.1:5173/" },
          senderFrame: { url: "http://127.0.0.1:5173/", parent: null },
        },
        req,
      ),
    ).resolves.toMatchObject({ kind: "res", ok: true, data: { ok: true } });
    expect(listener).toHaveBeenCalledWith(expect.anything(), {});
    await expect(
      wrapped?.(
        {
          sender: { id: 7, getURL: () => "http://127.0.0.1:51731/" },
          senderFrame: { url: "http://127.0.0.1:51731/", parent: null },
        },
        req,
      ),
    ).resolves.toMatchObject({ kind: "err", error: { code: "E_PERMISSION" } });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("propagates request trace/task metadata through the main handler and reports invocation", async () => {
    const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
    const onInvocation = vi.fn();
    const secure = createSecureIpcMain(
      {
        handle: (channel, handler) =>
          handlers.set(channel, handler as (event: unknown, payload: unknown) => Promise<unknown>),
      },
      { isTrustedSender: () => true, onInvocation },
    );
    secure.handle(CHANNELS.app.getState, () => currentTrace());
    const response = await handlers.get(CHANNELS.app.getState)!(
      {},
      {
        ...request(CHANNELS.app.getState, {}),
        meta: { ts: Date.now(), traceId: "trace-renderer-1", taskId: "task-renderer-1" },
      },
    );
    expect(response).toMatchObject({
      kind: "res",
      data: { traceId: "trace-renderer-1", taskId: "task-renderer-1" },
      meta: { traceId: "trace-renderer-1", taskId: "task-renderer-1" },
    });
    expect(onInvocation).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: CHANNELS.app.getState,
        traceId: "trace-renderer-1",
        taskId: "task-renderer-1",
        status: "ok",
      }),
    );
  });

  it("returns unified validation, permission and typed-error envelopes", async () => {
    const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
    const secure = createSecureIpcMain(
      {
        handle: (channel, handler) =>
          handlers.set(
            channel,
            handler as typeof handlers extends Map<string, infer V> ? V : never,
          ),
      },
      {
        isTrustedSender: () => true,
        maxPayloadBytes: 4,
      },
    );
    secure.handle(CHANNELS.app.getState, () => {
      throw new TypedError("E_PERMISSION", "拒绝");
    });
    const handler = handlers.get(CHANNELS.app.getState)!;
    await expect(
      handler({}, request(CHANNELS.app.getState, { too: "large" })),
    ).resolves.toMatchObject({
      kind: "err",
      error: { code: "E_PAYLOAD_TOO_LARGE" },
    });
    await expect(handler({}, request(CHANNELS.app.getState, {}))).resolves.toMatchObject({
      kind: "err",
      error: { code: "E_PERMISSION", message: "拒绝" },
    });
    await expect(
      handler(
        {},
        { kind: "req", requestId: "bad", channel: CHANNELS.app.getState, meta: { ts: 0 } },
      ),
    ).resolves.toMatchObject({
      kind: "err",
      error: { code: "E_VALIDATION" },
    });
  });

  it("bounds event size and event rate at the broadcast boundary", () => {
    const send = vi.fn();
    const broadcast = createSecureBroadcast(send);
    broadcast("task.progress", { value: "ok" });
    expect(send).toHaveBeenCalledTimes(1);
    broadcast("renderer.arbitrary", {});
    expect(send).toHaveBeenCalledTimes(1);
    broadcast("task.progress", { value: "x".repeat(MAX_IPC_EVENT_BYTES) });
    expect(send).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 119; i += 1) broadcast("task.progress", { i });
    expect(send).toHaveBeenCalledTimes(120);
    broadcast("task.progress", { overflow: true });
    expect(send).toHaveBeenCalledTimes(120);
  });
});
