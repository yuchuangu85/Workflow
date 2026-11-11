#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execute, repairRun, transition } from "../src/workflow.mjs";
import { commitRun } from "../src/actions.mjs";
import { loadConfig, doctor } from "../src/config.mjs";
import { readJson, writeJson } from "../src/io.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const usage = `用法：
  node bin/jira-agent.mjs init [--config <file>]
  node bin/jira-agent.mjs doctor [--config <file>]
  node bin/jira-agent.mjs run <JIRA-KEY> [--config <file>]
  node bin/jira-agent.mjs repair <runDir> --confirm [--config <file>]
  node bin/jira-agent.mjs commit <runDir> --confirm [--config <file>]
  node bin/jira-agent.mjs transition <runDir> --confirm [--config <file>]
  node bin/jira-agent.mjs status <runDir>

无 Electron 依赖；阶段之间需要人工确认。`;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function confirmed(args) { return args.includes("--confirm"); }

function configFile(args) {
  return path.resolve(option(args, "--config") ?? path.join(root, "config.json"));
}

function nextFor(state) {
  if (state.status === "analyzed") return `repair ${state.runDir} --confirm`;
  if (state.status === "verified_local") return `commit ${state.runDir} --confirm`;
  if (state.status === "completed_local") return `transition ${state.runDir} --confirm`;
  return undefined;
}

function publicState(state) {
  const result = { ...state, next: nextFor(state), report: path.join(state.runDir, "report.md") };
  if (state.repair) result.patch = path.join(state.runDir, "fix.patch");
  return result;
}

function print(value) { process.stdout.write(JSON.stringify(value, null, 2) + "\n"); }

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(usage + "\n");
    return;
  }
  if (command === "init") {
    const file = configFile(args);
    if (!fs.existsSync(file)) fs.copyFileSync(path.join(root, "config.example.json"), file, fs.constants.COPYFILE_EXCL);
    print({ config: file, initialized: true });
    return;
  }
  if (command === "status") {
    const runDir = path.resolve(args[1] ?? "");
    const state = readJson(path.join(runDir, "state.json"));
    print(publicState(state));
    return;
  }
  const config = loadConfig(configFile(args));
  if (command === "doctor") {
    print(doctor(config));
    return;
  }
  let state;
  if (command === "run") state = await execute(config, args[1]);
  else if (command === "repair") state = await repairRun(config, args[1], { confirmed: confirmed(args) });
  else if (command === "commit") state = await commitRun(config, args[1], { confirmed: confirmed(args) });
  else if (command === "transition") state = await transition(config, args[1], { confirmed: confirmed(args) });
  else throw new Error(`未知命令：${command}\n${usage}`);
  print(publicState(state));
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
