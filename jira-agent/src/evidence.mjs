import fs from "node:fs";
import path from "node:path";
import { fileHash, localFile, requireValue } from "./evidence-io.mjs";

export async function countLines(file) {
  let count = 0;
  let last;
  for await (const chunk of fs.createReadStream(file)) {
    for (const byte of chunk) if (byte === 10) count++;
    last = chunk.at(-1);
  }
  return count + (last !== undefined && last !== 10 ? 1 : 0);
}

async function* boundedLines(file) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  const input = fs.createReadStream(file);
  const closed = new Promise(resolve => input.once("close", resolve));
  try {
    for await (const chunk of input) {
      pending += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end).replace(/\r$/, "");
        requireValue(Buffer.byteLength(line) <= 64 * 1024, "日志单行超过引用预算，需要 Skill 预处理");
        yield line;
        pending = pending.slice(end + 1);
      }
      requireValue(Buffer.byteLength(pending) <= 64 * 1024, "日志单行超过引用预算，需要 Skill 预处理");
    }
    pending += decoder.decode();
    if (pending) yield pending.replace(/\r$/, "");
  } finally { input.destroy(); await closed; }
}

export async function registerFiles(runDir, files, limits, kind) {
  requireValue(Array.isArray(files) && files.length <= 10_000, "Skill 文件清单无效");
  const seen = new Set();
  let total = 0;
  const result = [];
  for (const entry of files) {
    const file = localFile(runDir, entry.path);
    requireValue(!seen.has(file), "重复证据路径");
    seen.add(file);
    const size = fs.statSync(file).size;
    total += size;
    requireValue(size > 0 && size <= limits.maxFileBytes && total <= limits.maxTotalBytes, "证据为空或超过大小限额");
    const fileKind = kind ?? entry.kind;
    requireValue(["log", "video", "mapping", "frame", "archive"].includes(fileKind), "非预期证据类型");
    result.push({ ...entry, path: file, kind: fileKind, bytes: size, sha256: await fileHash(file) });
  }
  return result;
}

export async function verifyFiles(files) {
  for (const file of files) requireValue(await fileHash(file.path) === file.sha256, "已登记证据被修改；停止使用当前结果");
}

export async function excerpt(citation, artifacts) {
  const file = artifacts.find(item => item.path === citation.path && item.kind === "log");
  requireValue(file, "引用未登记的日志证据");
  requireValue(Number.isSafeInteger(citation.startLine) && citation.startLine >= 1 && Number.isSafeInteger(citation.endLine) && citation.endLine >= citation.startLine && citation.endLine - citation.startLine <= 300, "日志行号无效或范围过大");
  requireValue(typeof citation.quote === "string" && citation.quote.trim() && Buffer.byteLength(citation.quote) <= 64 * 1024, "日志摘录无效");
  const selected = [];
  let index = 0;
  for await (const line of boundedLines(file.path)) {
    index++;
    if (index >= citation.startLine) selected.push(line);
    if (index >= citation.endLine) break;
  }
  requireValue(index >= citation.endLine && selected.join("\n") === citation.quote.replaceAll("\r\n", "\n"), "日志摘录与原文件/行号不一致");
  return citation;
}

export async function validateInspection(result, artifacts) {
  const assigned = new Set();
  const ids = new Set();
  for (const build of result.builds) {
    requireValue(build.id && !ids.has(build.id), "APK build id 重复或缺失");
    ids.add(build.id);
    requireValue(build.logPaths.length > 0, "APK build 没有对应日志");
    for (const item of build.evidence) {
      requireValue(build.logPaths.includes(item.path), "APK 版本引用必须属于本 build 的日志，不能交叉引用其他版本");
      await excerpt(item, artifacts);
    }
    if (build.mappingRequired) requireValue(build.logPaths.every(file => build.evidence.some(item => item.path === file)), "每个日志都需要自身的版本依据，不能借用另一份日志身份");
    const quotes = build.evidence.map(item => item.quote).join("\n");
    for (const field of ["packageName", "versionName", "versionCode", "buildId"]) {
      requireValue(!build[field] || quotes.includes(build[field]), `APK ${field} 未出现在引用证据中`);
    }
    for (const file of build.logPaths) {
      const ownQuotes = build.evidence.filter(item => item.path === file).map(item => item.quote).join("\n");
      for (const field of ["packageName", "versionName", "versionCode", "buildId"]) requireValue(!build[field] || ownQuotes.includes(build[field]), `日志自身的 APK ${field} 证据不匹配`);
    }
    requireValue(build.logPaths.length > 0, "APK build 没有对应日志");
    if (build.mappingRequired) requireValue(build.packageName && build.versionName && build.versionCode && build.buildId, "需要 mapping 的构建缺少精确身份");
    for (const file of build.logPaths) {
      requireValue(artifacts.some(item => item.path === file && item.kind === "log") && !assigned.has(file), "日志必须明确且唯一地归属一个 APK build");
      assigned.add(file);
    }
  }
  requireValue(artifacts.filter(item => item.kind === "log").every(item => assigned.has(item.path)), "存在未识别版本的日志/归档，需要先通过 Skill 解包或确认版本");
  requireValue(artifacts.every(item => item.kind !== "video" || result.videoPaths.includes(item.path)), "视频未进入分析清单");
  requireValue(result.videoPaths.every(file => artifacts.some(item => item.path === file && item.kind === "video")), "视频清单包含未登记文件");
  requireValue(!assigned.size || result.categories.length > 0, "日志没有选择分析 Skill");
}

