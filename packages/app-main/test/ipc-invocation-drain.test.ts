import { describe, expect, it, vi } from "vitest";
import { createDrainingIpcMain } from "../src/ipc-security";

describe("renderer business invocation drain", () => {
  it("waits for already admitted non-task operations and rejects new admission", async () => {
    const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const port = createDrainingIpcMain({ handle: (channel, handler) => { handlers.set(channel, handler); } });
    let resolve!: (value: unknown) => void;
    const work = new Promise(done => { resolve = done; });
    const build = vi.fn(() => work);
    port.handle("index.build", build);
    const pending = handlers.get("index.build")!(null, { repoId: "fixture" });
    let drained = false;
    const closing = port.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(build).toHaveBeenCalledWith(null, { repoId: "fixture" });
    expect(drained).toBe(false);
    expect(() => handlers.get("index.build")!(null, {})).toThrow(/正在关闭/);
    expect(build).toHaveBeenCalledTimes(1);
    resolve({ ok: true });
    await expect(pending).resolves.toEqual({ ok: true });
    await closing;
    expect(drained).toBe(true);
  });

  it("drains failed operations without hiding their rejection from the caller", async () => {
    let invoke!: (event: unknown, payload: unknown) => unknown;
    const port = createDrainingIpcMain({ handle: (_channel, handler) => { invoke = handler; } });
    const error = new Error("operation already stopped with failure");
    port.handle("repo.sync", () => { throw error; });
    const pending = invoke(null, {});
    await expect(pending).rejects.toBe(error);
    await expect(port.drain()).resolves.toBeUndefined();
    await expect(port.drain()).resolves.toBeUndefined();
  });
});
