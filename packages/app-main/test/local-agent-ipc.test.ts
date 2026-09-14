import { describe, expect, it, vi } from "vitest";
import { LOCAL_AGENT_CHANNELS } from "@jira/shared-ipc";
import { createLocalAgentHandlers, registerLocalAgentIpcHandlers } from "../src/local-agent-ipc";
import type { LocalAgentService } from "../src/local-agent-service";

function fakeService() {
  return {
    discover: vi.fn(() => ({ generatedAt: "now", candidates: [], warnings: [] })),
    previewImport: vi.fn(() => ({ canImport: false })),
    import: vi.fn(() => ({ id: "record" })),
    refresh: vi.fn(() => ({ id: "record", sourceStatus: "unchanged", changed: false, refreshRequired: false })),
    remove: vi.fn(() => ({ ok: true })),
    test: vi.fn(() => ({ ok: true, message: "ok" })),
    list: vi.fn(() => []),
  } as unknown as LocalAgentService;
}

describe("Local Agent IPC", () => {
  it("registers all discovery/import lifecycle channels", () => {
    const registered = new Map<string, unknown>();
    registerLocalAgentIpcHandlers(
      { handle: (channel, listener) => registered.set(channel, listener) },
      { storageFile: "/tmp/unused-local-agents.json", service: fakeService() },
    );
    expect([...registered.keys()]).toEqual(Object.values(LOCAL_AGENT_CHANNELS));
  });

  it("validates payloads and forwards only typed metadata requests", async () => {
    const service = fakeService();
    const handlers = createLocalAgentHandlers(service);
    await handlers.discover({ kind: "codex", projectPath: "/tmp/project" });
    expect(service.discover).toHaveBeenCalledWith({ kind: "codex", projectPath: "/tmp/project" });
    await handlers.previewImport({ candidateId: "codex:abc", mode: "task-snapshot" });
    expect(service.previewImport).toHaveBeenCalledWith({ candidateId: "codex:abc", mode: "task-snapshot" });
    await handlers.import({
      candidateId: "codex:abc",
      mode: "import-safe-fields",
      confirmationToken: "token",
      confirmation: { accepted: true, fields: ["safe.model"] },
    });
    expect(service.import).toHaveBeenCalledWith({
      candidateId: "codex:abc",
      confirmationToken: "token",
      mode: "import-safe-fields",
      confirmation: { accepted: true, fields: ["safe.model"] },
    });
    expect(() => handlers.import({
      candidateId: "codex:abc",
      mode: "import-safe-fields",
      confirmation: { accepted: "yes", fields: [] },
    })).toThrow("accepted");
    await handlers.list({ kind: "codex" });
    expect(service.list).toHaveBeenCalledWith({ kind: "codex" });
    expect(() => handlers.test({})).toThrow("缺少 id 或 candidateId");
  });

  it("可拒绝非受信任的 Electron sender", () => {
    const service = fakeService();
    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    registerLocalAgentIpcHandlers(
      { handle: (channel, listener) => registered.set(channel, listener) },
      { storageFile: "/tmp/unused-local-agents.json", service, isTrustedSender: () => false },
    );
    expect(() => registered.get(LOCAL_AGENT_CHANNELS.list)?.({}, {})).toThrow("未授权");
    expect(service.list).not.toHaveBeenCalled();
  });
});
