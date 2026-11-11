import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, requireValue, runProcess, ticketKey, writeJson } from "../../src/io.mjs";

const normalize = name => String(name).toLowerCase().replace(/[ _-]/g, "");
const incomplete = value => typeof value === "string" ? value.startsWith("_NEED_OVERRIDE") : Array.isArray(value) ? value.some(incomplete) : value && typeof value === "object" ? Object.values(value).some(incomplete) : false;

function validateFields(fields, metadata) {
  for (const [name, meta] of Object.entries(metadata)) {
    if (meta.required) requireValue(fields[name] !== undefined && fields[name] !== "" && !(Array.isArray(fields[name]) && !fields[name].length), `缺少走单必填字段 ${name}`);
  }
  for (const [name, value] of Object.entries(fields)) {
    const meta = metadata[name];
    if (!meta) continue;
    const allowed = meta.allowedValues;
    if (!Array.isArray(allowed) || !allowed.length) continue;
    for (const selection of Array.isArray(value) ? value : [value]) {
      if (!selection || typeof selection !== "object") continue;
      const match = allowed.find(option => selection.id ? String(option.id) === String(selection.id) : option.value === selection.value);
      requireValue(match, `走单字段 ${name} 不在 allowedValues 中`);
      if (selection.child) requireValue((match.children ?? []).some(child => String(child.id) === String(selection.child.id)), `走单字段 ${name} 级联子项无效`);
    }
  }
}

