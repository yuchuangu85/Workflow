// 三种扩展方式（Agent 分册 §4.2）：builtin / declarative（manifest+prompt）/ plugin（ESM）。
import * as fs from "fs";
import * as path from "path";
import { createLogger } from "@jira/shared-telemetry";
import { createIsolatedPluginAgent } from "./isolated-plugin-runtime";
import type { LoadPluginFileOptions } from "./isolated-plugin-protocol";
export type {
  LoadPluginFileOptions,
  PluginHostExecutionPolicy,
  PluginToolBroker,
} from "./isolated-plugin-protocol";
import type {
  Agent,
  AgentContext,
  AgentDescriptor,
  AgentResult,
  Analyzer,
  MatchRule,
} from "./types";

const log = createLogger("agents.loader");

export interface DeclarativeManifest {
  agentManifest: 1;
  id: string;
  name: string;
  version: string;
  category: string[];
  description: string;
  match?: MatchRule;
  tools?: AgentDescriptor["tools"];
  parallelizable?: boolean;
  handoff?: { accepts: string[]; emits: string[] };
  prompt: string;
  model?: AgentDescriptor["model"];
  runtime?: AgentDescriptor["runtime"];
}

// 方式 A：内置实现（编译期注册）。
export function registerBuiltin(agents: Agent[], register: (a: Agent) => void): void {
  for (const a of agents) register(a);
}

// 方式 C：声明式（纯 manifest + prompt），analyze 委托 Analyzer 执行器（S10 LLM）。
export function loadDeclarative(manifest: DeclarativeManifest, analyzer: Analyzer): Agent {
  const descriptor: AgentDescriptor = {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    category: manifest.category,
    description: manifest.description,
    match: manifest.match ?? {},
    tools: manifest.tools,
    model: manifest.model,
    parallelizable: manifest.parallelizable ?? true,
    handoff: manifest.handoff ?? { accepts: [], emits: [] },
    manifestVersion: manifest.agentManifest,
    runtime: manifest.runtime,
    prompt: manifest.prompt,
  };
  return {
    descriptor,
    analyze: (ctx: AgentContext, options): Promise<AgentResult> =>
      analyzer.analyze(
        { descriptor, analyze: () => Promise.reject(new Error("unused")) },
        ctx,
        options,
      ),
  };
}

export function loadDeclarativeFile(file: string, analyzer: Analyzer): Agent {
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as DeclarativeManifest;
  if (manifest.agentManifest !== 1) throw new Error("manifest 版本不支持: " + file);
  if (!manifest.id || !manifest.prompt) throw new Error("manifest 缺 id/prompt: " + file);
  return loadDeclarative(manifest, analyzer);
}

export function loadDeclarativeDir(dir: string, analyzer: Analyzer): Agent[] {
  if (!fs.existsSync(dir)) return [];
  const out: Agent[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const manifestFile = path.join(dir, e.name, "manifest.json");
    if (!fs.existsSync(manifestFile)) continue;
    try {
      out.push(loadDeclarativeFile(manifestFile, analyzer));
    } catch (err) {
      // 失败隔离（Agent 分册 §4.3）：单个 manifest 失败不影响其余。
      log.warn({ dir: e.name, err }, "declarative agent 加载失败（隔离）");
    }
  }
  return out;
}

// 方式 B：代码插件。仅供 trusted host 显式调用；导入与执行始终发生在 fail-closed OS 沙箱子进程。
export async function loadPluginFile(file: string, options: LoadPluginFileOptions): Promise<Agent> {
  return createIsolatedPluginAgent(file, options);
}
