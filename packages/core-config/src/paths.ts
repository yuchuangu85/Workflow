// 工作区目录布局（主设计 §16 + 日志分册 §7）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export function agentHome(): string {
  return process.env.MX_AGENT_HOME ?? path.join(os.homedir(), ".mx-jira-agent");
}

export interface WorkspacePaths {
  root: string;
  repos: string;
  workspaces: string;
  logs: string;
  reports: string;
  skills: string;
  agents: string;
  backups: string;
  vaultDir: string;
  userConfigFile: string;
}

export function workspacePaths(root: string = agentHome()): WorkspacePaths {
  return {
    root,
    repos: path.join(root, "repos"),
    workspaces: path.join(root, "workspaces"),
    logs: path.join(root, "logs"),
    reports: path.join(root, "reports"),
    skills: path.join(root, "skills"),
    agents: path.join(root, "agents"),
    backups: path.join(root, "backups"),
    vaultDir: path.join(root, "vault"),
    userConfigFile: path.join(root, "config.json"),
  };
}

export function ensureWorkspace(paths: WorkspacePaths): void {
  for (const dir of [
    paths.root,
    paths.repos,
    paths.workspaces,
    paths.logs,
    paths.reports,
    paths.skills,
    paths.agents,
    paths.backups,
    paths.vaultDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function defaultDownloadRoot(): string {
  return path.join(os.homedir(), "Downloads");
}
