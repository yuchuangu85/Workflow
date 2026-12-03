import * as fs from "fs";
import * as path from "path";
import { SkillRootStore } from "@jira/core-config";

export const BUILTIN_APPLICATION_SKILL_ROOT_ID = "builtin-application-skills";
export const JIRA_LOG_DOWNLOADER_SKILL_NAME = "jira-log-downloader";
export const OFFLINE_REPORT_SKILL_NAME = "offline-report";

/** Both layouts are installed resources, never a checkout or another agent's home. */
export function builtinApplicationSkillResourcesDirectory(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const developmentElectron = (process as NodeJS.Process & { defaultApp?: boolean }).defaultApp === true;
  return typeof resourcesPath === "string" && !developmentElectron
    ? path.join(resourcesPath, "builtin-skills")
    : path.join(__dirname, "..", "resources", "builtin-skills");
}

export const JIRA_LOG_DOWNLOADER_SKILL_MD = `---
name: jira-log-downloader
description: >
  下载 Jira 工单的附件与日志链接。用户提供 defect ID 并要求下载 log、附件、
  crash 日志或 mapping 文件时使用。
---

# Jira Log Downloader

通过 Workflow 宿主调用随应用打包的 jira-agent/skills/jira-log-downloader 受控 JSON 入口下载日志。

## 使用步骤

1. 确认用户已提供 defect ID；缺失时向用户询问。
2. 调用 \`download_jira_logs\`，传入当前 Skill 的 \`activationId\` 和 \`defectId\`。
3. 仅预览附件清单时设置 \`listOnly: true\`，预览不会开始下载。
4. 用户明确允许超过 1 GB 的附件时设置 \`allowLargeFiles: true\`；宿主硬限额仍然有效。
5. 受控入口保留原始附件，不设置自动解压参数。

## 宿主边界

- 唯一下载实现是 jira-agent 的 jira-log-downloader Python Skill，使用 jira-agent.skill.v1 JSON 协议。
- Jira 地址和 Vault 凭证由宿主读取最新设置并仅经子进程环境传入，不经命令行或模型传入。
- 输出目录由宿主控制；Skill 不能指定任意地址、路径、Token 或命令。
- 不回退 TypeScript 原生下载器、通用 URL 下载或位置参数 CLI。
- 同源 HTTPS 日志和视频附件按精确清单及字节限额下载，保留原始附件、不自动解压。
- 外链、T盘分享及其他不支持来源明确报告未完成，不冒充已下载，不执行替代下载。
- 文件级状态、保存路径和未完成条目由宿主核验后展示；退出码为 0 不代表全部下载成功。

`;

export interface BuiltinApplicationSkillsResult {
  rootDirectory: string;
  skillDirectory: string;
  skillFile: string;
  skillUpdated: boolean;
  rootAdded: boolean;
}

function ensureDirectory(directory: string): void {
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Builtin Skill destination must be a regular directory");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    ensureDirectory(path.dirname(directory));
    fs.mkdirSync(directory, { mode: 0o700 });
  }
}

function writeFileIfChanged(file: string, content: string | Buffer): boolean {
  ensureDirectory(path.dirname(file));
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error("Builtin Skill destination must be a regular file");
    if (fs.readFileSync(file).equals(Buffer.from(content))) return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // rename 已完成或临时文件已不存在；清理失败不能覆盖主写入结果。
    }
  }
  return true;
}

function materializeBundledSkills(source: string, destination: string): boolean {
  const stat = fs.lstatSync(source);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Builtin Skill resources must be a regular directory");
  ensureDirectory(destination);
  let updated = false;
  for (const item of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, item.name);
    const to = path.join(destination, item.name);
    const entry = fs.lstatSync(from);
    if (entry.isSymbolicLink())
      throw new Error("Builtin Skill resources must not contain symlinks");
    if (entry.isDirectory()) {
      updated = materializeBundledSkills(from, to) || updated;
    } else if (entry.isFile()) {
      updated = writeFileIfChanged(to, fs.readFileSync(from)) || updated;
    } else {
      throw new Error("Builtin Skill resources must contain only files and directories");
    }
  }
  return updated;
}

/**
 * Materializes host-owned Application Skills and advertises their root once.
 * Existing root settings are user-owned: disabled state, path, priority, and
 * trust/runtime edits are deliberately preserved.
 */
export function ensureBuiltinApplicationSkills(
  applicationHome: string,
  configFile: string,
  resourceDirectory = builtinApplicationSkillResourcesDirectory(),
): BuiltinApplicationSkillsResult {
  const rootDirectory = path.join(applicationHome, "application-skills");
  const skillDirectory = path.join(rootDirectory, JIRA_LOG_DOWNLOADER_SKILL_NAME);
  const skillFile = path.join(skillDirectory, "SKILL.md");
  let skillUpdated = writeFileIfChanged(skillFile, JIRA_LOG_DOWNLOADER_SKILL_MD);
  skillUpdated = materializeBundledSkills(resourceDirectory, rootDirectory) || skillUpdated;

  const store = new SkillRootStore(configFile);
  const existing = store.list().find((root) => root.id === BUILTIN_APPLICATION_SKILL_ROOT_ID);
  if (!existing) {
    store.save({
      id: BUILTIN_APPLICATION_SKILL_ROOT_ID,
      path: rootDirectory,
      scope: "user",
      enabled: true,
      priority: -100,
      trustLevel: "read-only",
      runtime: { backend: "trusted-local" },
    });
  }

  return {
    rootDirectory,
    skillDirectory,
    skillFile,
    skillUpdated,
    rootAdded: existing === undefined,
  };
}
