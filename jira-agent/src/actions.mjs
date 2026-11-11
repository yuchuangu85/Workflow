import { randomUUID } from "node:crypto";
import path from "node:path";
import { directory, hash, requireValue, runProcess, writeJson } from "./io.mjs";
import { verifyFiles, reportMarkdown } from "./evidence.mjs";
import fs from "node:fs";
import { SkillRunner } from "./skills.mjs";
import { withRun } from "./workflow.mjs";

const git = async (root, args, signal) => (await runProcess("git", args, { cwd: root, signal })).stdout.trim();

async function performActions(config, state, { runner, signal, persist } = {}) {
  requireValue(state.commitConfirmedAt, "提交需要人工确认修改后执行 commit <run> --confirm");
  requireValue(state.verification.length > 0 && state.verification.every(v => v.status === "passed"), "实际验证未通过");
  const root = directory(state.source.worktree);
  const skills = runner ?? new SkillRunner(config, { signal });
  const save = persist ?? (() => writeJson(path.join(state.runDir, "state.json"), state));
  state.actions ??= {};
  await verifyFiles(state.artifacts);
  for (const role of ["commit", "record", "comment"]) {
    requireValue(config.skills[role]?.command, `${role} 需要可信 command 适配器`);
    const previous = state.actions[role];
    if (previous) {
      requireValue(["completed", "duplicate"].includes(previous.status), `${role} 为 ${previous.status}；必须先只读对账，禁止自动重发`);
      if (role === "commit") {
        requireValue(await git(root, ["rev-parse", "HEAD"], signal) === state.commitSha, "已完成提交的 HEAD 已变化");
        requireValue(!(await git(root, ["status", "--porcelain", "--untracked-files=all"], signal)), "已完成提交的工作区已变化");
        requireValue(await git(root, ["rev-parse", "HEAD^{tree}"], signal) === state.verifiedTree, "已完成提交内容已变化");
      }
      continue;
    }
    await verifyFiles(state.artifacts);
    if (role !== "commit") {
      requireValue(await git(root, ["rev-parse", "HEAD"], signal) === state.commitSha, "提交后 HEAD 已变化");
      requireValue(!(await git(root, ["status", "--porcelain", "--untracked-files=all"], signal)), "提交后源码已变化");
      requireValue(hash((await runProcess("git", ["diff", "--binary", "HEAD^", "HEAD"], { cwd: root, signal })).stdout) === state.verifiedDiffSha256, "提交内容与验证差异不符");
    } else {
      requireValue(await git(root, ["rev-parse", "HEAD"], signal) === state.source.baseCommit, "验证后 HEAD 已变化");
      requireValue(hash((await runProcess("git", ["diff", "--binary", "HEAD"], { cwd: root, signal })).stdout) === state.verifiedDiffSha256, "验证后代码差异已变化");
      const untracked = await git(root, ["ls-files", "--others", "--exclude-standard"], signal);
      requireValue(!untracked, "验证后出现未授权文件");
    }
    state.stage = role;
    const receipt = { commandId: randomUUID(), status: "pending", requestedAt: new Date().toISOString() };
    state.actions[role] = receipt;
    save();
    try {
      const output = await skills.call(role, {
        ticketKey: state.ticketKey, ticket: state.ticket, source: state.source,
        commandId: receipt.commandId, runDir: state.runDir, agentRoot: config.base,
        paths: state.patchPaths, verifiedTree: state.verifiedTree, bugfix: state.bugfix, repair: state.repair,
        commitSha: state.commitSha, testIssue: config.testIssue ?? "", recordOptions: config.recordOptions ?? {},
        pythonCommand: config.pythonCommand, testReport: state.bugfix.verificationSummary,
        commentServer: config.commentServer, timeoutMs: config.limits.timeoutMs,
      }, { runDir: state.runDir });
      requireValue(["completed", "duplicate"].includes(output.status), `${role} 被拒绝`);
      if (role === "commit") {
        requireValue(/^[0-9a-f]{40,64}$/.test(output.commitSha), "缺少真实 commit SHA");
        requireValue(await git(root, ["rev-parse", "HEAD"], signal) === output.commitSha, "提交回执与 HEAD 不一致");
        requireValue(await git(root, ["rev-parse", "HEAD^"], signal) === state.source.baseCommit, "提交 parent 不匹配");
        requireValue(hash((await runProcess("git", ["diff", "--binary", "HEAD^", "HEAD"], { cwd: root, signal })).stdout) === state.verifiedDiffSha256, "hooks 改变了已验证代码");
        state.verifiedTree = await git(root, ["rev-parse", "HEAD^{tree}"], signal);
        requireValue(!(await git(root, ["status", "--porcelain", "--untracked-files=all"], signal)), "提交后工作区不干净");
        state.commitSha = output.commitSha;
        state.source.commitSha = output.commitSha;
      }
      if (role === "record") requireValue(output.commitSha === state.commitSha && output.bugfixFile, "记录回执缺少真实提交或文件");
      if (role === "comment") requireValue(/^\d+$/.test(output.commentId), "评论缺少真实 ID");
      state.actions[role] = { ...receipt, ...output };
      save();
    } catch (error) {
      state.actions[role] = { ...receipt, status: "unknown", summary: "写入可能已发生；禁止自动重发，需只读对账" };
      save();
      throw error;
    }
  }
  state.status = "completed_local";
  save();
  return state;
}

/**
 * Step 3: only after a human reviews the verified fix, commit it locally, write the bugfix record and add the Jira comment.
 * Re-running skips completed steps; pending/unknown steps are never replayed.
 */
export async function commitRun(config, run, { confirmed = false, runner, signal } = {}) {
  return withRun(config, run, ".actions.lock", async (state, persist) => {
    requireValue(confirmed, "提交需要人工确认修改后执行 commit <run> --confirm");
    requireValue(state.verifiedTree && (state.status === "verified_local" || (state.status === "blocked" && state.commitConfirmedAt)), "仅修改并验证通过的运行可确认提交");
    state.commitConfirmedAt ??= new Date().toISOString();
    delete state.error;
    try {
      await performActions(config, state, { runner, signal, persist });
      state.stage = "await_transition";
      persist();
      return state;
    } catch (error) {
      state.status = signal?.aborted ? "cancelled" : "blocked";
      state.error = error.message;
      persist();
      throw Object.assign(new Error(`${error.message}\n运行状态保存在 ${path.join(state.runDir, "state.json")}`), { runDir: state.runDir });
    } finally {
      fs.writeFileSync(path.join(state.runDir, "report.md"), reportMarkdown(state), { mode: 0o600 });
    }
  });
}
