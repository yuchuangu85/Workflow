import fs from "node:fs";
import path from "node:path";
import { directory, readJson, requireValue } from "./io.mjs";

export function loadConfig(filename) {
  const file = path.resolve(filename);
  const base = path.dirname(file);
  const config = readJson(file);
  requireValue(config.schemaVersion === 1, "config.schemaVersion 必须为 1");
  requireValue(config.skills && typeof config.skills === "object", "需要配置 skills");
  config.downloadRoot = path.resolve(base, config.downloadRoot ?? "download");
  config.worktreeRoot = path.resolve(base, config.worktreeRoot ?? ".worktrees");
  if (config.sourceRoot) config.sourceRoot = directory(path.resolve(base, config.sourceRoot));
  config.limits = { maxFileBytes: 1024 ** 3, maxTotalBytes: 4 * 1024 ** 3, timeoutMs: 300_000, ...config.limits };
  for (const [name, number] of Object.entries(config.limits)) requireValue(Number.isSafeInteger(number) && number > 0, `limits.${name} 必须为正整数`);
  for (const [role, skill] of Object.entries(config.skills)) {
    requireValue(skill && typeof skill === "object", `Skill ${role} 配置无效`);
    if (skill.path) {
      skill.path = path.resolve(base, skill.path);
      const stat = fs.lstatSync(skill.path);
      requireValue(stat.isFile() && !stat.isSymbolicLink() && stat.size < 256 * 1024, `Skill ${role} 指令文件无效`);
      directory(path.dirname(skill.path));
    }
    requireValue(skill.command || skill.path, `Skill ${role} 需要 path 或 command`);
    if (["download", "mapping", "decode", "transition"].includes(role)) requireValue(skill.command, `${role} 必须使用真实 command 适配器，不能仅由模型声明执行成功`);
    if (skill.command) {
      requireValue(typeof skill.command === "string", "Skill command 必须为字符串");
      skill.args ??= [];
      requireValue(Array.isArray(skill.args) && skill.args.every(arg => typeof arg === "string"), "Skill args 必须为字符串数组");
      skill.args = skill.args.map(arg => arg.replaceAll("{agentRoot}", base));
    }
  }
  config.verification ??= [];
  for (const item of config.verification) requireValue(typeof item.command === "string" && Array.isArray(item.args) && item.args.every(arg => typeof arg === "string"), "verification 需要 command/args");
  Object.defineProperty(config, "file", { value: file });
  Object.defineProperty(config, "base", { value: base });
  return config;
}

export function doctor(config) {
  const required = ["download", "inspect", "reconstruct", "repair", "bugfix"];
  const missing = required.filter(role => !config.skills[role]);
  return {
    ready: missing.length === 0 && Boolean(config.sourceRoot) && config.verification.length > 0,
    scope: "静态配置检查；不证明认证、命令可执行、条件 Skill 或真实端到端已验收",
    missingSkills: missing,
    conditionalSkills: ["mapping", "decode", "crash", "anr", "general", "video", "transition"].map(role => ({ role, configured: Boolean(config.skills[role]) })),
    sourceConfigured: Boolean(config.sourceRoot),
    verificationCommands: config.verification.length,
    downloadRoot: config.downloadRoot,
    authentication: "下载 Skill 使用显式环境变量；doctor 不读取凭据、不发起网络或模型调用",
    trustBoundary: "Skill 命令为可信本地代码；CLI 工具白名单和 worktree 都不是 OS sandbox",
  };
}
