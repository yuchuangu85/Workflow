import { describe, expect, it } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { localAgentApi } from "../src/local-agent-api";

describe("localAgentApi", () => {
  it("uses local-agent channels and exposes only DTO responses", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const bridge: IpcBridge = {
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return { ok: true, data: { candidates: [], warnings: [] } };
      },
      on: () => () => undefined,
    };
    const api = localAgentApi(bridge);
    await api.discover({ kind: "codex" });
    await api.previewImport({ candidateId: "codex:abc" });
    await api.import({
      candidateId: "codex:abc",
      mode: "task-snapshot",
      confirmationToken: "preview-token",
      confirmation: { accepted: true, fields: ["safe.model"] },
    });
    await api.refresh("local-agent:abc");
    await api.remove("local-agent:abc");
    await api.test({ candidateId: "codex:abc" });
    await api.list({ kind: "codex" });
    expect(calls.map((call) => call.channel)).toEqual([
      "local-agent.discover",
      "local-agent.preview-import",
      "local-agent.import",
      "local-agent.refresh",
      "local-agent.remove",
      "local-agent.test",
      "local-agent.list",
    ]);
  });
});
