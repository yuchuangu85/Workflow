import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import type { Analyzer } from "@jira/agent-runtime";
import {
  AgentService,
  AgentSkillBlockedError,
  type AgentSkillActivationEvent,
} from "../src/agent-service";
import type { SkillCatalogProvider } from "../src/agent-skill-catalog";

const trustedAnalyzer: Analyzer = {
  analyze: async (agent, context) => {
    const skill = context.skills?.[0];
    return {
      agentId: agent.descriptor.id,
      hypotheses: [],
      suspects: [],
      confidence: 0.8,
      evidenceRefs: ["summary", ...(skill ? [`skill:${skill.id}`] : [])],
      planDraft: {
        strategy: `${agent.descriptor.name}只读分析`,
        summary: skill ? `使用 ${skill.id} 分析` : "基于冻结证据分析",
        rootCause: "待验证",
        files: [],
        risk: "low",
        testPlan: "复核证据",
      },
    };
  },
};

function service(options: ConstructorParameters<typeof AgentService>[2] = {}): AgentService {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agent-service-"));
  return new AgentService(path.join(root, "agents"), path.join(root, "agents-state.json"), {
    analyzer: trustedAnalyzer,
    ...options,
  });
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

  it("人工改派仅做纯校验/决策，不重复发送 host route event", async () => {
    const events: unknown[] = [];
    const agents = service({ onAgentEvent: (event) => events.push(event) });
    agents.save(manifest);
    const input = {
      taskId: "task-override",
      ticket: { key: "MX-OVERRIDE", title: "结算失败" },
      evidence: { summary: "结算失败", keywords: ["结算失败"] },
    };

    await agents.route(input);
    expect(
      events.filter((event) => (event as { type?: unknown }).type === "route.decision"),
    ).toHaveLength(0);

    expect(agents.overrideRoute(input, [manifest.id], "用户人工改派")).toMatchObject({
      primary: [manifest.id],
      confidence: 1,
      reason: "用户人工改派",
      source: "override",
      evidenceRefs: ["summary"],
    });

    expect(
      events.filter((event) => (event as { type?: unknown }).type === "route.decision"),
    ).toHaveLength(0);

    agents.setEnabled(manifest.id, false);
    expect(() => agents.overrideRoute(input, [manifest.id])).toThrow(
      `Agent 不存在或未启用: ${manifest.id}`,
    );
    expect(() => agents.overrideRoute(input, ["missing-agent"])).toThrow(
      "Agent 不存在或未启用: missing-agent",
    );
  });

  it("仅在显式提交后持久化人工路由偏好，并在重启后的跨任务 L1 路由生效", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agent-preference-"));
    const agentsDir = path.join(root, "agents");
    const stateFile = path.join(root, "agents-state.json");
    const alternate = { ...manifest, id: "checkout-alternate", name: "备用结算 Agent" };
    const input = {
      taskId: "task-current",
      ticket: { key: "MX-PREF-1", title: "结算失败" },
      evidence: { summary: "结算失败", keywords: ["结算失败"] },
    };
    try {
      const first = new AgentService(agentsDir, stateFile, { analyzer: trustedAnalyzer });
      first.save(alternate);
      first.save(manifest);

      first.overrideRoute(input, [manifest.id], "用户人工改派");
      expect(JSON.parse(fs.readFileSync(stateFile, "utf8"))).toMatchObject({
        version: 3,
        routePreferences: {},
      });

      first.commitRoutePreference(input, manifest.id);
      expect(JSON.parse(fs.readFileSync(stateFile, "utf8"))).toMatchObject({
        version: 3,
        routePreferences: { 结算失败: manifest.id },
      });

      const restarted = new AgentService(agentsDir, stateFile, { analyzer: trustedAnalyzer });
      await expect(
        restarted.route({
          ...input,
          taskId: "task-future",
          ticket: { ...input.ticket, key: "MX-PREF-2" },
        }),
      ).resolves.toMatchObject({ primary: [manifest.id], source: "l1" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("迁移 v2 Agent 状态时保留条目并初始化空路由偏好", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agent-state-v2-"));
    const agentsDir = path.join(root, "agents");
    const stateFile = path.join(root, "agents-state.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 2,
        entries: { general: { enabled: false, deleted: false, binding: { mode: "none" } } },
      }),
    );
    try {
      const agents = new AgentService(agentsDir, stateFile, { analyzer: trustedAnalyzer });
      expect(agents.list().find((entry) => entry.id === "general")).toMatchObject({
        status: "disabled",
        binding: { mode: "none" },
      });
      agents.setEnabled("general", true);
      expect(JSON.parse(fs.readFileSync(stateFile, "utf8"))).toMatchObject({
        version: 3,
        routePreferences: {},
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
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

  it("自动候选加载失败时降级为只读分析，而 Pinned Skill 必须阻断并提供修复动作", async () => {
    const entry = {
      id: "checkout-recovery",
      name: "checkout-recovery",
      description: "定位结算失败与订单状态问题",
      source: "application-skill:checkout-recovery",
    };
    const brokenCatalog: SkillCatalogProvider = {
      list: async () => [entry],
      load: async () => {
        throw new Error("prepared environment is unavailable");
      },
    };
    const input = {
      taskId: "task-skill-failure",
      ticket: { key: "MX-3", title: "结算失败" },
      evidence: { summary: "结算失败", keywords: ["结算失败"] },
    };

    const automaticEvents: AgentSkillActivationEvent[] = [];
    const automatic = service({
      skillCatalog: brokenCatalog,
      onSkillActivation: (event) => automaticEvents.push(event),
    });
    automatic.save(manifest);
    const automaticResults = await automatic.analyze(input, [manifest.id]);
    expect(automaticResults[0]?.evidenceRefs).not.toContain("skill:checkout-recovery");
    expect(automaticEvents).toEqual([
      expect.objectContaining({
        taskId: input.taskId,
        agentId: manifest.id,
        status: "failed",
        mode: "automatic",
        skillId: entry.id,
      }),
    ]);
    expect(automaticEvents[0]).not.toHaveProperty("errorCode");
    expect(automaticEvents[0]).not.toHaveProperty("repairAction");

    const pinnedEvents: AgentSkillActivationEvent[] = [];
    const pinned = service({
      skillCatalog: brokenCatalog,
      onSkillActivation: (event) => pinnedEvents.push(event),
    });
    pinned.save(manifest);
    pinned.setSkillBinding(manifest.id, { mode: "pinned", pinnedSkillId: entry.id });

    await expect(pinned.analyze(input, [manifest.id])).rejects.toMatchObject({
      name: AgentSkillBlockedError.name,
      details: {
        agentId: manifest.id,
        skillId: entry.id,
        reasonCode: "E_SKILL_NOT_FOUND",
        repairAction: "rescan_or_fix_root",
        selection: expect.objectContaining({
          mode: "pinned",
          allowedSkillIds: [],
          pinnedSkillId: entry.id,
        }),
      },
    });
    expect(pinnedEvents).toEqual([
      expect.objectContaining({
        taskId: input.taskId,
        agentId: manifest.id,
        status: "failed",
        mode: "pinned",
        skillId: entry.id,
        errorCode: "E_SKILL_NOT_FOUND",
        repairAction: "rescan_or_fix_root",
      }),
    ]);
  });

  it("automatic 不执行 Pinned readiness preflight，而 Pinned 授权失效必须阻断且不调用 Provider", async () => {
    const entry = {
      id: "checkout-recovery",
      name: "checkout-recovery",
      description: "定位结算失败与订单状态问题",
      source: "application-skill:checkout-recovery",
    };
    const catalog: SkillCatalogProvider = {
      list: async () => [entry],
      load: async () => ({
        ...entry,
        instructions: "Use the immutable snapshot.",
        sha256: "b".repeat(64),
      }),
    };
    const providerResult = {
      agentId: manifest.id,
      hypotheses: [],
      suspects: [],
      confidence: 0.8,
      evidenceRefs: ["summary"],
      planDraft: {
        strategy: "read-only",
        summary: "continue without executing a pinned dependency",
        rootCause: "pending",
        files: [],
        risk: "low",
        testPlan: "verify evidence",
      },
    };
    const provider = {
      nextTurn: vi.fn(async () => ({
        assistantText: JSON.stringify(providerResult),
        toolCalls: [],
        finishReason: "stop" as const,
      })),
    };
    const executor = { execute: vi.fn() };
    const preflightPinnedSkill = vi.fn((scope) => {
      throw new AgentSkillBlockedError({
        agentId: scope.agentId,
        skillId: scope.pinnedSkillId!,
        reasonCode: "E_SKILL_GRANT_INVALID",
        repairAction: "grant_trust",
        selection: scope,
      });
    });
    const input = {
      taskId: "task-skill-readiness",
      ticket: { key: "MX-4", title: "结算失败" },
      evidence: { summary: "结算失败", keywords: ["结算失败"] },
    };

    const automatic = service({
      skillCatalog: catalog,
      toolLoop: { provider, executor, preflightPinnedSkill },
    });
    automatic.save(manifest);
    await expect(automatic.analyze(input, [manifest.id])).resolves.toHaveLength(1);
    expect(preflightPinnedSkill).not.toHaveBeenCalled();
    expect(provider.nextTurn).toHaveBeenCalledTimes(1);

    provider.nextTurn.mockClear();
    const pinnedEvents: AgentSkillActivationEvent[] = [];
    const pinned = service({
      skillCatalog: catalog,
      toolLoop: { provider, executor, preflightPinnedSkill },
      onSkillActivation: (event) => pinnedEvents.push(event),
    });
    pinned.save(manifest);
    pinned.setSkillBinding(manifest.id, { mode: "pinned", pinnedSkillId: entry.id });

    await expect(pinned.analyze(input, [manifest.id])).rejects.toMatchObject({
      name: AgentSkillBlockedError.name,
      details: {
        skillId: entry.id,
        reasonCode: "E_SKILL_GRANT_INVALID",
        repairAction: "grant_trust",
      },
    });
    expect(preflightPinnedSkill).toHaveBeenCalledTimes(1);
    expect(provider.nextTurn).not.toHaveBeenCalled();
    expect(executor.execute).not.toHaveBeenCalled();
    expect(pinnedEvents).toEqual([
      expect.objectContaining({
        status: "failed",
        mode: "pinned",
        skillId: entry.id,
        errorCode: "E_SKILL_GRANT_INVALID",
        repairAction: "grant_trust",
      }),
    ]);
  });

  it("按 Agent 路由结果激活相关 Skill，并记录版本与哈希", async () => {
    const events: AgentSkillActivationEvent[] = [];
    const catalog: SkillCatalogProvider = {
      list: async () => [
        {
          id: "checkout-recovery",
          name: "checkout-recovery",
          description: "定位结算失败与订单状态问题",
          source: "/skills/business",
        },
      ],
      load: async (entry) => ({
        ...entry,
        version: "1.0.0",
        instructions: "按订单状态机检查结算失败。",
        sha256: "a".repeat(64),
      }),
    };
    const agents = service({
      skillCatalog: catalog,
      onSkillActivation: (event) => events.push(event),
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

    expect(results[0].evidenceRefs).toContain("skill:checkout-recovery");
    expect(results[0].planDraft?.summary).toContain("checkout-recovery");
    expect(events).toEqual([
      expect.objectContaining({
        taskId: "task-skill",
        agentId: manifest.id,
        status: "activated",
        mode: "automatic",
        skillId: "checkout-recovery",
        skillVersion: "1.0.0",
        sha256: "a".repeat(64),
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain("/skills/business");
  });
});
