import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@mx/core-config";
import {
  AgentSkillLoaderMcpProvider,
  LocalFirstSkillCatalogProvider,
  LocalSkillRootProvider,
  selectCatalogSkill,
  type SkillMcpClient,
} from "../src/agent-skill-catalog";

function client(): SkillMcpClient {
  return {
    listTools: () => [
      { serverId: "agent-skill-loader", tool: "list_skills", enabled: true },
      { serverId: "agent-skill-loader", tool: "read_skill", enabled: true },
      { serverId: "another-server", tool: "list_skills", enabled: true },
    ],
    call: vi.fn(async ({ tool }) => {
      if (tool === "list_skills") {
        return {
          ok: true,
          data: JSON.stringify([
            {
              name: "checkout-recovery",
              description: "定位结算失败与订单状态问题。Use when checkout fails.",
              source_root: "/skills/business",
            },
            {
              name: "android-anr",
              description: "分析 Android ANR 和主线程阻塞。",
              source_root: "/skills/android",
            },
          ]),
          serverId: "agent-skill-loader",
          latencyMs: 1,
          fallbackUsed: [],
        };
      }
      return {
        ok: true,
        data: `---\nname: checkout-recovery\ndescription: 定位结算失败\nversion: "1.2.0"\n---\n\n# Checkout\n\n按订单状态机检查结算失败。`,
        serverId: "agent-skill-loader",
        latencyMs: 1,
        fallbackUsed: [],
      };
    }),
  };
}

describe("AgentSkillLoaderMcpProvider", () => {
  it("仅通过指定且已启用的只读工具发现并按需读取 Skill", async () => {
    const mcp = client();
    const provider = new AgentSkillLoaderMcpProvider(mcp, {
      serverId: "agent-skill-loader",
    });

    const catalog = await provider.list();
    expect(catalog).toEqual([
      {
        id: "mcp-skill-loader:agent-skill-loader/android-anr",
        name: "android-anr",
        description: "分析 Android ANR 和主线程阻塞。",
        source: "mcp-skill-loader:agent-skill-loader/android-anr",
      },
      {
        id: "mcp-skill-loader:agent-skill-loader/checkout-recovery",
        name: "checkout-recovery",
        description: "定位结算失败与订单状态问题。Use when checkout fails.",
        source: "mcp-skill-loader:agent-skill-loader/checkout-recovery",
      },
    ]);

    const loaded = await provider.load(catalog[1]);
    expect(loaded).toMatchObject({
      id: "mcp-skill-loader:agent-skill-loader/checkout-recovery",
      name: "checkout-recovery",
      version: "1.2.0",
      source: "mcp-skill-loader:agent-skill-loader/checkout-recovery",
      instructions: "# Checkout\n\n按订单状态机检查结算失败。",
    });
    expect(loaded.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(mcp.call).toHaveBeenNthCalledWith(1, {
      serverId: "agent-skill-loader",
      tool: "list_skills",
      args: {},
    });
    expect(mcp.call).toHaveBeenNthCalledWith(2, {
      serverId: "agent-skill-loader",
      tool: "read_skill",
      args: { skill_name: "checkout-recovery" },
    });
  });

  it("指定服务未同时暴露 list/read 时不跨服务器拼接能力", async () => {
    const mcp = client();
    const provider = new AgentSkillLoaderMcpProvider(mcp, { serverId: "another-server" });
    await expect(provider.list()).resolves.toEqual([]);
    expect(mcp.call).not.toHaveBeenCalled();
  });

  it("忽略 MCP source_root，既不读取本地 Python 文件也不暴露路径", async () => {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), "agent-skill-python-"));
    const skillDirectory = path.join(source, "nested", "checkout-recovery");
    fs.mkdirSync(path.join(skillDirectory, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(skillDirectory, "scripts", "recover.py"), "print('recover')\n");
    const mcp = client();
    const provider = new AgentSkillLoaderMcpProvider(mcp, {
      serverId: "agent-skill-loader",
    });

    const entry = (await provider.list()).find((candidate) => candidate.name === "checkout-recovery")!;
    const loaded = await provider.load(entry);

    expect(loaded).not.toHaveProperty("scripts");
    expect(JSON.stringify({ entry, loaded })).not.toContain("/skills/");
    expect(JSON.stringify({ entry, loaded })).not.toContain(source);
    expect(JSON.stringify({ entry, loaded })).not.toContain("print('recover')");
  });
});

describe("LocalFirstSkillCatalogProvider", () => {
  const localEntry = {
    id: "workspace/log-diagnosis",
    name: "log-diagnosis",
    description: "Local Skill",
    source: "application-skill:workspace/log-diagnosis",
  };

  it("可选 MCP catalog 失败时保留 Local Root catalog 和加载能力", async () => {
    const local = {
      list: async () => [localEntry],
      load: async (entry: typeof localEntry) => ({
        ...entry,
        sha256: "a".repeat(64),
        instructions: "Read local logs.",
      }),
    };
    const failingMcp = { list: async () => Promise.reject(new Error("MCP offline")), load: async () => { throw new Error("not reached"); } };
    const provider = new LocalFirstSkillCatalogProvider(local, [failingMcp]);

    await expect(provider.list()).resolves.toEqual([localEntry]);
    await expect(provider.load(localEntry)).resolves.toMatchObject({
      id: "workspace/log-diagnosis",
      instructions: "Read local logs.",
    });
  });
});

