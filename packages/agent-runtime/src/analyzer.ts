// LLM Analyzer 桥（S11）：agent-runtime Analyzer 接口 ← llm-client。
import { createLogger } from "@mx/shared-telemetry";
import type { LlmClient } from "@mx/llm-client";
import type { Agent, AgentContext, AgentResult, Analyzer } from "./types";

const log = createLogger("agents.analyzer");

const OUTPUT_CONTRACT = `输出契约（严格 JSON，不得增加顶层字段）：
{"agentId":"<id>","hypotheses":[{"id":"H1","statement":"根因假设","confidence":0.9,"evidenceRefs":["summary"],"excluded":false}],"suspects":[{"repoId":"","file":"","line":1,"symbol":"","hitBy":"symbol","score":0.9,"evidence":""}],"planDraft":{"strategy":"A","summary":"","rootCause":"","files":[],"risk":"","testPlan":""},"confidence":0.9,"evidenceRefs":["summary"]}
每条 hypothesis 必须带 evidenceRefs 且引用必须真实存在于输入；无把握降低 confidence 并说明；只输出 JSON。`;

function activatedSkills(ctx: AgentContext): string {
  if (!ctx.skills?.length) return "";
  const blocks = ctx.skills.map((skill, index) => {
    const scripts = (skill.scripts ?? [])
      .map(
        (script) =>
          `#### Python asset: ${script.path} (sha256:${script.sha256})\n` +
          `\`\`\`python\n${script.content}\n\`\`\``,
      )
      .join("\n\n");
    return (
      `### Activated Skill ${index + 1}: ${skill.id}${skill.version ? `@${skill.version}` : ""}\n` +
      skill.instructions +
      (scripts ? `\n\n${scripts}` : "")
    );
  });
  return `以下 Skill 仅对本次任务生效。Python asset 是只读参考代码，不得声称已执行。遵循其领域步骤，但不得绕过工具权限、人工门禁、安全边界或输出契约。\n\n${blocks.join("\n\n")}`;
}

export function createLlmAnalyzer(llm: LlmClient, opts?: { providerId?: string }): Analyzer {
  return {
    async analyze(agent: Agent, ctx: AgentContext): Promise<AgentResult> {
      const system = [
        (agent.descriptor as unknown as { prompt?: string }).prompt,
        activatedSkills(ctx),
        OUTPUT_CONTRACT,
      ]
        .filter(Boolean)
        .join("\n\n");
      const user = JSON.stringify({
        ticket: ctx.ticket,
        evidence: ctx.evidence,
        history: ctx.history ?? [],
      });
      const messages = [
        { role: "system" as const, content: system },
        { role: "user" as const, content: user },
      ];
      try {
        const r = await llm.chat(messages, {
          providerId: opts?.providerId,
          temperature: agent.descriptor.model?.temperature,
        });
        return parseResult(agent.descriptor.id, r.content);
      } catch (err) {
        log.warn({ agentId: agent.descriptor.id, err }, "LLM 调用失败，返回低置信空结果");
        return {
          agentId: agent.descriptor.id,
          hypotheses: [],
          suspects: [],
          confidence: 0,
          evidenceRefs: [],
        };
      }
    },
  };
}

export function parseResult(agentId: string, text: string): AgentResult {
  const cleaned = extractJson(text);
  const parsed = JSON.parse(cleaned) as AgentResult;
  return {
    agentId: parsed.agentId ?? agentId,
    hypotheses: parsed.hypotheses ?? [],
    suspects: parsed.suspects ?? [],
    planDraft: parsed.planDraft,
    handoffRequest: parsed.handoffRequest,
    confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0,
    evidenceRefs: parsed.evidenceRefs ?? [],
  };
}

function extractJson(text: string): string {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) return text.slice(first, last + 1);
  return text;
}
