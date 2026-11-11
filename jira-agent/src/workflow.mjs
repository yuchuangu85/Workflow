import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { directory, fileHash, hash, inside, localFile, readJson, requireValue, runProcess, ticketKey, writeJson } from "./io.mjs";
import { artifactRefs, countLines, registerFiles, reportMarkdown, validateAnalysis, validateInspection, verifyFiles } from "./evidence.mjs";
import { SkillRunner } from "./skills.mjs";
import { sampleVideo } from "./video.mjs";
import { fileURLToPath } from "node:url";
import { crashContext } from "./crash.mjs";
import { readSigningCredentials } from "./config.mjs";

const git = (args, cwd, signal) => runProcess("git", args, { cwd, signal });

function stageCaller(state, skills, persist) {
  return async (role, input, options = {}) => {
    state.stage = role;
    persist();
    const outputDir = directory(path.join(state.runDir, "derived", role, randomUUID()), { create: true });
    const result = await skills.call(role, { ticketKey: state.ticketKey, ticket: state.ticket, artifacts: state.artifacts, outputDir, ...input }, { runDir: state.runDir, ...options });
    if (role === "decode") requireValue(result.logs.every(log => inside(outputDir, path.resolve(log.path)) && !state.artifacts.some(artifact => artifact.path === log.path)), "解码输出必须是本次 outputDir 中的新派生文件，不得重用原始证据");
    if (role === "mapping") requireValue(inside(outputDir, path.resolve(result.mappingPath)), "mapping 必须复制到本次 outputDir");
    return result;
  };
}

function finishStage(state, persist) {
  persist();
  fs.writeFileSync(path.join(state.runDir, "report.md"), reportMarkdown(state), { mode: 0o600 });
  return state;
}

function failStage(state, persist, error, signal) {
  state.status = signal?.aborted ? "cancelled" : "blocked";
  state.error = error.message;
  finishStage(state, persist);
  return Object.assign(new Error(`${error.message}\n运行状态保存在 ${path.join(state.runDir, "state.json")}`), { runDir: state.runDir });
}

