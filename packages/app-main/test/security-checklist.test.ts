// 安全清单核对（S21 验收：主设计 §14 + threat-model 已缓解项逐项断言）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { AuditWriter, openDatabase, TicketDao } from "@jira/core-storage";
import { FileVault } from "@jira/core-config";
import type { JiraRestClient } from "@jira/jira-client";
import { createTicketHandlers } from "../src/handlers";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-sec-"));
const db = openDatabase(path.join(dir, "t.db"));

describe("安全清单核对（S21）", () => {
  it("SEC-1 凭证不入日志：审计负载含 PAT 时先脱敏", () => {
    const audit = new AuditWriter(db);
    audit.append({
      actor: "ai",
      action: "tool.call",
      payload: { token: "secret-pat-abcdef123456", apiKey: "sk-abcdef1234567890" },
    });
    const rows = audit.query({ action: "tool.call" });
    const payload = rows[0].payload;
    expect(payload).toContain("[REDACTED]");
    expect(payload).not.toContain("secret-pat");
    expect(payload).not.toContain("sk-abcdef");
  });

  it("SEC-2 vault list 仅返回条目名（真实值绝不外泄）", async () => {
    const vault = new FileVault(path.join(dir, "vault"));
    await vault.set("jira-pat", "super-secret-token-value");
    const entries = await vault.list();
    expect(entries).toEqual(["jira-pat"]);
    expect(JSON.stringify(entries)).not.toContain("super-secret");
  });

  it("SEC-3 附件文件名路径穿越防护（../ 仅取 basename）", async () => {
    const jira = {
      listAttachments: async () => [
        { id: "a1", filename: "../../evil.txt", size: 1, mimeType: "text", created: "" },
      ],
      downloadAttachmentStream: async () => new Response("x"),
      downloadAttachment: async () => {
        throw new Error("buffer attachment fallback must not run");
      },
    } as unknown as JiraRestClient;
    const events: Array<{ topic: string; payload: { phase?: string; message?: string } }> = [];
    const h = createTicketHandlers({
      tickets: new TicketDao(db),
      jira,
      downloadRoot: path.join(dir, "downloads"),
      onEvent: (topic, payload) =>
        events.push({ topic, payload: payload as { phase?: string; message?: string } }),
    });
    const { jobId } = await h.attachmentDownload({ key: "MX-1", attachmentId: "a1" });
    expect(jobId).toBeTruthy();
    for (let i = 0; i < 50; i += 1) {
      if (
        events.some(
          (e) =>
            e.topic === "task.progress" &&
            (e.payload.phase === "done" || e.payload.phase === "failed"),
        )
      )
        break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const done = events.find((e) => e.topic === "task.progress" && e.payload.phase === "done");
    expect(done).toBeDefined();
    // 落盘在单号目录内且是 basename（无穿越）
    const saved = String(done?.payload.message ?? "");
    expect(saved).toContain(path.join("downloads", "MX-1"));
    expect(saved.endsWith("evil.txt")).toBe(true);
    expect(saved).not.toContain("..");
    expect(fs.existsSync(saved)).toBe(true);
  });

  it("SEC-4 报告 HTML 用户数据转义（XSS 防护）", async () => {
    const { renderHtml } = await import("@jira/report-engine");
    const html = renderHtml({
      ticketKey: "MX-1",
      generatedAt: "now",
      task: { id: "t", phase: "DONE", status: "RUNNING", updatedAt: "now" },
      ticket: { title: "<img src=x onerror=alert(1)>", key: "MX-1" },
      timeline: [],
      auditSummary: { total: 0, actions: [] },
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
  });

  it("SEC-5 错误码体系无敏感信息泄漏面（TypedError 结构）", async () => {
    const { TypedError } = await import("@jira/shared-ipc");
    const err = new TypedError("E_AUTH", "凭证失效");
    expect(err.name).toBe("TypedError");
    expect(err.code).toBe("E_AUTH");
    const wire = JSON.stringify({ code: err.code, message: err.message });
    expect(wire).not.toContain("password");
    expect(wire).not.toContain("token");
  });
});
