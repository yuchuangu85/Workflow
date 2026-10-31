import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { directory, fileHash, hash, inside, localFile, readJson, requireValue, runProcess, ticketKey, writeJson } from "./io.mjs";
import { artifactRefs, countLines, registerFiles, reportMarkdown, validateAnalysis, validateInspection, verifyFiles } from "./evidence.mjs";
import { SkillRunner } from "./skills.mjs";
import { sampleVideo } from "./video.mjs";

const git = (args, cwd, signal) => runProcess("git", args, { cwd, signal });

async function workspaceIdentity(root, signal) {
  const head = (await git(["rev-parse", "HEAD"], root, signal)).stdout.trim();
  const files = (await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root, signal)).stdout.split("\0").filter(Boolean).sort();
  const inventory = [];
  for (const name of files) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) { inventory.push([name, "deleted"]); continue; }
    const stat = fs.lstatSync(file);
    requireValue(!stat.isSymbolicLink() && stat.isFile(), "验证工作区包含非普通文件，需显式处理后再验证");
    inventory.push([name, stat.mode, await fileHash(file)]);
  }
  return hash(JSON.stringify({ head, inventory }));
}

export async function execute(config, key, { repair = true, runner, signal } = {}) {
  const canonicalKey = ticketKey(key);
  const root = directory(config.downloadRoot, { create: true });
  const ticketDir = directory(path.join(root, canonicalKey), { create: true });
  const runDir = directory(path.join(ticketDir, `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`), { create: true });
  const state = { schemaVersion: 1, ticketKey: canonicalKey, runDir, status: "running", stage: "download", artifacts: [], analyses: [], verification: [], createdAt: new Date().toISOString() };
  const persist = () => writeJson(path.join(runDir, "state.json"), state);
  const skills = runner ?? new SkillRunner(config, { signal });
  const call = async (role, input, options = {}) => {
    state.stage = role;
    persist();
    const outputDir = directory(path.join(runDir, "derived", role, randomUUID()), { create: true });
    const result = await skills.call(role, { ticketKey: canonicalKey, ticket: state.ticket, artifacts: state.artifacts, outputDir, ...input }, { runDir, ...options });
    if (role === "decode") requireValue(result.logs.every(log => inside(outputDir, path.resolve(log.path)) && !state.artifacts.some(artifact => artifact.path === log.path)), "解码输出必须是本次 outputDir 中的新派生文件，不得重用原始证据");
    if (role === "mapping") requireValue(inside(outputDir, path.resolve(result.mappingPath)), "mapping 必须复制到本次 outputDir");
    return result;
  };
  persist();
  try {
    const raw = directory(path.join(runDir, "raw"), { create: true });
    const downloaded = await call("download", { ticketKey: canonicalKey, outputDir: raw, limits: config.limits });
    requireValue(downloaded.ticket?.key === canonicalKey && typeof downloaded.ticket.title === "string" && typeof downloaded.ticket.description === "string", "下载 Skill 返回了错误工单或缺少描述");
    state.ticket = downloaded.ticket;
    state.unavailable = downloaded.unavailable ?? [];
    requireValue(Array.isArray(downloaded.files) && downloaded.files.length > 0, "没有实际日志/视频文件，不能继续分析");
    requireValue(downloaded.files.every(item => inside(raw, path.resolve(item.path))), "下载 Skill 的原始附件必须写在本次 raw 目录");
    state.artifacts = await registerFiles(runDir, downloaded.files, config.limits);
    requireValue(state.unavailable.every(item => item.reason === "Unsupported attachment format"), "附件/外部日志链接下载不完整；保留现有文件并停止，请检查 state.json 的 unavailable");
    state.artifacts.push(...await sampleVideo(config, state.artifacts, runDir, signal));
    const inspection = await call("inspect", {});
    await verifyFiles(state.artifacts);
    await validateInspection(inspection, state.artifacts);
    state.inspection = inspection;
    for (const build of inspection.builds) {
      let mapping;
      if (build.mappingRequired) {
        mapping = await call("mapping", { build });
        for (const field of ["packageName", "versionName", "versionCode", "buildId"]) requireValue(mapping.identity[field] === build[field], `mapping APK ${field} 不匹配`);
        requireValue(mapping.provenance.trim(), "mapping 缺少来源信息");
        const registered = await registerFiles(runDir, [{ path: mapping.mappingPath }], config.limits, "mapping");
        state.artifacts.push(...registered);
      }
      if (build.mappingRequired || build.decodeRequired) {
        const decoded = await call("decode", { build, mapping });
        requireValue(decoded.logs.length > 0, "解码 Skill 没有产生日志");
        const originals = new Set();
        for (const log of decoded.logs) {
          requireValue(build.logPaths.includes(log.originalPath) && log.path !== log.originalPath && !originals.has(log.originalPath), "解码输出必须对应本 build 的唯一原始日志，且不得覆盖原件");
          originals.add(log.originalPath);
          requireValue(log.lineMap.length > 0, "解码日志缺少原始行映射");
          requireValue(!build.mappingRequired || ["retrace", "decrypt"].includes(log.method), "需要 mapping 的日志不能以 plain/unpack 冒充还原");
          const decodedLines = await countLines(localFile(runDir, log.path));
          const originalLines = await countLines(localFile(runDir, log.originalPath));
          for (const map of log.lineMap) requireValue(map.decodedStart <= map.decodedEnd && map.originalStart <= map.originalEnd && map.decodedEnd <= decodedLines && map.originalEnd <= originalLines, "解码行映射超出实际日志范围");
        }
        requireValue(build.logPaths.every(file => originals.has(file)), "没有处理该 build 的全部日志");
        state.artifacts.push(...await registerFiles(runDir, decoded.logs, config.limits, "log"));
      }
      await verifyFiles(state.artifacts);
    }
    for (const role of [...new Set(inspection.categories), ...(inspection.videoPaths.length ? ["video"] : [])]) {
      const result = await call(role, { inspection, previousAnalyses: state.analyses });
      state.artifacts.push(...await validateAnalysis(result, state.artifacts, runDir, config.limits, { video: role === "video" }));
      await verifyFiles(state.artifacts);
      state.analyses.push({ role, result });
    }
    requireValue(state.analyses.some(item => item.result.hypotheses.length > 0 || item.result.videoEvidence.length > 0), "没有得到任何有依据的问题分析");
    state.reconstruction = await call("reconstruct", { analyses: state.analyses, inspection });
    const refs = artifactRefs(state.analyses);
    requireValue(state.reconstruction.scenario.timeline.length > 0, "场景没有证据时间线");
    for (const event of state.reconstruction.scenario.timeline) requireValue(event.evidenceRefs.length > 0 && event.evidenceRefs.every(ref => refs.has(ref)), "场景时间线引用未核验的证据");
    // An observed video scene is not a reproduced bug on a controlled device.
    if (state.reconstruction.reproduction.status === "observed") {
      state.reconstruction.reproduction.status = "hypothesis";
      state.reconstruction.reproduction.limitations.push("场景可能已在证据中观测，但本运行未证明真实设备复现，复现模型仍为待验证假设");
    }
    if (repair) {
      requireValue(config.sourceRoot && config.verification.length > 0, "源码修复需要 sourceRoot 和至少一条实际 verification 命令；也可使用 --analyze-only");
      state.stage = "worktree";
      persist();
      const sourceRoot = directory(config.sourceRoot);
      const repoRoot = (await git(["rev-parse", "--show-toplevel"], sourceRoot, signal)).stdout.trim();
      requireValue(repoRoot === sourceRoot, "sourceRoot 必须是 Git 仓库根目录");
      state.source = { root: sourceRoot, baseCommit: (await git(["rev-parse", "HEAD"], sourceRoot, signal)).stdout.trim(), dirtyAtStart: Boolean((await git(["status", "--porcelain"], sourceRoot, signal)).stdout.trim()) };
      const worktrees = directory(config.worktreeRoot, { create: true });
      const worktree = path.join(worktrees, `${canonicalKey}-${randomUUID()}`);
      await git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", worktree, state.source.baseCommit], sourceRoot, signal);
      state.source.worktree = worktree;
      state.repair = await call("repair", { sourceRoot: worktree, source: state.source, analyses: state.analyses, reconstruction: state.reconstruction });
      requireValue(state.repair.patch.trim() && state.repair.comments.length > 0 && state.repair.tests.length > 0, "修复需要补丁、解释原因的注释和回归测试计划");
      requireValue(/^\+\s*(?:\/\/|\/\*|\* |#(?!!))/m.test(state.repair.patch), "修复补丁没有添加实际原因注释");
      requireValue(!(await git(["status", "--porcelain", "--untracked-files=all"], worktree, signal)).stdout.trim(), "修复 Skill 不得直接修改 worktree；必须返回待宿主应用的 diff");
      const patch = path.join(runDir, "fix.patch");
      fs.writeFileSync(patch, state.repair.patch, { flag: "wx", mode: 0o600 });
      requireValue(!/^new file mode (120000|160000)/m.test(state.repair.patch), "不允许补丁创建符号链接或 submodule");
      await git(["apply", "--check", patch], worktree, signal);
      const paths = (await git(["apply", "--numstat", patch], worktree, signal)).stdout.trim().split("\n").map(line => line.split("\t").at(-1));
      requireValue(paths.every(file => file && !file.includes('"') && ![...file].some(char => char.charCodeAt(0) < 32) && inside(worktree, path.resolve(worktree, file)) && !file.split(/[\\/]/).some(part => [".git", ".claude", ".codex", ".cursor"].includes(part))), "补丁包含不安全/Agent配置路径");
      await git(["apply", patch], worktree, signal);
      await git(["add", "--intent-to-add", "--", ...paths], worktree, signal);
      await git(["diff", "--check"], worktree, signal);
      state.patchSha256 = hash(state.repair.patch);
      state.stage = "verify";
      persist();
      for (const command of config.verification) {
        const check = { command: command.command, args: command.args, status: "running" };
        state.verification.push(check);
        persist();
        try {
          const output = await runProcess(command.command, command.args, { cwd: worktree, timeoutMs: command.timeoutMs ?? config.limits.timeoutMs, signal });
          check.status = "passed";
          check.stdoutSha256 = hash(output.stdout);
          check.stderrSha256 = hash(output.stderr);
        } catch (error) { check.status = "failed"; throw error; }
      }
      const verifiedDiff = (await git(["diff", "--binary", "HEAD"], worktree, signal)).stdout;
      state.verifiedDiffSha256 = hash(verifiedDiff);
      state.verifiedWorkspaceSha256 = await workspaceIdentity(worktree, signal);
      state.bugfix = await call("bugfix", { repair: state.repair, source: state.source, verification: state.verification, reconstruction: state.reconstruction });
      requireValue(await workspaceIdentity(worktree, signal) === state.verifiedWorkspaceSha256, "bugfix Skill 修改了已验证源码，不能沿用验证结论");
      state.status = "verified_local";
    } else state.status = "analyzed";
    await verifyFiles(state.artifacts);
    state.stage = "complete";
    state.completedAt = new Date().toISOString();
    persist();
    fs.writeFileSync(path.join(runDir, "report.md"), reportMarkdown(state), { mode: 0o600 });
    return state;
  } catch (error) {
    state.status = signal?.aborted ? "cancelled" : "blocked";
    state.error = error.message;
    persist();
    fs.writeFileSync(path.join(runDir, "report.md"), reportMarkdown(state), { mode: 0o600 });
    throw Object.assign(new Error(`${error.message}\n运行状态保存在 ${path.join(runDir, "state.json")}`), { runDir });
  }
}

/** Never resume or automatically replay a Jira write with an unknown outcome. */
export async function transition(config, run, { confirmed = false, runner, signal } = {}) {
  const runDir = directory(run);
  requireValue(inside(directory(config.downloadRoot), runDir), "走单只能使用当前下载根下的运行记录");
  const stateFile = localFile(runDir, "state.json");
  const lock = path.join(runDir, ".transition.lock");
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const state = readJson(stateFile);
    requireValue(state.runDir === runDir && ticketKey(state.ticketKey) === state.ticketKey && state.status === "verified_local", "仅本地验证完成的原始运行可申请走单");
    requireValue(confirmed && config.skills.transition?.command, "走单需要显式 --confirm 和 command 类型真实 transition Skill；模型提示不能作为写执行器");
    requireValue(!state.transition, "走单已有记录；pending/unknown 不得自动重发，需人工查询远端回执");
    await verifyFiles(state.artifacts);
    requireValue(state.verification.length > 0 && state.verification.every(item => item.status === "passed"), "本地验证未通过");
    requireValue(await workspaceIdentity(directory(state.source.worktree), signal) === state.verifiedWorkspaceSha256, "验证后源码已变化，不能走单");
    const receipt = { commandId: randomUUID(), status: "pending", requestedAt: new Date().toISOString() };
    state.transition = receipt;
    writeJson(stateFile, state);
    try {
      const output = await (runner ?? new SkillRunner(config, { signal })).call("transition", { ticketKey: state.ticketKey, commandId: receipt.commandId, verification: state.verification, bugfix: state.bugfix, patchSha256: state.patchSha256, source: state.source }, { runDir });
      requireValue(output.status !== "completed" || output.receiptId.trim(), "走单成功需要真实服务回执");
      state.transition = { ...receipt, ...output };
      writeJson(stateFile, state);
      return state.transition;
    } catch (error) {
      state.transition = { ...receipt, status: "unknown", summary: "调用失败或响应丢失，远端效果未知；禁止自动重发" };
      writeJson(stateFile, state);
      throw error;
    }
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}
