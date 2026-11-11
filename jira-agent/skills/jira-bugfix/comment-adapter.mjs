import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { requireValue, ticketKey } from "../../src/io.mjs";

const SIGNATURE = "the comment add by ai";
export function commentBody(request) {
  return [
    `[Root Cause]:${request.repair.rootCause}`,
    `[Solution]:${request.repair.summary}`,
    `[Test Suggestion]:${request.repair.tests.join("; ")}`,
    `[Test Report]:${request.testReport}`,
    `Local code commit: ${request.commitSha} (not pushed; APK release not verified)`,
    SIGNATURE,
  ].join("\n");
}

export async function addComment(request, { fetchImpl = fetch, env = process.env } = {}) {
  const key = ticketKey(request.ticketKey);
  const base = new URL(request.commentServer || env.JIRA_BASE_URL || "https://jira.tcl.com");
  requireValue(base.protocol === "https:" && !base.username && !base.password && !base.search && !base.hash, "评论需要可信 HTTPS Jira 地址");
  requireValue(env.JIRA_TOKEN && !/[\r\n]/.test(env.JIRA_TOKEN), "缺少显式 JIRA_TOKEN");
  requireValue(!env.JIRA_USERNAME || !/[:\r\n]/.test(env.JIRA_USERNAME), "JIRA_USERNAME 无效");
  const authorization = env.JIRA_USERNAME
    ? `Basic ${Buffer.from(`${env.JIRA_USERNAME}:${env.JIRA_TOKEN}`).toString("base64")}`
    : `Bearer ${env.JIRA_TOKEN}`;
  const body = commentBody(request);
  const endpoint = `${base.href.replace(/\/$/, "")}/rest/api/2/issue/${key}/comment`;
  const headers = { authorization, accept: "application/json", "content-type": "application/json" };
  // No retry: a lost POST response must be reconciled by reading Jira.
  const response = await fetchImpl(endpoint, { method: "POST", headers, redirect: "error", body: JSON.stringify({ body }), signal: AbortSignal.timeout(request.timeoutMs ?? 60000) });
  requireValue([200, 201].includes(response.status), `Jira comment HTTP ${response.status}`);
  const created = await response.json();
  requireValue(/^\d+$/.test(String(created.id)), "评论响应缺少真实 ID");
  const readback = await fetchImpl(`${endpoint}/${created.id}`, { headers, redirect: "error", signal: AbortSignal.timeout(60000) });
  requireValue(readback.ok, "评论 readback 失败");
  const actual = await readback.json();
  requireValue(String(actual.id) === String(created.id) && actual.body === body, "评论 ID/正文 readback 不匹配");
  return { status: "completed", commentId: String(created.id), summary: "Jira 独立评论已添加并读回核验" };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  addComment(JSON.parse(fs.readFileSync(0, "utf8"))).then(result => process.stdout.write(JSON.stringify(result))).catch(() => {
    process.stderr.write("Jira comment failed; reconcile remote state before retry.\n");
    process.exitCode = 1;
  });
}
