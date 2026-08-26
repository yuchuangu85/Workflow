import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { AgentService } from "../src/agent-service";

function service(): AgentService {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agent-service-"));
  return new AgentService(path.join(root, "agents"), path.join(root, "agents-state.json"));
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
    expect(agents.list().some((entry) => entry.id === "general" && entry.level === "builtin")).toBe(true);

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
    expect(results[0]).toMatchObject({ agentId: manifest.id, planDraft: { strategy: "结算分析 Agent只读分析" } });
  });

  it("从包含 manifest.json 的 Agent 文件夹导入，并默认保持禁用", async () => {
    const agents = service();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agent-folder-"));
    const imported = { ...manifest, id: "folder-import" };
    fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(imported));

    const result = await agents.importDirectory(async () => folder);

    expect(result).toMatchObject({ canceled: false, imported: 1, id: "folder-import", sourcePath: folder });
    expect(agents.list().find((entry) => entry.id === "folder-import")?.status).toBe("disabled");
  });
});
