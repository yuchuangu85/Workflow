// 冒烟自检与产出校验（Agent 分册 §4.3/§9）：AgentResult 结构 + evidenceRefs 真实性。
import type { AgentContext, AgentResult } from "./types";

export interface ResultIssue {
  path: string;
  message: string;
}

export interface ResultValidationContext {
  ticket?: { key?: string };
  evidence?: AgentContext["evidence"];
  skills?: Array<{ id?: string }>;
}

export function validateResult(
  result: unknown,
  ctx: ResultValidationContext,
  expectedAgentId?: string,
): ResultIssue[] {
  const issues = validateResultShape(result, expectedAgentId);
  if (!isRecord(result)) return issues;

  const knownRefs = collectRefs(ctx);
  validateRefs(result.evidenceRefs, "/evidenceRefs", knownRefs, issues);
  if (Array.isArray(result.hypotheses)) {
    result.hypotheses.forEach((hypothesis, index) => {
      if (isRecord(hypothesis)) {
        validateRefs(
          hypothesis.evidenceRefs,
          `/hypotheses/${index}/evidenceRefs`,
          knownRefs,
          issues,
        );
      }
    });
  }
  return issues;
}

export function validateResultShape(result: unknown, expectedAgentId?: string): ResultIssue[] {
  const issues: ResultIssue[] = [];
  if (!isRecord(result)) {
    issues.push({ path: "/", message: "结果必须是对象" });
    return issues;
  }

  const allowedFields = new Set([
    "agentId",
    "runtime",
    "hypotheses",
    "suspects",
    "planDraft",
    "handoffRequest",
    "confidence",
    "evidenceRefs",
  ]);
  for (const field of Object.keys(result)) {
    if (!allowedFields.has(field)) {
      issues.push({ path: `/${field}`, message: "未知顶层字段" });
    }
  }

  if (typeof result.agentId !== "string" || !result.agentId.trim()) {
    issues.push({ path: "/agentId", message: "缺少 agentId" });
  } else if (expectedAgentId !== undefined && result.agentId !== expectedAgentId) {
    issues.push({ path: "/agentId", message: `agentId 不匹配，期望 ${expectedAgentId}` });
  }
  validateConfidence(result.confidence, "/confidence", issues);
  validateArray(result.hypotheses, "/hypotheses", issues, validateHypothesis);
  validateArray(result.suspects, "/suspects", issues, validateSuspect);
  validateStringArray(result.evidenceRefs, "/evidenceRefs", issues);

  if (result.runtime !== undefined) validateRuntime(result.runtime, issues);
  if (result.planDraft !== undefined) validatePlan(result.planDraft, issues);
  if (result.handoffRequest !== undefined) validateHandoff(result.handoffRequest, issues);
  return issues;
}

function validateHypothesis(value: unknown, path: string, issues: ResultIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path, message: "hypothesis 必须是对象" });
    return;
  }
  validateNonEmptyString(value.id, `${path}/id`, issues);
  validateNonEmptyString(value.statement, `${path}/statement`, issues);
  validateConfidence(value.confidence, `${path}/confidence`, issues);
  validateStringArray(value.evidenceRefs, `${path}/evidenceRefs`, issues);
  if (typeof value.excluded !== "boolean") {
    issues.push({ path: `${path}/excluded`, message: "excluded 必须是 boolean" });
  }
}

function validateSuspect(value: unknown, path: string, issues: ResultIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path, message: "suspect 必须是对象" });
    return;
  }
  validateNonEmptyString(value.repoId, `${path}/repoId`, issues);
  validateNonEmptyString(value.file, `${path}/file`, issues);
  if (!Number.isInteger(value.line) || (value.line as number) < 1) {
    issues.push({ path: `${path}/line`, message: "line 必须是正整数" });
  }
  if (!new Set(["symbol", "semantic", "blame"]).has(String(value.hitBy))) {
    issues.push({ path: `${path}/hitBy`, message: "hitBy 无效" });
  }
  validateConfidence(value.score, `${path}/score`, issues);
  validateNonEmptyString(value.evidence, `${path}/evidence`, issues);
  if (value.symbol !== undefined && typeof value.symbol !== "string") {
    issues.push({ path: `${path}/symbol`, message: "symbol 必须是字符串" });
  }
}