export async function validateAnalysis(result, artifacts, runDir, limits, { video = false } = {}) {
  for (const item of result.hypotheses) {
    requireValue(item.cause.trim() && (item.evidence.length > 0 || result.videoEvidence.length > 0), "原因假设缺少证据");
    for (const evidence of item.evidence) await excerpt(evidence, artifacts);
  }
  if (video) requireValue(result.videoEvidence.length > 0, "视频未生成可核验帧，不能声称已完成视频分析");
  const frames = [];
  for (const item of result.videoEvidence) {
    requireValue(artifacts.some(file => file.path === item.videoPath && file.kind === "video"), "引用未登记视频");
    requireValue(/\.(png|jpe?g|webp)$/i.test(item.framePath), "视频证据需要实际帧图片");
    const [frame] = await registerFiles(runDir, [{ path: item.framePath }], limits, "frame");
    const fd = fs.openSync(frame.path, "r");
    const magic = Buffer.alloc(12);
    try { fs.readSync(fd, magic, 0, 12, 0); } finally { fs.closeSync(fd); }
    requireValue(magic.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || magic.subarray(0, 3).equals(Buffer.from([255, 216, 255])) || magic.toString("ascii", 0, 4) === "RIFF", "帧文件不具有图像签名");
    const existing = artifacts.find(file => file.path === frame.path && file.kind === "frame");
    if (existing) requireValue(existing.sourceVideo === item.videoPath && existing.seconds === item.seconds, "帧时间戳/源视频与宿主采样记录不一致");
    else frames.push({ ...frame, sourceVideo: item.videoPath, seconds: item.seconds });
  }
  return frames;
}

export function artifactRefs(analyses) {
  const refs = new Set();
  for (const item of analyses) {
    for (const hypothesis of item.result.hypotheses) for (const citation of hypothesis.evidence) refs.add(`${citation.path}:${citation.startLine}-${citation.endLine}`);
    for (const frame of item.result.videoEvidence) refs.add(`${frame.videoPath}@${frame.seconds}`);
  }
  return refs;
}

export function reportMarkdown(state) {
  const lines = [`# ${state.ticketKey} 问题分析与修复`, "", `运行：${path.basename(state.runDir)}`, `状态：${state.status}`, "", "## 工单描述", state.ticket?.description ?? "", "", "## 原因分析与详细日志"];
  for (const { role, result } of state.analyses ?? []) {
    lines.push(`### ${role}`, result.summary);
    for (const hypothesis of result.hypotheses) {
      lines.push(`- 假设：${hypothesis.cause}（置信度 ${hypothesis.confidence}，不是验收结论）`);
      for (const evidence of hypothesis.evidence) lines.push(`\n${evidence.path}:${evidence.startLine}-${evidence.endLine}\n`, "```text", evidence.quote, "```");
    }
    for (const frame of result.videoEvidence) lines.push(`- 视频 ${frame.videoPath} @ ${frame.seconds}s；帧 ${frame.framePath}：${frame.observation}`);
    lines.push(...result.limitations.map(value => `- 限制：${value}`));
  }
  lines.push("", "## 场景与复现模型", JSON.stringify(state.reconstruction ?? {}, null, 2), "", "## 源码修改与原因注释", state.repair?.summary ?? "未修改", ...(state.repair?.comments ?? []), "", "## 实际验证命令");
  for (const check of state.verification ?? []) lines.push(`- ${check.command} ${check.args.join(" ")}：${check.status}；stdout SHA-256 ${check.stdoutSha256 ?? "不可用"}`);
  lines.push("", "## Bugfix 资料", JSON.stringify(state.bugfix ?? {}, null, 2));
  if (state.actions) lines.push("", "## 提交、记录与评论", JSON.stringify(state.actions, null, 2));
  const pending = { analyzed: "请确认上述原因分析。确认修改后执行 `repair <runDir> --confirm`；本步骤未修改源码。", verified_local: "请检查 fix.patch 与 worktree 中的修改。确认提交后执行 `commit <runDir> --confirm`；本步骤未提交代码。", completed_local: "本地提交、记录与评论已完成。走单需单独执行 `transition <runDir> --confirm`。" }[state.status];
  if (pending) lines.push("", "## 待人工确认", pending);
  lines.push("", "## 验收边界", "本地命令通过不等于真实设备复现、修复 APK 验收或 Jira 状态流转完成。视频帧与时间戳由可信 Skill 产生；宿主检查文件与引用，不独立证明视频语义或因果关系。", "");
  return lines.join("\n");
}
