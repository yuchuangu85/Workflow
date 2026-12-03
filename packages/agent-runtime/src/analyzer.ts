// LLM Analyzer 桥（S11）：agent-runtime Analyzer 接口 ← llm-client。
import type { LlmClient } from "@jira/llm-client";
import type { Agent, AgentContext, AgentExecutionOptions, AgentResult, Analyzer } from "./types";
import { validateResult, validateResultShape } from "./validate";

/**
 * Host-owned structured-output schema for runtime Agents. Keep this in sync with
 * validateResultShape: the provider must be constrained before its response reaches
 * the strict parser, while runtime provenance remains host-injected.
 */
export const AGENT_RESULT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["agentId", "hypotheses", "suspects", "confidence", "evidenceRefs"],
  properties: {
    agentId: { type: "string", minLength: 1 },
    hypotheses: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "statement", "confidence", "evidenceRefs", "excluded"],
        properties: {
          id: { type: "string", minLength: 1 },
          statement: { type: "string", minLength: 1 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          evidenceRefs: { type: "array", items: { type: "string", minLength: 1 } },
          excluded: { type: "boolean" },
        },
      },
    },
    suspects: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["repoId", "file", "line", "hitBy", "score", "evidence"],
        properties: {
          repoId: { type: "string", minLength: 1 },
          file: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          symbol: { type: "string" },
          hitBy: { type: "string", enum: ["symbol", "semantic", "blame"] },
          score: { type: "number", minimum: 0, maximum: 1 },
          evidence: { type: "string", minLength: 1 },
        },
      },
    },
    planDraft: {
      type: "object",
      additionalProperties: false,
      required: ["strategy", "summary", "rootCause", "files", "risk", "testPlan"],
      properties: {
        strategy: { type: "string", minLength: 1 },
        summary: { type: "string", minLength: 1 },
        rootCause: { type: "string", minLength: 1 },
        files: { type: "array", items: { type: "string", minLength: 1 } },
        risk: { type: "string", minLength: 1 },
        testPlan: { type: "string", minLength: 1 },
        patch: { type: "string" },
      },
    },
    handoffRequest: {
      type: "object",
      additionalProperties: false,
      required: ["toAgentId", "reason", "payload"],
      properties: {
        toAgentId: { type: "string", minLength: 1 },
        reason: { type: "string", minLength: 1 },
        payload: {},
      },
    },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    evidenceRefs: { type: "array", items: { type: "string", minLength: 1 } },
  },
} as const;

const OUTPUT_CONTRACT = `输出契约（严格 JSON，不得增加顶层字段）：
{"agentId":"<id>","hypotheses":[{"id":"H1","statement":"根因假设","confidence":0.9,"evidenceRefs":["summary"],"excluded":false}],"suspects":[{"repoId":"","file":"","line":1,"symbol":"","hitBy":"symbol","score":0.9,"evidence":""}],"planDraft":{"strategy":"A","summary":"","rootCause":"","files":[],"risk":"","testPlan":"","patch":"<unified diff>"},"confidence":0.9,"evidenceRefs":["summary"]}
分析或 handoff 可以返回空 suspects 并省略 planDraft；repair 输出由更严格边界校验。所有数组字段仍必须显式提供。
每条 hypothesis 必须带 evidenceRefs 且引用必须真实存在于输入；可用引用仅包括 ticket:<key>、宿主 evidence 引用以及 skill:<activated-skill-id>。tools.sourceRepository 是宿主冻结快照；suspect.repoId 必须使用其 id，file 必须是该仓库内相对路径。无把握降低 confidence 并说明；只输出 JSON。`;

function activatedSkills(ctx: AgentContext): string {
  if (!ctx.skills?.length) return "";
  const blocks = ctx.skills.map(
    (skill, index) =>
      `### Activated Skill ${index + 1}: ${skill.id}${skill.version ? `@${skill.version}` : ""}\n` +
      skill.instructions,
  );
  return `以下 Skill 仅对本次任务生效。Skill 正文仅提供领域步骤；资源只能通过宿主授权的快照工具读取，脚本执行只能以成功的 Tool Call 为准。不得绕过工具权限、人工门禁、安全边界或输出契约。\n\n${blocks.join("\n\n")}`;
}

export function createLlmAnalyzer(llm: LlmClient, opts?: { providerId?: string }): Analyzer {
  return {
    async analyze(
      agent: Agent,
      ctx: AgentContext,
      options?: AgentExecutionOptions,
    ): Promise<AgentResult> {
      throwIfAborted(options?.signal);
      const system = [agent.descriptor.prompt, activatedSkills(ctx), OUTPUT_CONTRACT]
        .filter(Boolean)
        .join("\n\n");
      const user = JSON.stringify({
        ticket: ctx.ticket,
        evidence: ctx.evidence,
        history: ctx.history ?? [],
        tools: ctx.tools,
      });
      const messages = [
        { role: "system" as const, content: system },
        { role: "user" as const, content: user },
      ];
      const providerId = agent.descriptor.model?.provider ?? opts?.providerId;
      if (providerId !== undefined && !llm.listProviders().includes(providerId)) {
        throw new Error(`Agent LLM provider 未配置: ${providerId}`);
      }
      const response = await llm.chat(messages, {
        providerId,
        temperature: agent.descriptor.model?.temperature,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      throwIfAborted(options?.signal);
      const result = parseResult(agent.descriptor.id, response.content);
      const issues = validateResult(result, ctx, agent.descriptor.id);
      if (issues.length > 0) {
        throw new Error(
          `AgentResult 校验失败: ${issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`,
        );
      }
      return result;
    },
  };
}

export function parseResult(expectedAgentId: string, text: string): AgentResult {
  const parsed: unknown = JSON.parse(extractJson(text));
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Object.prototype.hasOwnProperty.call(parsed, "runtime")
  ) {
    throw new Error("AgentResult 解析失败: runtime receipt 只能由宿主注入");
  }
  const issues = validateResultShape(parsed, expectedAgentId);
  if (issues.length > 0) {
    throw new Error(
      `AgentResult 解析失败: ${issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`,
    );
  }
  return parsed as AgentResult;
}

function extractJson(text: string): string {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) return text.slice(first, last + 1);
  return text;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}
