import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { loadDeclarativeDir, loadDeclarativeFile, loadPluginFile } from "../src/loaders";
import { AgentRegistry } from "../src/registry";
import { validateResult } from "../src/validate";
import type { Agent, AgentContext, AgentResult, Analyzer } from "../src/types";

const fakeAnalyzer: Analyzer = {
  analyze: async (agent: Agent): Promise<AgentResult> => ({
    agentId: agent.descriptor.id,
    hypotheses: [
      {
        id: "H1",
        statement: "疑似耗电",
        confidence: 0.8,
        evidenceRefs: ["keywords:wakelock"],
        excluded: false,
      },
    ],
    suspects: [],
    confidence: 0.8,
    evidenceRefs: ["keywords:wakelock"],
  }),
};

describe("声明式 loader（S9 验收：新增 Agent 不改内核）", () => {
  it("manifest 加载 + 注册 + 冒烟（analyze 产出校验）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agents-"));
    const batteryDir = path.join(dir, "battery");
    fs.mkdirSync(batteryDir);
    fs.writeFileSync(
      path.join(batteryDir, "manifest.json"),
      JSON.stringify({
        agentManifest: 1,
        id: "battery",
        name: "耗电分析 Agent",
        version: "1.0.0",
        category: ["perf", "power"],
        description: "功耗异常分析",
        match: { anyOf: [{ field: "keyword", in: ["wakelock", "batterystats"] }] },
        parallelizable: true,
        handoff: { accepts: [], emits: [] },
        prompt: "battery-system.md",
        runtime: { provider: "codex-local", mode: "read-only" },
      }),
    );
    // 目录加载 + 失败隔离（放一个坏 manifest 不影响）。
    const badDir = path.join(dir, "bad");
    fs.mkdirSync(badDir);
    fs.writeFileSync(path.join(badDir, "manifest.json"), JSON.stringify({ agentManifest: 2 }));
    const agents = loadDeclarativeDir(dir, fakeAnalyzer);
    expect(agents.map((a) => a.descriptor.id)).toEqual(["battery"]);

    const reg = new AgentRegistry();
    agents.forEach((a) => reg.register(a));
    const ctx: AgentContext = {
      taskId: "t1",
      ticket: { key: "MX-1", title: "耗电" },
      evidence: { keywords: ["wakelock"], summary: "耗电证据" },
    };
    const scores = reg.match(ctx.evidence);
    expect(scores[0].agentId).toBe("battery");
    const result = await agents[0].analyze(ctx);
    expect(validateResult(result, ctx)).toEqual([]);
  });

  it("evidenceRefs 虚构被校验拒绝", async () => {
    const badAnalyzer: Analyzer = {
      analyze: async (agent: Agent): Promise<AgentResult> => ({
        agentId: agent.descriptor.id,
        hypotheses: [],
        suspects: [],
        confidence: 0.9,
        evidenceRefs: ["log#999"],
      }),
    };
    const file = (() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-ag-"));
      const f = path.join(dir, "manifest.json");
      fs.writeFileSync(
        f,
        JSON.stringify({
          agentManifest: 1,
          id: "x",
          name: "x",
          version: "1.0.0",
          category: ["general"],
          description: "x",
          prompt: "p",
        }),
      );
      return f;
    })();
    const agent = loadDeclarativeFile(file, badAnalyzer);
    const ctx: AgentContext = { taskId: "t1", ticket: { key: "MX-1", title: "x" }, evidence: {} };
    const result = await agent.analyze(ctx);
    expect(validateResult(result, ctx).some((i) => i.message.includes("log#999"))).toBe(true);
  });
});

function writePlugin(source: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-plugin-test-"));
  const file = path.join(dir, "plugin.mjs");
  fs.writeFileSync(file, source);
  return { dir, file };
}

function pluginSource(
  body: string,
  descriptorTools = "undefined",
  description = '"sandboxed"',
): string {
  return `
    export const agent = {
      descriptor: {
        id: "sandbox-agent",
        name: "Sandbox Agent",
        version: "1.0.0",
        category: ["general"],
        description: ${description},
        match: {},
        tools: ${descriptorTools},
        parallelizable: true,
        handoff: { accepts: [], emits: [] },
        manifestVersion: 1
      },
      analyze: async (ctx) => { ${body} }
    };
  `;
}

const pluginContext: AgentContext = {
  taskId: "plugin-task",
  ticket: { key: "MX-PLUGIN", title: "sandbox" },
  evidence: { summary: "sandbox input" },
};

