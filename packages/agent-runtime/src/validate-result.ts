import { TypedError } from "@jira/shared-ipc";
import type { AgentContext, AgentResult, EvidenceBundle } from "./types";
import { validateResult } from "./validate";

export interface AgentResultValidationContext {
  repositoryId: string;
  evidence: EvidenceBundle;
  ticket?: Pick<AgentContext["ticket"], "key">;
  skills?: Array<Pick<NonNullable<AgentContext["skills"]>[number], "id">>;
  expectedAgentId?: string;
}

function fail(message: string): never {
  throw new TypedError("E_VALIDATION", `AgentResult 校验失败: ${message}`);
}

/** Strict boundary used by the repair pipeline; malformed or unverifiable output blocks the task. */
export function validateAgentResult(
  value: unknown,
  context: AgentResultValidationContext,
): AgentResult {
  const baseIssues = validateResult(value, context, context.expectedAgentId);
  if (baseIssues.length > 0) fail(`${baseIssues[0].path}: ${baseIssues[0].message}`);
  const result = value as AgentResult;

  if (result.evidenceRefs.length === 0) fail("顶层 evidenceRefs 不能为空");
  if (result.hypotheses.length === 0) fail("hypotheses 不能为空");
  for (const hypothesis of result.hypotheses) {
    if (hypothesis.evidenceRefs.length === 0) fail(`${hypothesis.id} 缺少 evidenceRefs`);
  }
  if (result.suspects.length === 0) fail("suspects 不能为空");
  for (const suspect of result.suspects) {
    if (suspect.repoId !== context.repositoryId) fail("suspect 必须属于当前源码仓库");
    if (
      suspect.file.startsWith("/") ||
      suspect.file.split("/").includes("..")
    ) {
      fail("suspect 文件路径无效");
    }
  }

  const plan = result.planDraft;
  if (!plan) fail("缺少 planDraft");
  if (plan.files.length === 0) fail("planDraft.files 不能为空");
  const suspectFiles = new Set(result.suspects.map((suspect) => suspect.file));
  for (const file of plan.files) {
    if (file.startsWith("/") || file.split("/").includes("..")) {
      fail("planDraft.files 存在越界路径");
    }
  }
  if (!plan.files.some((file) => suspectFiles.has(file))) {
    fail("方案文件范围与源码嫌疑点不一致");
  }
  if (typeof plan.patch !== "string" || !plan.patch.trim()) {
    fail("planDraft.patch 不能为空，不能使用伪 diff");
  }
  return result;
}
