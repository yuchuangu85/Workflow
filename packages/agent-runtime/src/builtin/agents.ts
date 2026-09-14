// 内置 7 Agent 注册（P2-10 契约落地）：descriptor + prompt + analyze 委托 Analyzer。
import type { Agent, Analyzer } from "../types";
import { BUILTIN_SPECS } from "./prompts";

export function createBuiltinAgents(analyzer: Analyzer): Agent[] {
  return BUILTIN_SPECS.map((spec) => {
    const descriptor = {
      ...spec.descriptor,
      manifestVersion: 1,
      tools: {
        ...spec.descriptor.tools,
        allow: [
          ...(spec.descriptor.tools?.allow ?? []),
          "list_skills",
          "load_skill",
          "read_skill_resource",
          "run_skill_script",
        ],
      },
    };
    const agent: Agent = {
      descriptor,
      analyze: (ctx, options) => analyzer.analyze(agent, ctx, options),
    };
    // prompt 挂在 descriptor 扩展字段（analyzer 读取）。
    (descriptor as unknown as { prompt: string }).prompt = spec.prompt;
    return agent;
  });
}

export const BUILTIN_IDS = BUILTIN_SPECS.map((s) => s.descriptor.id);