// Strict allow-list runtime tests require an explicitly opted-in host because sandbox-exec
// is present on Darwin but deprecated and its Node bootstrap support is host-specific.
const darwinSandboxAvailable =
  process.env.WORKFLOW_PLUGIN_SANDBOX_TESTS === "1" &&
  process.platform === "darwin" &&
  fs.existsSync("/usr/bin/sandbox-exec");
const darwinIt = darwinSandboxAvailable ? it : it.skip;

describe("isolated plugin loader", () => {
  darwinIt(
    "imports metadata and executes minimal computation only inside the Darwin sandbox",
    async () => {
      const { dir, file } = writePlugin(
        pluginSource(`
      const answer = 6 * 7;
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: answer / 42, evidenceRefs: ["summary"] };
    `),
      );
      try {
        const agent = await loadPluginFile(file, { expectedAgentId: "sandbox-agent" });
        const result = await agent.analyze(pluginContext);
        expect(result.confidence).toBe(1);
        expect(validateResult(result, pluginContext)).toEqual([]);
        await agent.deactivate?.();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  darwinIt("copies plugin source to a host snapshot before later execution", async () => {
    const { dir, file } = writePlugin(
      pluginSource(`
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: 0.25, evidenceRefs: ["summary"] };
    `),
    );
    try {
      const agent = await loadPluginFile(file, { expectedAgentId: "sandbox-agent" });
      fs.writeFileSync(
        file,
        pluginSource(`
        return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: 0.99, evidenceRefs: ["summary"] };
      `),
      );
      await expect(agent.analyze(pluginContext)).resolves.toMatchObject({ confidence: 0.25 });
      await agent.deactivate?.();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  darwinIt("denies host file reads while importing plugin metadata", async () => {
    const source = `
      import fs from "node:fs";
      let denied = false;
      try { fs.readFileSync("/etc/hosts", "utf8"); } catch { denied = true; }
      ${pluginSource(
        `
        return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: 1, evidenceRefs: ["summary"] };
      `,
        "undefined",
        'denied ? "metadata-read-denied" : "metadata-read-allowed"',
      )}
    `;
    const { dir, file } = writePlugin(source);
    try {
      const agent = await loadPluginFile(file, { expectedAgentId: "sandbox-agent" });
      expect(agent.descriptor.description).toBe("metadata-read-denied");
      await agent.deactivate?.();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  darwinIt("exposes only explicitly selected host roots as read-only", async () => {
    const readableRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-plugin-readable-"));
    const readableFile = path.join(readableRoot, "input.txt");
    fs.writeFileSync(readableFile, "host-owned-input");
    const { dir, file } = writePlugin(
      pluginSource(`
      const fs = await import("node:fs");
      const content = fs.readFileSync(${JSON.stringify(readableFile)}, "utf8");
      let writeDenied = false;
      try { fs.writeFileSync(${JSON.stringify(readableFile)}, "mutated"); } catch { writeDenied = true; }
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: content === "host-owned-input" && writeDenied ? 1 : 0, evidenceRefs: ["summary"] };
    `),
    );
    try {
      const agent = await loadPluginFile(file, {
        expectedAgentId: "sandbox-agent",
        readOnlyRoots: [readableRoot],
      });
      await expect(agent.analyze(pluginContext)).resolves.toMatchObject({ confidence: 1 });
      expect(fs.readFileSync(readableFile, "utf8")).toBe("host-owned-input");
      await agent.deactivate?.();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(readableRoot, { recursive: true, force: true });
    }
  });

  darwinIt("denies file read/write, network, and child process operations on Darwin", async () => {
    const attackFile = path.join(
      os.tmpdir(),
      `workflow-plugin-attack-${process.pid}-${Date.now()}`,
    );
    const body = `
      const fs = await import("node:fs");
      const net = await import("node:net");
      const cp = await import("node:child_process");
      const denied = {};
      try { fs.readFileSync("/etc/hosts", "utf8"); denied.read = false; } catch { denied.read = true; }
      try { fs.writeFileSync(${JSON.stringify(attackFile)}, "owned"); denied.write = false; } catch { denied.write = true; }
      denied.process = Boolean(cp.spawnSync(process.execPath, ["-e", "process.exit(0)"]).error);
      denied.network = await new Promise((resolve) => {
        const socket = net.connect({ host: "127.0.0.1", port: 9 });
        const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 500);
        socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve(false); });
        socket.once("error", () => { clearTimeout(timer); resolve(true); });
      });
      const allDenied = denied.read && denied.write && denied.network && denied.process;
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: allDenied ? 1 : 0, evidenceRefs: ["summary"] };
    `;
    const { dir, file } = writePlugin(pluginSource(body));
    try {
      const agent = await loadPluginFile(file, {
        expectedAgentId: "sandbox-agent",
        timeoutMs: 8_000,
      });
      await expect(agent.analyze(pluginContext)).resolves.toMatchObject({ confidence: 1 });
      expect(fs.existsSync(attackFile)).toBe(false);
      await agent.deactivate?.();
    } finally {
      fs.rmSync(attackFile, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  darwinIt(
    "defaults tools to deny and only brokers the host/descriptor allow intersection",
    async () => {
      const descriptorTools =
        '{ allow: ["safe", "descriptor-only", "approval"], deny: ["descriptor-deny"], requiresApproval: ["approval"] }';
      const body = `
      const names = ["safe", "host-only", "descriptor-only", "descriptor-deny", "approval"];
      const outcomes = {};
      for (const name of names) {
        try { outcomes[name] = await ctx.tools.call(name, { value: 2 }); }
        catch { outcomes[name] = "denied"; }
      }
      const correct = outcomes.safe === 4 && names.slice(1).every((name) => outcomes[name] === "denied");
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: correct ? 1 : 0, evidenceRefs: ["summary"] };
    `;
      const { dir, file } = writePlugin(pluginSource(body, descriptorTools));
      const calls: string[] = [];
      try {
        const agent = await loadPluginFile(file, {
          expectedAgentId: "sandbox-agent",
          tools: {
            allow: ["safe", "host-only", "approval", "descriptor-deny"],
            deny: ["host-deny"],
          },
          toolBroker: {
            call: async (name, input) => {
              calls.push(name);
              return name === "safe" ? Number((input as { value: number }).value) * 2 : null;
            },
          },
        });
        await expect(agent.analyze(pluginContext)).resolves.toMatchObject({ confidence: 1 });
        expect(calls).toEqual(["safe"]);
        await agent.deactivate?.();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  darwinIt("denies tools when no host broker exists", async () => {
    const { dir, file } = writePlugin(
      pluginSource(
        `
      let denied = false;
      try { await ctx.tools.call("safe", {}); } catch { denied = true; }
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: denied ? 1 : 0, evidenceRefs: ["summary"] };
    `,
        '{ allow: ["safe"] }',
      ),
    );
    try {
      const agent = await loadPluginFile(file, {
        expectedAgentId: "sandbox-agent",
        tools: { allow: ["safe"] },
      });
      await expect(agent.analyze(pluginContext)).resolves.toMatchObject({ confidence: 1 });
      await agent.deactivate?.();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  darwinIt("fails closed with an explicit error when Seatbelt aborts at startup", async () => {
    const { dir, file } = writePlugin(
      pluginSource(`
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: 1, evidenceRefs: ["summary"] };
    `),
    );
    const sandboxExecutable = path.join(dir, "sandbox-exec-abort");
    fs.writeFileSync(sandboxExecutable, "#!/bin/sh\nexit 134\n", { mode: 0o700 });
    try {
      await expect(
        loadPluginFile(file, {
          expectedAgentId: "sandbox-agent",
          sandboxExecutable,
        }),
      ).rejects.toThrow(/Seatbelt.*SIGABRT.*失败关闭/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when sandbox-exec is unavailable", async () => {
    const { dir, file } = writePlugin(
      pluginSource(`
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: 1, evidenceRefs: ["summary"] };
    `),
    );
    try {
      await expect(
        loadPluginFile(file, {
          expectedAgentId: "sandbox-agent",
          sandboxExecutable: path.join(dir, "missing-sandbox-exec"),
        }),
      ).rejects.toThrow(/失败关闭|不可用/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  darwinIt(
    "rejects descriptor and result identities that differ from the host binding",
    async () => {
      const wrongDescriptor = writePlugin(
        pluginSource(`
      return { agentId: "sandbox-agent", hypotheses: [], suspects: [], confidence: 1, evidenceRefs: ["summary"] };
    `).replace('id: "sandbox-agent"', 'id: "other-agent"'),
      );
      const wrongResult = writePlugin(
        pluginSource(`
      return { agentId: "other-agent", hypotheses: [], suspects: [], confidence: 1, evidenceRefs: ["summary"] };
    `),
      );
      try {
        await expect(
          loadPluginFile(wrongDescriptor.file, { expectedAgentId: "sandbox-agent" }),
        ).rejects.toThrow(/宿主期望/);
        const agent = await loadPluginFile(wrongResult.file, { expectedAgentId: "sandbox-agent" });
        await expect(agent.analyze(pluginContext)).rejects.toThrow(/agentId.*宿主期望/);
        await agent.deactivate?.();
      } finally {
        fs.rmSync(wrongDescriptor.dir, { recursive: true, force: true });
        fs.rmSync(wrongResult.dir, { recursive: true, force: true });
      }
    },
  );
});