export async function releaseIssue(request, { fetchImpl = fetch, env = process.env, runLocal = runProcess } = {}) {
  const key = ticketKey(request.ticketKey);
  const options = request.release ?? {};
  requireValue(options.deliveryVerified === true, "release.deliveryVerified 必须明确确认实际交付/组织发布前提；本地 commit 不代表已交付");
  requireValue(request.commitSha && request.record?.bugfixFile && /^\d+$/.test(request.comment?.commentId ?? ""), "走单需要真实 commit、修复记录和已核验评论");
  const testIssue = key.startsWith("LAUNCHER-") ? "" : ticketKey(request.testIssue);
  const base = new URL(request.server || env.JIRA_BASE_URL || "https://jira.tcl.com");
  requireValue(base.protocol === "https:" && !base.username && !base.password && !base.search && !base.hash, "走单需要可信 HTTPS Jira 地址");
  requireValue(env.JIRA_TOKEN && !/[\r\n]/.test(env.JIRA_TOKEN), "缺少 JIRA_TOKEN");
  requireValue(!env.JIRA_USERNAME || !/[:\r\n]/.test(env.JIRA_USERNAME), "JIRA_USERNAME 无效");
  const authorization = env.JIRA_USERNAME ? `Basic ${Buffer.from(`${env.JIRA_USERNAME}:${env.JIRA_TOKEN}`).toString("base64")}` : `Bearer ${env.JIRA_TOKEN}`;
  const endpoint = `${base.href.replace(/\/$/, "")}/rest/api/2/issue/${key}`;
  const http = async (suffix = "", method = "GET", body) => {
    const response = await fetchImpl(endpoint + suffix, { method, headers: { authorization, accept: "application/json", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(request.timeoutMs ?? 60000) });
    requireValue(response.ok, `Jira ${method} HTTP ${response.status}`);
    return response.status === 204 ? {} : response.json();
  };
  const issue = await http();
  requireValue(issue.key === key && issue.id, "走单读取工单身份不匹配");
  const assignee = issue.fields?.assignee;
  requireValue(assignee === null || assignee?.name || assignee?.key, "无法确定原处理人");
  const assigneePayload = assignee === null ? null : { name: assignee.name || assignee.key };
  const comment = await http(`/comment/${request.comment.commentId}`);
  requireValue(comment.body?.includes(request.commitSha) && comment.body.includes("the comment add by ai"), "已有评论与本次提交不匹配");
  const recordFile = request.record.bugfixFile;
  requireValue(fs.lstatSync(recordFile).isFile() && !fs.lstatSync(recordFile).isSymbolicLink(), "修复记录不是普通文件");
  requireValue(fs.readFileSync(recordFile, "utf8").split(/\r?\n/).some(line => line.includes(`/browse/${key})`) && line.includes(request.commitSha)), "修复记录与提交不匹配");
  const newDefect = issue.fields.issuetype?.name === "Defect_new";
  const steps = newDefect ? ["READY TO RELEASE"] : ["Opened", "Resolve", "Verified_SW"];
  const presets = readJson(fileURLToPath(new URL("./scripts/presets.json", import.meta.url)));
  const strip = value => Array.isArray(value) ? value.map(strip) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith("_")).map(([key, child]) => [key, strip(child)])) : value;
  const url = `${base.href.replace(/\/$/, "")}/browse/${testIssue || key}`;
  const fieldsFor = target => {
    const preset = newDefect ? "ready_to_release" : target === "Verified_SW" ? "verified_sw" : target === "Resolve" ? "resolve" : null;
    const fields = { ...(preset ? strip(presets[preset].fields) : {}), ...(options.fields ?? {}), ...(options.stepFields?.[target] ?? {}) };
    const derived = { customfield_21511: request.repair.tests.join("; "), customfield_12626: request.repair.rootCause, customfield_15321: request.repair.rootCause, customfield_23402: request.repair.summary, customfield_10838: url, customfield_11107: url, customfield_17105: testIssue || key, customfield_19408: new Date().toISOString().slice(0, 10) };
    for (const [name, value] of Object.entries(derived)) if (incomplete(fields[name])) fields[name] = value;
    if (issue.fields.customfield_11531?.value !== "YES") for (const name of ["customfield_17137", "customfield_17138", "customfield_17139"]) delete fields[name];
    requireValue(!Object.values(fields).some(incomplete), "走单字段仍有占位，须明确 release.fields/stepFields（例如 Impacts）");
    requireValue(!fields.customfield_23402 || fields.customfield_23402.length <= 255, "Solution 超过 255 字符，请明确提供精简真实方案");
    return fields;
  };
  // Resolve every placeholder before the first external write.
  steps.forEach(fieldsFor);
  const journalFile = path.join(request.runDir, `release-${request.commandId}.json`);
  requireValue(!fs.existsSync(journalFile), "已有走单步骤日志，禁止重放");
  const journal = { issueId: String(issue.id), key, originalAssignee: assigneePayload, steps: [] };
  const save = () => writeJson(journalFile, journal);
  const step = async (name, action) => {
    const entry = { name, status: "pending" };
    journal.steps.push(entry);
    save();
    try { const result = await action(); entry.status = "completed"; save(); return result; }
    catch (error) { entry.status = "unknown"; save(); throw error; }
  };
  let changed = false;
  let failure;
  try {
    for (const target of steps) {
      const current = await http();
      if (normalize(current.fields.status?.name) === normalize(target)) continue;
      const available = (await http("/transitions?expand=transitions.fields")).transitions ?? [];
      const selected = available.find(item => normalize(item.to?.name) === normalize(target));
      requireValue(selected, `当前工作流无可用 ${target} 流转`);
      const fields = fieldsFor(target);
      validateFields(fields, selected.fields ?? {});
      changed = true;
      await step(`transition:${selected.id}`, async () => {
        await http("/transitions", "POST", { transition: { id: selected.id }, fields });
        requireValue(normalize((await http()).fields.status.name) === normalize(target), "流转状态读回不匹配");
      });
    }
    await step("label", async () => {
      await http("", "PUT", { update: { labels: [{ add: "Launcher" }] } });
      requireValue((await http()).fields.labels.includes("Launcher"), "标签读回失败");
    });
    await step("sync-to-main", async () => {
      await http("", "PUT", { fields: { customfield_17854: { id: "30867" } } });
      requireValue(String((await http()).fields.customfield_17854?.id) === "30867", "Sync to Main 读回失败");
    });
  } catch (error) { failure = error; }
  finally {
    if (changed) {
      try {
        await step("assignee-restore", async () => {
          await http("", "PUT", { fields: { assignee: assigneePayload } });
          const actual = (await http()).fields.assignee;
          requireValue(assigneePayload === null ? actual === null : (actual?.name || actual?.key) === assigneePayload.name, "处理人恢复读回不匹配");
        });
      } catch (error) { failure ??= error; }
    }
  }
  if (failure) return { status: "unknown", receiptId: String(issue.id), summary: "走单部分完成或效果未知；查阅 release 步骤日志并只读对账，禁止自动重放" };
  if (testIssue) await step("local-record", async () => {
    const script = fileURLToPath(new URL("./scripts/jira_actions.py", import.meta.url));
    await runLocal(request.pythonCommand || "python", ["-B", script, "bugfix-set-testissue", key, testIssue, "--bugfix-file", recordFile], { cwd: request.source.root });
    requireValue(fs.readFileSync(recordFile, "utf8").split(/\r?\n/).some(line => line.includes(`/browse/${key})`) && line.includes(`/browse/${testIssue})`) && line.includes(request.commitSha)), "提测单记录读回失败");
  });
  return { status: "completed", receiptId: String(issue.id), summary: "真实工单 ID、目标状态、已有评论、标签、Sync to Main、处理人和本地记录已核验；未 push" };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  releaseIssue(JSON.parse(fs.readFileSync(0, "utf8"))).then(result => process.stdout.write(JSON.stringify(result))).catch(() => { process.stderr.write("Release adapter blocked or outcome unknown; inspect persisted steps.\n"); process.exitCode = 1; });
}
