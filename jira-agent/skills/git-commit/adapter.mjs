import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runProcess, requireValue, directory } from "../../src/io.mjs";

export async function commitCode(request) {
  const source = request.source ?? {};
  const worktree = directory(source.worktree);
  const files = request.paths;
  requireValue(Array.isArray(files) && files.length > 0 && files.every(file => typeof file === "string" && file && !path.isAbsolute(file) && !file.split(/[\\/]/).some(part => ["..", ".git", ".claude", ".codex"].includes(part))), "commit 文件范围无效");
  requireValue(files.every(file => !/(^|\/)(doc|docs|logs?|build|dist|node_modules)(\/|$)|(^|\/)(local\.properties|\.env[^/]*|[^/]*\.(?:md|log|zip|jks|keystore|pem|mp4|png))$/i.test(file)), "commit 包含文档、秘密或产物");
  const git = async args => (await runProcess("git", args, { cwd: worktree })).stdout;
  requireValue((await git(["rev-parse", "HEAD"])).trim() === source.baseCommit, "提交 parent 已变化");
  const changed = (await git(["diff", "--name-only", "-z", "HEAD"])).split("\0").filter(Boolean);
  const untracked = (await git(["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  requireValue(changed.length > 0 && [...changed, ...untracked].every(file => files.includes(file)), "worktree 含未授权文件变化");
  await git(["add", "--", ...files]);
  const staged = (await git(["diff", "--cached", "--name-only", "-z"])).split("\0").filter(Boolean);
  requireValue(staged.length > 0 && staged.every(file => files.includes(file)), "暂存区含未授权文件");
  await git(["diff", "--cached", "--check"]);
  const message = String(request.bugfix?.commitMessage ?? "").trim();
  requireValue(message && !message.includes("\0"), "提交说明为空或无效");
  const trailer = "Co-Authored-By: Claude <noreply@anthropic.com>";
  const messageFile = path.join(request.runDir, `.commit-message-${process.pid}.txt`);
  fs.writeFileSync(messageFile, message.endsWith(trailer) ? `${message}\n` : `${message}\n\n${trailer}\n`, { flag: "wx", mode: 0o600 });
  try {
    await runProcess("git", ["commit", "-F", messageFile], { cwd: worktree, timeoutMs: request.timeoutMs ?? 300000 });
  } finally { fs.unlinkSync(messageFile); }
  const commitSha = (await git(["rev-parse", "HEAD"])).trim();
  const committedFiles = (await git(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", commitSha])).split("\0").filter(Boolean);
  requireValue(committedFiles.length > 0 && committedFiles.every(file => files.includes(file)), "提交后文件范围核验失败");
  const branch = (await git(["branch", "--show-current"])).trim();
  return { status: "completed", commitSha, branch, files: committedFiles, summary: `已创建本地提交 ${commitSha}，未 push` };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  commitCode(JSON.parse(fs.readFileSync(0, "utf8"))).then(result => process.stdout.write(JSON.stringify(result))).catch(() => { process.stderr.write("Code commit failed; inspect local Git state.\n"); process.exitCode = 1; });
}
