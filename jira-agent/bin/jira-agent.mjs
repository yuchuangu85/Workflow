#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { doctor, loadConfig } from "../src/config.mjs";
import { readJson, requireValue } from "../src/io.mjs";
import { execute, transition } from "../src/workflow.mjs";

const agentRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const help = `独立 Jira 修复 Agent（Node >=22.5，无 Electron 依赖）

node jira-agent/bin/jira-agent.mjs init
node jira-agent/bin/jira-agent.mjs doctor [--config <file>]
node jira-agent/bin/jira-agent.mjs run <JIRA-123> [--analyze-only] [--config <file>]
node jira-agent/bin/jira-agent.mjs status <run-directory>
node jira-agent/bin/jira-agent.mjs transition <run-directory> --confirm [--config <file>]

原始附件: jira-agent/download/<JIRA-123>/<run-id>/raw/
分析/复现/补丁/验证: 同次运行目录内 state.json、report.md、fix.patch
每次 run 都新建证据目录；不会自动重放失败或未知走单操作。
默认不 commit、不 push、不修改 Jira。transition 只在显式确认后调用配置的真实走单 Skill。
`;

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || ["help", "--help", "-h"].includes(args[0])) { console.log(help); return; }
  const command = args.shift();
  let configFile = path.join(agentRoot, "config.json");
  let confirmed = false;
  let analyzeOnly = false;
  const positional = [];
  const flags = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    requireValue(!flags.has(arg), `重复参数 ${arg}`);
    flags.add(arg);
    if (arg === "--config") { requireValue(args[i + 1] && !args[i + 1].startsWith("--"), "--config 缺少路径"); configFile = path.resolve(args[++i]); }
    else if (arg === "--confirm" && command === "transition") confirmed = true;
    else if (arg === "--analyze-only" && command === "run") analyzeOnly = true;
    else throw new Error(`未知参数 ${arg}`);
  }
  if (command === "init") {
    requireValue(!positional.length, "init 不接受位置参数");
    fs.copyFileSync(path.join(agentRoot, "config.example.json"), configFile, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(configFile, 0o600);
    console.log(`已创建 ${configFile}。请配置源码目录与实际 Skill，设置 Jira 环境变量后执行 doctor。`);
    return;
  }
  if (command === "status") {
    requireValue(positional.length === 1, "status 需要一个运行目录");
    const state = readJson(path.join(path.resolve(positional[0]), "state.json"));
    console.log(JSON.stringify({ ticketKey: state.ticketKey, status: state.status, stage: state.stage, runDir: state.runDir, error: state.error, transition: state.transition, verification: state.verification }, null, 2));
    return;
  }
  requireValue(["doctor", "run", "transition"].includes(command), `未知命令 ${command}`);
  const config = loadConfig(configFile);
  if (command === "doctor") {
    requireValue(!positional.length, "doctor 不接受位置参数");
    console.log(JSON.stringify(doctor(config), null, 2));
    return;
  }
  requireValue(positional.length === 1, `${command} 需要单个 Jira 单号/运行目录`);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const result = command === "run"
      ? await execute(config, positional[0], { repair: !analyzeOnly, signal: controller.signal })
      : await transition(config, positional[0], { confirmed, signal: controller.signal });
    console.log(JSON.stringify(command === "run" ? { ticketKey: result.ticketKey, status: result.status, runDir: result.runDir, report: path.join(result.runDir, "report.md"), worktree: result.source?.worktree } : result, null, 2));
  } finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
