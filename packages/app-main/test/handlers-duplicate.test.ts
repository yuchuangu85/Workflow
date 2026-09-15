// S20 重复查找 handlers 测试：异步 job → 结果查询 → 人工确认（link/unrelated/clone）+ 审计。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { AuditWriter, encodeJson, openDatabase, TicketDao } from "@jira/core-storage";
import type { JiraWorkflowService } from "@jira/task-core";
import { createDuplicateHandlers } from "../src/handlers";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dup-hdl-"));
const db = openDatabase(path.join(dir, "t.db"));
const tickets = new TicketDao(db);
const audit = new AuditWriter(db);

const linked: Array<{ from: string; to: string }> = [];
const cloned: Array<{ sourceKey: string; overrides: Record<string, unknown> }> = [];
const workflow = {
  async markDuplicate(from: string, to: string) {
    linked.push({ from, to });
    return { ok: true };
  },
  async relate() {
    return { ok: true };
  },
  async clone(sourceKey: string, overrides: Record<string, unknown>) {
    cloned.push({ sourceKey, overrides });
    return { key: "MX-99", sourceKey };
  },
} as unknown as JiraWorkflowService;

const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];
const h = createDuplicateHandlers({
  tickets,
  workflow,
  audit,
  onEvent: (topic, payload) => events.push({ topic, payload: payload as Record<string, unknown> }),
});

function seed(key: string, title: string, components: string[] = [], labels: string[] = []): void {
  const now = new Date().toISOString();
  tickets.upsert({
    key,
    title,
    type: "Bug",
    status: "Open",
    priority: null,
    assignee: null,
    reporter: null,
    project: "MX",
    components: encodeJson(components),
    labels: encodeJson(labels),
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: "启动时偶发崩溃 NullPointerException",
    environment: null,
    url: null,
    created_at: now,
    updated_at: now,
  });
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitJob(jobId: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    if (h.result({ jobId })) return;
    await delay(25);
  }
  throw new Error("job 超时");
}

describe("duplicate handlers（S20）", () => {
  it("batch 查找：相似崩溃单正确分组（验收）", async () => {
    seed("MX-31", "启动时偶发崩溃 NullPointerException", ["启动"], ["crash"]);
    seed("MX-32", "启动时偶发崩溃 白屏 NullPointerException", ["启动"], ["crash"]);
    seed("WEB-7", "网页样式错位", ["样式"]);
    const { jobId } = h.find({ mode: "batch" });
    await waitJob(jobId);
    const res = h.result({ jobId });
    expect(res).not.toBeNull();
    expect(res!.groups.length).toBeGreaterThanOrEqual(1);
    const crashGroup = res!.groups.find((g) => g.members.includes("MX-31"));
    expect(crashGroup).toBeDefined();
    expect(crashGroup!.members).toContain("MX-32");
    expect(crashGroup!.members).not.toContain("WEB-7");
    // 审计 dup.find
    expect(audit.query({ action: "dup.find" }).length).toBeGreaterThanOrEqual(1);
    // 进度事件
    expect(events.some((e) => e.topic === "task.progress" && e.payload.phase === "done")).toBe(
      true,
    );
  });

  it("byKey 查找：以指定单为基准", async () => {
    const { jobId } = h.find({ mode: "byKey", key: "MX-31" });
    await waitJob(jobId);
    const res = h.result({ jobId });
    expect(res!.candidates[0].base).toBe("MX-31");
    expect(res!.groups.some((g) => g.members.includes("MX-32"))).toBe(true);
  });

  it("confirm link：成员 duplicates 代表单（方向正确）+ 审计", async () => {
    const before = linked.length;
    const res = await h.confirm({
      groupId: "grp_MX-31_MX-32",
      action: "link",
      idempotencyKey: "duplicate-link-MX-31-MX-32",
    });
    expect(res).toEqual({ ok: true });
    expect(linked.slice(before)).toEqual([{ from: "MX-32", to: "MX-31" }]);
    expect(audit.query({ action: "dup.confirmed" }).length).toBeGreaterThanOrEqual(1);
  });

  it("confirm unrelated：负反馈入审计", async () => {
    await h.confirm({ groupId: "grp_MX-31_MX-32", action: "unrelated" });
    const rows = audit.query({ action: "dup.unrelated" });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(rows[0].payload).members).toContain("MX-31");
  });

  it("confirm clone：克隆创建新单（预填 overrides）+ 审计", async () => {
    const res = await h.confirm({
      groupId: "grp_MX-31_MX-32",
      action: "clone",
      idempotencyKey: "duplicate-clone-MX-31-MX-32",
      params: { sourceKey: "MX-31", overrides: { summary: "克隆标题" } },
    });
    expect(res).toEqual({ ok: true, newKey: "MX-99" });
    expect(cloned[0]).toMatchObject({ sourceKey: "MX-31" });
    expect(audit.query({ action: "dup.clone" }).length).toBeGreaterThanOrEqual(1);
  });

  it("参数校验与未知动作", async () => {
    expect(() => h.result({})).toThrow();
    await expect(h.confirm({ groupId: "g", action: "nope" })).rejects.toThrow();
    await expect(h.confirm({ groupId: "g", action: "clone" })).rejects.toThrow();
  });
});
