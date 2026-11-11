import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { directory, readJson, requireValue } from "./io.mjs";

const agentRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// The agent directory is deployed two levels inside the target project, so the project root is ../../.
export function defaultSourceRoot() {
  return path.resolve(agentRoot, "..", "..");
}

const unescapeProperty = value => value.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, item) => item.length === 5 ? String.fromCharCode(parseInt(item.slice(1), 16)) : ({ n: "\n", r: "\r", t: "\t", f: "\f" })[item] ?? item);

/** Reads remote.sign.username / remote.sign.password from <projectRoot>/local.properties; never logs the values. */
export function readSigningCredentials(root) {
  const file = root && path.join(root, "local.properties");
  if (!file || !fs.existsSync(file)) return {};
  const values = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(remote\.sign\.(?:username|password))\s*[=:]\s?(.*)$/);
    if (match) values[match[1].slice("remote.sign.".length)] = unescapeProperty(match[2]);
  }
  return { username: values.username?.trim() || undefined, password: values.password || undefined };
}

export function systemDownloadRoot() {
  if (process.env.JIRA_AGENT_DOWNLOAD_ROOT) return path.resolve(process.env.JIRA_AGENT_DOWNLOAD_ROOT);
  if (process.platform === "win32") return "D:\\download";
  const home = process.env.USERPROFILE || os.homedir();
  if (process.env.XDG_DOWNLOAD_DIR) return path.resolve(process.env.XDG_DOWNLOAD_DIR.replace(/^\$HOME(?=\/|$)/, home));
  if (process.platform !== "win32") {
    const file = path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "user-dirs.dirs");
    if (fs.existsSync(file)) {
      const value = fs.readFileSync(file, "utf8").match(/^XDG_DOWNLOAD_DIR="([^"\n]+)"/m)?.[1];
      if (value) return path.resolve(value.replace(/^\$HOME(?=\/|$)/, home));
    }
  }
  return path.join(home, "Downloads");
}

export function loadConfig(filename) {
  const file = path.resolve(filename);
  const base = path.dirname(file);
  const config = readJson(file);
  requireValue(config.schemaVersion === 1, "config.schemaVersion 必须为 1");
  requireValue(config.skills && typeof config.skills === "object", "需要配置 skills");
  config.downloadRoot = path.resolve(base, config.downloadRoot ?? systemDownloadRoot());
  config.worktreeRoot = path.resolve(base, config.worktreeRoot ?? ".worktrees");
  config.pythonCommand ??= "python";
  config.commentServer ??= "https://jira.tcl.com";
  config.proguard ??= null;
  if (config.proguard?.manifest) config.proguard.manifest = path.resolve(base, config.proguard.manifest);
  config.anrRoot = path.resolve(base, config.anrRoot ?? "skills/llm-anr");
  if (config.recordOptions?.file) config.recordOptions.file = path.resolve(base, config.recordOptions.file);
  config.sourceRoot = directory(config.sourceRoot ? path.resolve(base, config.sourceRoot) : defaultSourceRoot());
  config.limits = { maxFileBytes: 1024 ** 3, maxTotalBytes: 4 * 1024 ** 3, timeoutMs: 300_000, ...config.limits };
  for (const [name, number] of Object.entries(config.limits)) requireValue(Number.isSafeInteger(number) && number > 0, `limits.${name} 必须为正整数`);
  for (const [role, skill] of Object.entries(config.skills)) {
    requireValue(skill && typeof skill === "object", `Skill ${role} 配置无效`);
    if (skill.instructions) {
      requireValue(Array.isArray(skill.instructions), "instructions 必须为路径数组");
      skill.instructions = skill.instructions.map(file => {
        const absolute = path.resolve(base, file);
        requireValue(fs.statSync(absolute).isFile() && fs.statSync(absolute).size < 256 * 1024, "补充指令文件无效");
        return absolute;
      });
    }
    if (skill.path) {
      skill.path = path.resolve(base, skill.path);
      const stat = fs.lstatSync(skill.path);
      requireValue(stat.isFile() && !stat.isSymbolicLink() && stat.size < 256 * 1024, `Skill ${role} 指令文件无效`);
      directory(path.dirname(skill.path));
    }
    requireValue(skill.command || skill.path, `Skill ${role} 需要 path 或 command`);
    if (["download", "mapping", "decode", "transition", "commit", "record", "comment"].includes(role)) requireValue(skill.command, `${role} 必须使用真实 command 适配器，不能仅由模型声明执行成功`);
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
  const anrAvailable = Boolean(config.anrRoot && fs.existsSync(path.join(config.anrRoot, "scripts/anr_to_ai.py")));
  const nodeSupported = Number(process.versions.node.split(".")[0]) > 22 || (Number(process.versions.node.split(".")[0]) === 22 && Number(process.versions.node.split(".")[1]) >= 5);
  return {
    ready: missing.length === 0 && Boolean(config.sourceRoot) && config.verification.length > 0 && nodeSupported,
    runtime: { node: process.versions.node, nodeSupported, pythonCommand: config.pythonCommand },
    fullAutomationReady: missing.length === 0 && Boolean(config.sourceRoot) && config.verification.length > 0 && nodeSupported && anrAvailable && Boolean(config.skills.anr?.command) && Boolean(config.proguard?.manifest),
    scope: "静态配置检查；不证明认证、命令可执行、条件 Skill 或真实端到端已验收",
    missingSkills: missing,
    conditionalSkills: ["mapping", "decode", "crash", "anr", "general", "video", "commit", "record", "comment", "transition"].map(role => ({ role, configured: Boolean(config.skills[role]) })),
    sourceConfigured: Boolean(config.sourceRoot),
    sourceRoot: config.sourceRoot,
    jiraCredentials: (({ username, password }) => ({ file: path.join(config.sourceRoot, "local.properties"), username: Boolean(username), password: Boolean(password) }))(readSigningCredentials(config.sourceRoot)),
    verificationCommands: config.verification.length,
    downloadRoot: config.downloadRoot,
    anrDependency: { root: config.anrRoot, available: anrAvailable, integration: "需要已核验的固定版本 llm-anr 和真实 JSON 适配器；缺失时不得冒充调用" },
    authentication: "Jira 账号密码读取项目根目录 local.properties 的 remote.sign.username / remote.sign.password，只传给 download/comment/transition 适配器；doctor 只报告是否存在，不输出值、不发起网络或模型调用",
    trustBoundary: "Skill 命令为可信本地代码；CLI 工具白名单和 worktree 都不是 OS sandbox",
  };
}
