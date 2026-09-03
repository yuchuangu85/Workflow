import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { AgentService, type AgentSkillSelectionEvent } from "../src/agent-service";
import type { AgentToolResult, ToolLoopEvent, ToolLoopProviderInput } from "@mx/agent-runtime";
import type { SkillCatalogProvider } from "../src/agent-skill-catalog";

function service(options?: ConstructorParameters<typeof AgentService>[2]): AgentService {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agent-service-"));
  return new AgentService(path.join(root, "agents"), path.join(root, "agents-state.json"), options);
}

const manifest = {
  agentManifest: 1 as const,
  id: "checkout-review",
  name: "结算分析 Agent",
  version: "1.0.0",
  category: ["business"],
  description: "定位结算和状态流转问题",
  match: { anyOf: [{ field: "keyword" as const, in: ["结算失败"] }] },
  parallelizable: true,
  handoff: { accepts: [], emits: [] },
  prompt: "分析结算状态和相关源码。",
};

describe("AgentService", () => {
  it("保存、启用 Agent 后按证据路由并执行只读分析", async () => {
    const agents = service();
    expect(agents.list().some((entry) => entry.id === "general" && entry.level === "builtin")).toBe(
      true,
    );

    agents.save(manifest);
    expect(agents.list().find((entry) => entry.id === manifest.id)?.status).toBe("enabled");
    const route = await agents.route({
      taskId: "task-1",
      ticket: { key: "MX-1", title: "结算失败" },
      evidence: { summary: "结算失败", keywords: ["结算失败"] },
    });
    expect(route.primary).toEqual([manifest.id]);

    const results = await agents.analyze(
      {
        taskId: "task-1",
        ticket: { key: "MX-1", title: "结算失败" },
        evidence: { summary: "结算失败", keywords: ["结算失败"] },
      },
      route.primary,
    );
    expect(results[0]).toMatchObject({
      agentId: manifest.id,
      planDraft: { strategy: "结算分析 Agent只读分析" },
    });
  });

  it("从包含 manifest.json 的 Agent 文件夹导入，并默认保持禁用", async () => {
    const agents = service();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agent-folder-"));
    const imported = { ...manifest, id: "folder-import" };
    fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(imported));

    const result = await agents.importDirectory(async () => folder);

    expect(result).toMatchObject({
      canceled: false,
      imported: 1,
      id: "folder-import",
      sourcePath: folder,
    });
    expect(agents.list().find((entry) => entry.id === "folder-import")?.status).toBe("disabled");
  });

  it("按 Agent 路由结果动态加载相关 Skill，并记录来源与哈希", async () => {
    const events: AgentSkillSelectionEvent[] = [];
    const loads: Array<{ scopeId?: string }> = [];
    const catalog: SkillCatalogProvider = {
      list: async () => [
        {
          id: "checkout-recovery",
          name: "checkout-recovery",
          description: "定位结算失败与订单状态问题",
          source: "/skills/business",
        },
      ],
      load: async (entry, options) => {
        loads.push({ ...options });
        return {
          ...entry,
          version: "1.0.0",
          instructions: "按订单状态机检查结算失败。",
          sha256: "a".repeat(64),
          scripts: [
            {
              path: "scripts/recover.py",
              content: "print('recover')",
              sha256: "b".repeat(64),
              size: 16,
            },
          ],
        };
      },
    };
    const agents = service({
      skillCatalog: catalog,
      onSkillSelection: (event) => events.push(event),
    });
    agents.save(manifest);

    const results = await agents.analyze(
      {
        taskId: "task-skill",
        ticket: { key: "MX-2", title: "结算失败" },
        evidence: { summary: "结算失败", keywords: ["结算失败"] },
      },
      [manifest.id],
    );

    expect(loads).toEqual([{ scopeId: "task-skill" }]);
    expect(results[0].evidenceRefs).toContain(`skill:checkout-recovery@${"a".repeat(12)}`);
    expect(results[0].planDraft?.summary).toContain("checkout-recovery");
    expect(events).toEqual([
      expect.objectContaining({
        taskId: "task-skill",
        agentId: manifest.id,
        status: "selected",
        skillId: "checkout-recovery",
        source: "/skills/business",
        sha256: "a".repeat(64),
        scripts: [
          {
            path: "scripts/recover.py",
            sha256: "b".repeat(64),
            size: 16,
          },
        ],
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain("print('recover')");
  });
});

it("通过受控 Provider 运行持久化 Tool Loop，并在下一 Turn 回填 Host 执行的结果", async () => {
  const events: ToolLoopEvent[] = [];
  const providerCalls: Array<{ turn: number; results: readonly AgentToolResult[] }> = [];
  const toolCalls: string[] = [];
  const controlledProvider = {
    nextTurn: async (input: ToolLoopProviderInput) => {
      providerCalls.push({ turn: input.turn, results: input.toolResults });
      return input.turn === 1
        ? {
            assistantText: "先读取目录",
            toolCalls: [{ callId: "catalog-1", name: "list_skills", input: {} }],
            finishReason: "tool_calls" as const,
          }
        : {
            assistantText: JSON.stringify({
              agentId: "checkout-review",
              hypotheses: [],
              suspects: [],
              confidence: 0.8,
              evidenceRefs: ["catalog"],
            }),
            toolCalls: [],
            finishReason: "stop" as const,
          };
    },
  };
  const agents = service({
    toolLoop: {
      provider: controlledProvider,
      executor: {
        execute: async (toolCall) => {
          toolCalls.push(toolCall.name);
          return {
            kind: "read" as const,
            callId: toolCall.callId,
            toolName: toolCall.name,
            ok: true,
            output: [{ id: "checkout-recovery" }],
            summary: "1 Application Skill listed",
          };
        },
      },
    },
  });
  agents.save(manifest);

  const results = await agents.analyze(
    {
      taskId: "task-tool-loop",
      ticket: { key: "MX-TOOL", title: "结算失败" },
      evidence: { summary: "结算失败" },
      onToolLoopEvent: async (event) => void events.push(event),
    },
    [manifest.id],
  );

  expect(toolCalls).toEqual(["list_skills"]);
  expect(providerCalls).toEqual([
    { turn: 1, results: [] },
    {
      turn: 2,
      results: [
        expect.objectContaining({ callId: "catalog-1", toolName: "list_skills", ok: true }),
      ],
    },
  ]);
  expect(events.map((event) => event.type)).toEqual([
    "started",
    "turn",
    "tool-call",
    "tool-call",
    "tool-call",
    "tool-result",
    "turn",
    "stopped",
  ]);
  expect(results).toEqual([
    expect.objectContaining({
      agentId: manifest.id,
      confidence: 0.8,
      evidenceRefs: ["catalog", expect.stringMatching(/^tool-loop:agent-task-tool-loop-/)],
    }),
  ]);
});

it("将 Agent allow-list 与任务 Gate 作为独立能力约束传给每次 Tool Loop", async () => {
  let authority: { agentAllowList: string[]; taskGate: string[] } | undefined;
  const agents = service({
    toolLoop: {
      provider: {
        nextTurn: async () => ({
          assistantText: JSON.stringify({
            agentId: "sandboxed-review",
            hypotheses: [],
            suspects: [],
            confidence: 0.5,
            evidenceRefs: [],
          }),
          toolCalls: [],
          finishReason: "stop" as const,
        }),
      },
      executorFactory: (scope) => {
        authority = scope.capabilityAuthority;
        return {
          execute: async () => {
            throw new Error("provider must not request a Tool");
          },
        };
      },
    },
  });
  agents.save({
    ...manifest,
    id: "sandboxed-review",
    tools: { capabilities: ["python", "network", "not-a-capability"] },
  });

  await agents.analyze(
    {
      taskId: "task-capability-gate",
      ticket: { key: "MX-CAP", title: "结算失败" },
      evidence: { summary: "结算失败" },
      applicationSkillTaskCapabilities: ["python", "network", "secrets"],
    },
    ["sandboxed-review"],
  );

  expect(authority).toEqual({ agentAllowList: ["network", "python"], taskGate: ["network", "python", "secrets"] });
});

describe("AgentService Tool Loop fallback boundaries", () => {
  it("marks deterministic analysis when no real Tool Loop is configured", async () => {
    const agents = service();
    agents.save(manifest);
    const [result] = await agents.analyze(
      {
        taskId: "task-no-tool-loop",
        ticket: { key: "MX-NO-LLM", title: "结算失败" },
        evidence: { summary: "结算失败", keywords: ["结算失败"] },
      },
      [manifest.id],
    );
    expect(result!.evidenceRefs).toContain("tool-loop:not-configured");
  });

  it("does not hide a configured Provider failure behind the deterministic analyzer", async () => {
    const agents = service({
      toolLoop: {
        provider: { nextTurn: async () => Promise.reject(new Error("provider offline")) },
        executor: {
          execute: async () => {
            throw new Error("executor must not run after provider failure");
          },
        },
      },
    });
    agents.save(manifest);
    const [result] = await agents.analyze(
      {
        taskId: "task-provider-failure",
        ticket: { key: "MX-OFFLINE", title: "结算失败" },
        evidence: { summary: "结算失败", keywords: ["结算失败"] },
      },
      [manifest.id],
    );
    expect(result).toMatchObject({
      agentId: manifest.id,
      hypotheses: [],
      suspects: [],
      confidence: 0,
      evidenceRefs: [
        expect.stringMatching(/^tool-loop:agent-task-provider-failure-/),
        "tool-loop:provider_error",
      ],
    });
    expect(result!.evidenceRefs).not.toContain("tool-loop:not-configured");
  });
});

describe("Agent Application Skill bindings", () => {
  it("persists pinned, automatic, and no-Skill bindings without changing the Agent manifest", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agent-binding-"));
    const agentsDir = path.join(root, "agents");
    const stateFile = path.join(root, "agents-state.json");
    const agents = new AgentService(agentsDir, stateFile);
    agents.save(manifest);

    expect(agents.list().find((entry) => entry.id === manifest.id)?.binding).toEqual({
      mode: "automatic",
    });
    agents.setSkillBinding(manifest.id, {
      mode: "pinned",
      pinnedSkillId: "workspace/log-analysis",
    });
    expect(agents.list().find((entry) => entry.id === manifest.id)?.binding).toEqual({
      mode: "pinned",
      pinnedSkillId: "workspace/log-analysis",
    });

    const reloaded = new AgentService(agentsDir, stateFile);
    expect(reloaded.list().find((entry) => entry.id === manifest.id)?.binding).toEqual({
      mode: "pinned",
      pinnedSkillId: "workspace/log-analysis",
    });
    reloaded.setSkillBinding(manifest.id, { mode: "none" });
    expect(reloaded.list().find((entry) => entry.id === manifest.id)?.binding).toEqual({
      mode: "none",
    });
  });
});