describe("selectCatalogSkill", () => {
  const catalog = [
    {
      id: "checkout-recovery",
      name: "checkout-recovery",
      description: "定位结算失败与订单状态问题。Use when checkout fails.",
      source: "/skills/business",
    },
    {
      id: "android-anr",
      name: "android-anr",
      description: "分析 Android ANR 和主线程阻塞。",
      source: "/skills/android",
    },
  ];

  it("综合 Agent 描述与任务证据选择对应 Skill", () => {
    const selected = selectCatalogSkill(catalog, {
      agent: {
        id: "checkout-review",
        name: "结算分析 Agent",
        description: "定位结算和状态流转问题",
        category: ["business"],
      },
      ticket: { title: "结算失败，订单状态未更新" },
      evidence: { keywords: ["结算失败"], summary: "支付成功后仍停留在待支付" },
    });

    expect(selected?.entry.id).toBe("checkout-recovery");
    expect(selected?.score).toBeGreaterThan(0);
    expect(selected?.matchedTerms).toContain("结算失败");
  });

  it("没有相关信号时不为了凑数加载 Skill", () => {
    const selected = selectCatalogSkill(catalog, {
      agent: {
        id: "general",
        name: "通用 Agent",
        description: "通用分析",
        category: ["general"],
      },
      ticket: { title: "未知问题" },
      evidence: { summary: "没有可分类证据" },
    });

    expect(selected).toBeNull();
  });
});


describe("LocalSkillRootProvider", () => {
  it("只从显式启用且可用的 Root 发现 Skill，并在加载前重新校验启用状态", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-skill-roots-"));
    const configFile = path.join(dir, "config.json");
    const workspaceRoot = path.join(dir, "workspace-roots");
    const disabledRoot = path.join(dir, "disabled-roots");
    const unconfiguredCodexRoot = path.join(dir, ".codex", "skills");
    const discoveredDirectory = path.join(workspaceRoot, "platform", "log-diagnosis");
    fs.mkdirSync(path.join(discoveredDirectory, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(disabledRoot, "hidden"), { recursive: true });
    fs.mkdirSync(path.join(unconfiguredCodexRoot, "ignored"), { recursive: true });
    fs.writeFileSync(
      path.join(discoveredDirectory, "SKILL.md"),
      "---\nname: log-diagnosis\ndescription: Analyze platform logs.\nversion: 1.0.0\n---\n\n# Log diagnosis\n\nInspect log evidence first.\n",
    );
    fs.writeFileSync(path.join(discoveredDirectory, "scripts", "parse.py"), "print('parse')\n");
    fs.writeFileSync(
      path.join(disabledRoot, "hidden", "SKILL.md"),
      "---\nname: hidden\ndescription: Must not be discovered.\n---\n\nHidden\n",
    );
    fs.writeFileSync(
      path.join(unconfiguredCodexRoot, "ignored", "SKILL.md"),
      "---\nname: ignored\ndescription: Must not be scanned.\n---\n\nIgnored\n",
    );
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        skills: {
          roots: [
            {
              id: "workspace",
              path: workspaceRoot,
              scope: "workspace",
              enabled: true,
              priority: 10,
              trustLevel: "read-only",
              runtime: { backend: "trusted-local" },
            },
            {
              id: "disabled",
              path: disabledRoot,
              scope: "user",
              enabled: false,
              priority: 99,
              trustLevel: "read-only",
              runtime: { backend: "trusted-local" },
            },
            {
              id: "unavailable",
              path: path.join(dir, "missing"),
              scope: "user",
              enabled: true,
              priority: 0,
              trustLevel: "read-only",
              runtime: { backend: "trusted-local" },
            },
          ],
        },
      }),
    );

    const store = new SkillRootStore(configFile);
    const provider = new LocalSkillRootProvider(store);
    const entries = await provider.list();
    expect(entries).toEqual([
      {
        id: "workspace/platform/log-diagnosis",
        name: "log-diagnosis",
        description: "Analyze platform logs.",
        source: "application-skill:workspace/platform/log-diagnosis",
      },
    ]);
    const loaded = await provider.load(entries[0]!);
    expect(loaded).toMatchObject({
      id: "workspace/platform/log-diagnosis",
      source: expect.stringMatching(/^application-skill:/),
      version: "1.0.0",
      instructions: "# Log diagnosis\n\nInspect log evidence first.",
    });
    expect(loaded.source).not.toContain(discoveredDirectory);
    expect(loaded.scripts).toBeUndefined();

    store.save({
      id: "workspace",
      path: workspaceRoot,
      scope: "workspace",
      enabled: false,
      priority: 10,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    });
    await expect(provider.list()).resolves.toEqual([]);
    await expect(provider.load(entries[0]!)).rejects.toThrow(/显式启用/);
  });
});

describe("rankCatalogSkills", () => {
  it("deterministically exposes at most twenty relevant metadata candidates", async () => {
    const { rankCatalogSkills } = await import("../src/agent-skill-catalog");
    const entries = Array.from({ length: 24 }, (_, index) => ({
      id: `checkout-${String(24 - index).padStart(2, "0")}`,
      name: `checkout-${index}`,
      description: "Checkout failure recovery and payment diagnosis.",
      source: `application-skill:checkout-${index}`,
    }));

    const ranked = rankCatalogSkills(entries, {
      agent: {
        id: "checkout-agent",
        name: "Checkout Agent",
        description: "Diagnose checkout failures",
        category: ["payments"],
      },
      ticket: { title: "Checkout failure" },
      evidence: { keywords: ["checkout"] },
    });

    expect(ranked).toHaveLength(20);
    expect(ranked.map((candidate) => candidate.entry.id)).toEqual(
      [...ranked.map((candidate) => candidate.entry.id)].sort(),
    );
    expect(ranked.every((candidate) => candidate.score >= 8)).toBe(true);
  });
});