/** Resolves a previous run inside the configured download root and holds an exclusive per-stage lock. */
export async function withRun(config, run, lockName, task) {
  const runDir = directory(run);
  requireValue(inside(directory(config.downloadRoot), runDir), "运行目录不属于当前下载根");
  const stateFile = localFile(runDir, "state.json");
  const lock = path.join(runDir, lockName);
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const state = readJson(stateFile);
    requireValue(state.runDir === runDir && ticketKey(state.ticketKey) === state.ticketKey, "运行记录与目录不一致");
    return await task(state, () => writeJson(stateFile, state));
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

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

/** Step 1: download, analyze and reconstruct only. Source changes wait for `repairRun` with human confirmation. */
export async function execute(config, key, { runner, signal } = {}) {
  const canonicalKey = ticketKey(key);
  const root = directory(config.downloadRoot, { create: true });
  const ticketDir = directory(path.join(root, canonicalKey), { create: true });
  const runDir = directory(path.join(ticketDir, `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`), { create: true });
  const state = { schemaVersion: 1, ticketKey: canonicalKey, runDir, status: "running", stage: "download", artifacts: [], analyses: [], verification: [], createdAt: new Date().toISOString() };
  const persist = () => writeJson(path.join(runDir, "state.json"), state);
  const skills = runner ?? new SkillRunner(config, { signal });
  const call = stageCaller(state, skills, persist);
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
    const archives = state.artifacts.filter(item => item.kind === "log" && /\.(zip|tar|tgz|gz|7z)$/i.test(item.path));
    if (archives.length) {
      state.stage = "prepare";
      persist();
      const outputDir = directory(path.join(runDir, "derived", "prepare"), { create: true });
      const archiveBytes = state.artifacts.reduce((total, artifact) => total + artifact.bytes, 0);
      requireValue(archiveBytes < config.limits.maxTotalBytes, "原始证据已耗尽总预算，不能解包");
      const prepareLimits = { ...config.limits, maxTotalBytes: config.limits.maxTotalBytes - archiveBytes };
      const prepared = JSON.parse((await runProcess(config.pythonCommand ?? "python", ["-B", fileURLToPath(new URL("./prepare.py", import.meta.url))], { input: JSON.stringify({ outputDir, artifacts: archives, limits: prepareLimits }), timeoutMs: config.limits.timeoutMs, signal })).stdout);
      requireValue(prepared.files.length > 0 && prepared.files.every(item => inside(outputDir, path.resolve(item.path)) && archives.some(original => original.path === item.originalPath)), "归档准备缺少真实文本或来源");
      for (const original of archives) original.kind = "archive";
      state.artifacts.push(...await registerFiles(runDir, prepared.files, config.limits));
    }
    state.artifacts.push(...await sampleVideo(config, state.artifacts, runDir, signal));
    const inspection = await call("inspect", {});
    await verifyFiles(state.artifacts);
    await validateInspection(inspection, state.artifacts);
    state.inspection = inspection;
    for (const build of inspection.builds) {
      let mapping;
      if (build.mappingRequired) {
        mapping = await call("mapping", { build, proguard: config.proguard, limits: config.limits });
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
    let sourceContext;
    if (config.sourceRoot) {
      const root = directory(config.sourceRoot);
      sourceContext = { root, baseCommit: (await git(["rev-parse", "HEAD"], root, signal)).stdout.trim() };
    }
    for (const role of [...new Set(inspection.categories), ...(inspection.videoPaths.length ? ["video"] : [])]) {
      if (role === "anr" && !config.skills.anr?.command) {
        requireValue(config.anrRoot && fs.existsSync(path.join(config.anrRoot, "AGENTS.md")), "llm-anr 依赖缺失；配置固定上游源码与真实 anr 适配器，禁止通用提示冒充 ANR Agent");
        throw new Error("llm-anr 尚未绑定真实 anr command 适配器");
      }
      const context = role === "crash" ? await crashContext(state.artifacts) : undefined;
      const result = await call(role, { inspection, previousAnalyses: state.analyses, sourceRoot: sourceContext?.root, source: sourceContext, crashContext: context });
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
    state.analysisSource = sourceContext;
    await verifyFiles(state.artifacts);
    state.status = "analyzed";
    state.stage = "await_repair_confirm";
    state.analyzedAt = new Date().toISOString();
    return finishStage(state, persist);
  } catch (error) {
    throw failStage(state, persist, error, signal);
  }
}

/** Step 2: only after a human confirms the analysis, apply the fix in an isolated worktree and verify it. */
export async function repairRun(config, run, { confirmed = false, runner, signal } = {}) {
  return withRun(config, run, ".repair.lock", async (state, persist) => {
    requireValue(confirmed, "修改源码需要人工确认分析结论后执行 repair <run> --confirm");
    requireValue(state.status === "analyzed" && !state.source, "仅分析完成且尚未修改的运行可确认修改；失败的修复请重新 run 分析");
    requireValue(config.sourceRoot && config.verification.length > 0, "源码修复需要 sourceRoot 和至少一条实际 verification 命令");
    await verifyFiles(state.artifacts);
    const canonicalKey = state.ticketKey;
    const runDir = state.runDir;
    const call = stageCaller(state, runner ?? new SkillRunner(config, { signal }), persist);
    state.status = "running";
    state.repairConfirmedAt = new Date().toISOString();
    try {
      state.stage = "worktree";
      persist();
      const sourceRoot = directory(config.sourceRoot);
      const repoRoot = path.resolve((await git(["rev-parse", "--show-toplevel"], sourceRoot, signal)).stdout.trim());
      requireValue(repoRoot === path.resolve(sourceRoot), "sourceRoot 必须是 Git 仓库根目录");
      requireValue(!state.analysisSource || path.resolve(state.analysisSource.root) === path.resolve(sourceRoot), "修复 sourceRoot 与分析时的源码目录不一致");
      // Repair on the exact revision the confirmed analysis was based on, even if the user's branch moved since.
      const baseCommit = state.analysisSource?.baseCommit ?? (await git(["rev-parse", "HEAD"], sourceRoot, signal)).stdout.trim();
      state.source = { root: sourceRoot, baseCommit, dirtyAtStart: Boolean((await git(["status", "--porcelain"], sourceRoot, signal)).stdout.trim()) };
      const worktrees = directory(config.worktreeRoot, { create: true });
      const worktree = path.join(worktrees, `${canonicalKey}-${randomUUID()}`);
      const branch = `jira-agent/${canonicalKey}-${randomUUID().slice(0, 8)}`;
      await git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "-b", branch, worktree, state.source.baseCommit], sourceRoot, signal);
      state.source.worktree = worktree;
      state.source.branch = branch;
      const annotationAuthor = config.annotationAuthor ?? readSigningCredentials(sourceRoot).username;
      state.repair = await call("repair", { sourceRoot: worktree, source: state.source, analyses: state.analyses, reconstruction: state.reconstruction, annotationAuthor, annotationDate: new Date().toISOString().slice(0, 10).replaceAll("-", "") });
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
      state.verifiedTree = (await git(["rev-parse", "HEAD^{tree}"], worktree, signal)).stdout.trim();
      state.patchPaths = paths;
      state.bugfix = await call("bugfix", { repair: state.repair, source: state.source, verification: state.verification, reconstruction: state.reconstruction });
      requireValue(await workspaceIdentity(worktree, signal) === state.verifiedWorkspaceSha256, "bugfix Skill 修改了已验证源码，不能沿用验证结论");
      await verifyFiles(state.artifacts);
      state.status = "verified_local";
      state.stage = "await_commit_confirm";
      state.verifiedAt = new Date().toISOString();
      return finishStage(state, persist);
    } catch (error) {
      throw failStage(state, persist, error, signal);
    }
  });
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
    requireValue(state.runDir === runDir && ticketKey(state.ticketKey) === state.ticketKey && ["verified_local", "completed_local"].includes(state.status), "仅本地验证完成的原始运行可申请走单");
    requireValue(confirmed && config.skills.transition?.command, "走单需要显式 --confirm 和 command 类型真实 transition Skill；模型提示不能作为写执行器");
    requireValue(!state.transition, "走单已有记录；pending/unknown 不得自动重发，需人工查询远端回执");
    await verifyFiles(state.artifacts);
    requireValue(state.verification.length > 0 && state.verification.every(item => item.status === "passed"), "本地验证未通过");
    if (state.status === "completed_local") {
      const tree = (await git(["rev-parse", "HEAD^{tree}"], directory(state.source.worktree), signal)).stdout.trim();
      requireValue(tree === state.verifiedTree && (await git(["rev-parse", "HEAD"], state.source.worktree, signal)).stdout.trim() === state.commitSha, "提交后源码树已变化，不能走单");
      requireValue(!(await git(["status", "--porcelain", "--untracked-files=all"], state.source.worktree, signal)).stdout.trim(), "提交后工作区已变化，不能走单");
    } else {
      requireValue(await workspaceIdentity(directory(state.source.worktree), signal) === state.verifiedWorkspaceSha256, "验证后源码已变化，不能走单");
    }
    const receipt = { commandId: randomUUID(), status: "pending", requestedAt: new Date().toISOString() };
    state.transition = receipt;
    writeJson(stateFile, state);
    try {
      const output = await (runner ?? new SkillRunner(config, { signal })).call("transition", { ticketKey: state.ticketKey, commandId: receipt.commandId, runDir, verification: state.verification, bugfix: state.bugfix, patchSha256: state.patchSha256, source: state.source, commitSha: state.commitSha, repair: state.repair, record: state.actions?.record, comment: state.actions?.comment, testIssue: config.testIssue, release: config.release, server: config.commentServer, pythonCommand: config.pythonCommand, timeoutMs: config.limits.timeoutMs }, { runDir });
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