function validateRuntime(value: unknown, issues: ResultIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path: "/runtime", message: "runtime 必须是对象" });
    return;
  }
  validateNonEmptyString(value.providerId, "/runtime/providerId", issues);
  validateNonEmptyString(value.runId, "/runtime/runId", issues);
  if (value.threadId !== undefined && typeof value.threadId !== "string") {
    issues.push({ path: "/runtime/threadId", message: "threadId 必须是字符串" });
  }
  if (!new Set(["completed", "failed", "cancelled"]).has(String(value.status))) {
    issues.push({ path: "/runtime/status", message: "runtime.status 无效" });
  }
}

function validatePlan(value: unknown, issues: ResultIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path: "/planDraft", message: "planDraft 必须是对象" });
    return;
  }
  for (const field of ["strategy", "summary", "rootCause", "risk", "testPlan"] as const) {
    validateNonEmptyString(value[field], `/planDraft/${field}`, issues);
  }
  validateStringArray(value.files, "/planDraft/files", issues);
  if (value.patch !== undefined && typeof value.patch !== "string") {
    issues.push({ path: "/planDraft/patch", message: "patch 必须是字符串" });
  }
}

function validateHandoff(value: unknown, issues: ResultIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path: "/handoffRequest", message: "handoffRequest 必须是对象" });
    return;
  }
  validateNonEmptyString(value.toAgentId, "/handoffRequest/toAgentId", issues);
  validateNonEmptyString(value.reason, "/handoffRequest/reason", issues);
  if (!("payload" in value)) {
    issues.push({ path: "/handoffRequest/payload", message: "缺少 payload" });
  }
}

function validateArray(
  value: unknown,
  path: string,
  issues: ResultIssue[],
  validateItem: (item: unknown, itemPath: string, itemIssues: ResultIssue[]) => void,
): void {
  if (!Array.isArray(value)) {
    issues.push({ path, message: `${path.slice(1)} 必须是数组` });
    return;
  }
  value.forEach((item, index) => validateItem(item, `${path}/${index}`, issues));
}

function validateStringArray(value: unknown, path: string, issues: ResultIssue[]): void {
  validateArray(value, path, issues, (item, itemPath, itemIssues) => {
    validateNonEmptyString(item, itemPath, itemIssues);
  });
}

function validateConfidence(value: unknown, path: string, issues: ResultIssue[]): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    issues.push({ path, message: "数值需在 0~1 且为有限值" });
  }
}

function validateNonEmptyString(value: unknown, path: string, issues: ResultIssue[]): void {
  if (typeof value !== "string" || !value.trim()) {
    issues.push({ path, message: "必须是非空字符串" });
  }
}

function validateRefs(
  value: unknown,
  path: string,
  knownRefs: Set<string>,
  issues: ResultIssue[],
): void {
  if (!Array.isArray(value)) return;
  value.forEach((ref, index) => {
    if (typeof ref === "string" && ref.trim() && !knownRefs.has(ref)) {
      issues.push({ path: `${path}/${index}`, message: `不存在的证据引用: ${ref}` });
    }
  });
}

function collectRefs(ctx: ResultValidationContext): Set<string> {
  const refs = new Set<string>();
  if (ctx.ticket?.key) refs.add(`ticket:${ctx.ticket.key}`);
  const evidence = ctx.evidence;
  if (evidence?.summary !== undefined) refs.add("summary");
  for (const key of ["exceptionType", "keywords", "errorCodes", "source"] as const) {
    for (const value of evidence?.[key] ?? []) refs.add(`${key}:${value}`);
  }
  for (const frame of evidence?.stackFrames ?? []) refs.add(`frame:${frame}`);
  for (const ref of evidence?.refs ?? []) refs.add(ref);
  for (const skill of ctx.skills ?? []) {
    if (skill.id) refs.add(`skill:${skill.id}`);
  }
  return refs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function smokeAgent(
  agentId: string,
  analyze: (ctx: AgentContext) => Promise<AgentResult>,
  ctx: AgentContext,
): Promise<ResultIssue[]> {
  return analyze(ctx).then((result) => validateResult(result, ctx, agentId));
}
