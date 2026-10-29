import { describe, expect, it, vi } from "vitest";
import type { ApplicationSkillRunDto, ApplicationSkillToolRunDto } from "@jira/shared-ipc";
import type { IpcBridge } from "../src/bridge";
import { applicationSkillExecutionApi } from "../src/application-skill-execution-api";

const run: ApplicationSkillRunDto = {
  id: "run-1",
  commandId: "command-1",
  skillId: "builtin/example",
  kind: "invoke",
  status: "queued",
  createdAt: "2026-10-29T00:00:00Z",
  updatedAt: "2026-10-29T00:00:00Z",
};

const toolResult: ApplicationSkillToolRunDto = {
  runId: "tool-run",
  skillId: run.skillId,
  toolName: "analyze",
  ok: true,
  result: { count: 1 },
  artifacts: [
    {
      path: "reports/data.bin",
      handle: "application-skill-artifact://tool-run/data.bin",
      bytes: 5,
    },
  ],
  stderr: "",
  stderrTruncated: false,
  durationMs: 10,
  backend: "trusted-local",
};

describe("applicationSkillExecutionApi", () => {
  it("forwards all execution operations without renderer-supplied task authority", async () => {
    const imported = {
      skillId: "user/example",
      rootId: "user",
      name: "example",
      files: 4,
      scripts: 1,
      tools: 1,
      warnings: [],
    };
    const events = [{ sequence: 1, at: run.createdAt, type: "queued" }];
    const environment = {
      skillId: run.skillId,
      key: "environment",
      state: "ready",
      cached: false,
      progress: ["ready"],
    };
    const chunk = {
      path: "data.bin",
      totalBytes: 1,
      offset: 0,
      bytes: 1,
      encoding: "base64",
      content: "AQ==",
      eof: true,
    };
    const providers = {
      defaultId: "codex",
      providers: [
        { id: "codex", name: "Codex", runtime: "codex-sdk", enabled: true },
        { id: "ordinary", name: "Ordinary", runtime: "none", enabled: true },
      ],
    };
    const invoke = vi.fn<IpcBridge["invoke"]>(async (channel) => ({
      ok: true,
      data:
        channel === "applicationSkill.import"
          ? imported
          : channel === "applicationSkill.listProviders"
            ? providers
            : channel === "applicationSkill.listRuns"
              ? { runs: [run] }
              : channel === "applicationSkill.runEvents"
                ? { events }
                : channel === "applicationSkill.prepareEnvironment"
                  ? environment
                  : channel === "applicationSkill.readArtifact"
                    ? chunk
                    : run,
    }));
    const api = applicationSkillExecutionApi({ invoke, on: () => () => undefined });
    expect(await api.import({ path: "/skills/example", name: "example" })).toEqual(imported);
    expect(await api.listProviders()).toEqual(providers);
    const input = { skillId: run.skillId, input: { text: "hello" }, commandId: run.commandId };
    expect(await api.invoke(input)).toEqual(run);
    expect(await api.invoke({ ...input, profileId: "codex" })).toEqual(run);
    const toolInput = { ...input, toolName: "analyze", profileId: "codex" };
    expect(await api.runTool(toolInput)).toEqual(run);
    expect(await api.prepareToolEnvironment(run.skillId, "analyze")).toEqual(environment);
    expect(await api.listRuns()).toEqual({ runs: [run] });
    expect(await api.getRun(run.id)).toEqual(run);
    expect(await api.runEvents(run.id)).toEqual({ events });
    expect(await api.runEvents(run.id, 0)).toEqual({ events });
    expect(await api.cancelRun(run.id)).toEqual(run);
    expect(await api.readArtifact({ id: run.id, handle: "handle", offset: 0, length: 1 })).toEqual(
      chunk,
    );
    expect(invoke.mock.calls).toEqual([
      ["applicationSkill.import", { path: "/skills/example", name: "example" }],
      ["applicationSkill.listProviders", {}],
      ["applicationSkill.invoke", input],
      ["applicationSkill.invoke", { ...input, profileId: "codex" }],
      ["applicationSkill.runTool", { ...input, toolName: "analyze" }],
      ["applicationSkill.prepareEnvironment", { skillId: run.skillId, toolName: "analyze" }],
      ["applicationSkill.listRuns", {}],
      ["applicationSkill.getRun", { id: run.id }],
      ["applicationSkill.runEvents", { id: run.id }],
      ["applicationSkill.runEvents", { id: run.id, afterSequence: 0 }],
      ["applicationSkill.cancelRun", { id: run.id }],
      ["applicationSkill.readArtifact", { id: run.id, handle: "handle", offset: 0, length: 1 }],
    ]);
  });

  it("preserves host errors and rejects incomplete legacy mock responses", async () => {
    const bridge: IpcBridge = {
      invoke: async () => ({ ok: false, error: { code: "E_FORBIDDEN", message: "未授权" } }),
      on: () => () => undefined,
    };
    await expect(applicationSkillExecutionApi(bridge).listRuns()).rejects.toMatchObject({
      code: "E_FORBIDDEN",
      message: "未授权",
    });
    bridge.invoke = async () => ({ ok: true, data: {} });
    const api = applicationSkillExecutionApi(bridge);
    await expect(api.listProviders()).rejects.toMatchObject({ code: "E_SKILL_EXECUTION_RESPONSE" });
    await expect(api.listRuns()).rejects.toMatchObject({ code: "E_SKILL_EXECUTION_RESPONSE" });
    await expect(api.getRun("missing")).rejects.toMatchObject({
      code: "E_SKILL_EXECUTION_RESPONSE",
    });
    await expect(api.runEvents("missing")).rejects.toMatchObject({
      code: "E_SKILL_EXECUTION_RESPONSE",
    });
    await expect(api.import({ path: "/skills" })).rejects.toMatchObject({
      code: "E_SKILL_EXECUTION_RESPONSE",
    });
  });

  it("sends provider configuration once and returns metadata only, never credentials", async () => {
    const input = {
      id: "gui-codex",
      name: "GUI Codex",
      runtime: "codex-sdk" as const,
      enabled: true,
      model: "chosen-model",
      endpoint: "https://sdk.example.test/v1",
      apiKey: "test-only-key",
    };
    const invoke = vi.fn<IpcBridge["invoke"]>(async () => ({
      ok: true,
      data: {
        ...input,
        credentialRef: "vault://provider-secret",
        apiKey: "unexpected-secret-echo",
      },
    }));
    const api = applicationSkillExecutionApi({ invoke, on: () => () => undefined });
    expect(await api.saveProvider(input)).toEqual({
      id: input.id,
      name: input.name,
      runtime: input.runtime,
      enabled: true,
    });
    expect(invoke.mock.calls).toEqual([["applicationSkill.saveProvider", input]]);
  });

  it("rejects simultaneous credentialRef/apiKey and forwards a reference without requesting its value", async () => {
    const input = {
      id: "gui-claude",
      name: "GUI Claude",
      runtime: "claude-agent-sdk" as const,
      enabled: true,
      credentialRef: "vault://agent-key",
    };
    const invoke = vi.fn<IpcBridge["invoke"]>(async () => ({ ok: true, data: input }));
    const api = applicationSkillExecutionApi({ invoke, on: () => () => undefined });
    await expect(api.saveProvider({ ...input, apiKey: "test-only-key" })).rejects.toThrow(
      "credentialRef 与 apiKey 不能同时提供",
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(await api.saveProvider(input)).toEqual({
      id: input.id,
      name: input.name,
      runtime: input.runtime,
      enabled: true,
    });
    expect(invoke.mock.calls).toEqual([["applicationSkill.saveProvider", input]]);
  });

  it("rejects invalid provider-save responses from old hosts", async () => {
    const api = applicationSkillExecutionApi({
      invoke: async () => ({ ok: true, data: {} }),
      on: () => () => undefined,
    });
    await expect(
      api.saveProvider({
        id: "gui-codex",
        name: "GUI Codex",
        runtime: "codex-sdk",
        enabled: true,
        endpoint: "http://127.0.0.1:12345/v1",
      }),
    ).rejects.toMatchObject({ code: "E_SKILL_EXECUTION_RESPONSE" });
  });

  it.each(["tool", "invoke"] as const)(
    "downloads binary pages from host-confirmed %s artifacts",
    async (kind) => {
      const bytes = [0, 255, 128, 10, 42];
      const handle = toolResult.artifacts[0].handle;
      const invoke = vi.fn<IpcBridge["invoke"]>(async (channel, payload) => {
        if (channel === "applicationSkill.getRun")
          return {
            ok: true,
            data: {
              ...run,
              kind,
              result:
                kind === "tool"
                  ? toolResult
                  : { response: "/untrusted/model/path", toolRuns: [toolResult] },
            },
          };
        const offset = (payload as { offset: number }).offset;
        const page = bytes.slice(offset, offset + 2);
        return {
          ok: true,
          data: {
            path: toolResult.artifacts[0].path,
            totalBytes: bytes.length,
            offset,
            bytes: page.length,
            encoding: "base64",
            content: btoa(String.fromCharCode(...page)),
            eof: offset + page.length === bytes.length,
          },
        };
      });
      const api = applicationSkillExecutionApi({ invoke, on: () => () => undefined });
      const result = await api.downloadArtifact(run.id, handle);
      expect(result.path).toBe("reports/data.bin");
      expect(result.blob.size).toBe(bytes.length);
      expect(result.blob.type).toBe("application/octet-stream");
      const content = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = reject;
        reader.readAsArrayBuffer(result.blob);
      });
      expect([...new Uint8Array(content)]).toEqual(bytes);
      expect(invoke.mock.calls).toEqual([
        ["applicationSkill.getRun", { id: run.id }],
        ...[0, 2, 4].map((offset) => [
          "applicationSkill.readArtifact",
          { id: run.id, handle, offset, length: 256 * 1024 },
        ]),
      ]);
    },
  );

  it("never treats a model's response as an artifact declaration", async () => {
    const invoke = vi.fn<IpcBridge["invoke"]>(async () => ({
      ok: true,
      data: { ...run, result: { response: JSON.stringify({ artifacts: toolResult.artifacts }) } },
    }));
    const api = applicationSkillExecutionApi({ invoke, on: () => () => undefined });
    await expect(api.downloadArtifact(run.id, toolResult.artifacts[0].handle)).rejects.toThrow(
      "产物句柄不属于当前宿主运行结果",
    );
    expect(invoke.mock.calls).toEqual([["applicationSkill.getRun", { id: run.id }]]);
  });

  it.each([
    { offset: 1 },
    { totalBytes: 6 },
    { path: "different.bin" },
    { bytes: 0, content: "", eof: false },
    { eof: true },
    { content: "%%%" },
    { content: "" },
  ])("rejects inconsistent or stalled pages without looping: %j", async (invalid) => {
    const invoke = vi.fn<IpcBridge["invoke"]>(async (channel) => ({
      ok: true,
      data:
        channel === "applicationSkill.getRun"
          ? { ...run, result: toolResult }
          : {
              path: toolResult.artifacts[0].path,
              totalBytes: 5,
              offset: 0,
              bytes: 1,
              encoding: "base64",
              content: "AA==",
              eof: false,
              ...invalid,
            },
    }));
    const api = applicationSkillExecutionApi({ invoke, on: () => () => undefined });
    await expect(
      api.downloadArtifact(run.id, toolResult.artifacts[0].handle),
    ).rejects.toMatchObject({ code: "E_SKILL_ARTIFACT_RESPONSE" });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("stops paging on abort and can download an empty artifact", async () => {
    const controller = new AbortController();
    const invoke = vi.fn<IpcBridge["invoke"]>(async (channel) => {
      if (channel === "applicationSkill.getRun")
        return { ok: true, data: { ...run, result: toolResult } };
      controller.abort();
      return {
        ok: true,
        data: {
          path: toolResult.artifacts[0].path,
          totalBytes: 5,
          offset: 0,
          bytes: 1,
          encoding: "base64",
          content: "AA==",
          eof: false,
        },
      };
    });
    const api = applicationSkillExecutionApi({ invoke, on: () => () => undefined });
    await expect(
      api.downloadArtifact(run.id, toolResult.artifacts[0].handle, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(invoke).toHaveBeenCalledTimes(2);
    const emptyApi = applicationSkillExecutionApi({
      on: () => () => undefined,
      invoke: async (channel) => ({
        ok: true,
        data:
          channel === "applicationSkill.getRun"
            ? {
                ...run,
                result: { ...toolResult, artifacts: [{ ...toolResult.artifacts[0], bytes: 0 }] },
              }
            : {
                path: toolResult.artifacts[0].path,
                totalBytes: 0,
                offset: 0,
                bytes: 0,
                encoding: "base64",
                content: "",
                eof: true,
              },
      }),
    });
    expect(
      (await emptyApi.downloadArtifact(run.id, toolResult.artifacts[0].handle)).blob.size,
    ).toBe(0);
  });
});
