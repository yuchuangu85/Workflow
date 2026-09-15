import type { BudgetEvaluation, BudgetRule } from "./types";

export const DEFAULT_BUDGET_RULES = {
  attachmentBytes: maximum(
    "attachmentBytes",
    "bytes",
    100 * 1024 ** 2,
    2 * 1024 ** 3,
    "warn-before-download",
    "reject-download",
  ),
  attachmentConfirmationBytes: maximum(
    "attachmentConfirmationBytes",
    "bytes",
    500 * 1024 ** 2,
    undefined,
    "require-confirmation",
    undefined,
  ),
  extractedBytes: maximum(
    "extractedBytes",
    "bytes",
    undefined,
    2 * 1024 ** 3,
    undefined,
    "reject-and-clean-staging",
  ),
  extractedFiles: maximum(
    "extractedFiles",
    "count",
    undefined,
    10_000,
    undefined,
    "reject-and-clean-staging",
  ),
  logBytes: maximum(
    "logBytes",
    "bytes",
    200 * 1024 ** 2,
    undefined,
    "stream-and-segment",
    undefined,
  ),
  logLines: maximum("logLines", "count", 5_000_000, undefined, "sample-and-trim-window", undefined),
  repositoryFiles: maximum(
    "repositoryFiles",
    "count",
    200_000,
    1_000_000,
    "build-symbol-index-only",
    "reject-index-build",
  ),
  indexBuildMs: maximum(
    "indexBuildMs",
    "milliseconds",
    10 * 60 * 1000,
    undefined,
    "continue-in-background",
    undefined,
  ),
  indexBuildRssBytes: maximum(
    "indexBuildRssBytes",
    "bytes",
    undefined,
    1024 ** 3,
    undefined,
    "stop-index-build",
  ),
  indexDiskRatio: maximum("indexDiskRatio", "ratio", 0.3, undefined, "suggest-cleanup", undefined),
  symbolLocateMs: maximum(
    "symbolLocateMs",
    "milliseconds",
    50,
    undefined,
    "warn-latency",
    undefined,
  ),
  semanticLocateMs: maximum(
    "semanticLocateMs",
    "milliseconds",
    500,
    undefined,
    "fallback-to-symbol-search",
    undefined,
  ),
  chatInputRatio: maximum(
    "chatInputRatio",
    "ratio",
    undefined,
    0.8,
    undefined,
    "trim-context-and-audit",
  ),
  toolResultTokens: maximum(
    "toolResultTokens",
    "tokens",
    undefined,
    2_000,
    undefined,
    "truncate-with-cursor",
  ),
  taskTokens: maximum("taskTokens", "tokens", 200_000, undefined, "reallocate-or-stop", undefined),
  caseInjectionCount: maximum("caseInjectionCount", "count", undefined, 3, undefined, "cap-top-k"),
  sourceContextLines: maximum(
    "sourceContextLines",
    "count",
    undefined,
    200,
    undefined,
    "window-source-context",
  ),
  freeDiskBytes: minimum(
    "freeDiskBytes",
    "bytes",
    2 * 1024 ** 3,
    1024 ** 3,
    "warn-low-disk",
    "reject-new-task",
  ),
  workspaceBytes: maximum(
    "workspaceBytes",
    "bytes",
    10 * 1024 ** 3,
    undefined,
    "suggest-cleanup",
    undefined,
  ),
  mainProcessRssBytes: maximum(
    "mainProcessRssBytes",
    "bytes",
    512 * 1024 ** 2,
    1536 * 1024 ** 2,
    "capture-dump-and-degrade",
    "stop-analysis",
  ),
  rendererRssBytes: maximum(
    "rendererRssBytes",
    "bytes",
    512 * 1024 ** 2,
    undefined,
    "virtualize-and-degrade",
    undefined,
  ),
  attachmentBytesPerSecond: maximum(
    "attachmentBytesPerSecond",
    "bytes",
    10 * 1024 ** 2,
    undefined,
    "throttle",
    undefined,
  ),
  incrementalPages: maximum(
    "incrementalPages",
    "count",
    undefined,
    50,
    undefined,
    "continue-with-cursor",
  ),
} satisfies Record<string, BudgetRule>;

export function validateBudgetRule(rule: BudgetRule): void {
  if (rule.key.trim() === "") throw new Error("budget key must not be empty");
  if (rule.softLimit === undefined && rule.hardLimit === undefined) {
    throw new Error(`${rule.key} must define a soft or hard limit`);
  }
  for (const [name, value] of [
    ["softLimit", rule.softLimit],
    ["hardLimit", rule.hardLimit],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new Error(`${rule.key}.${name} must be a non-negative finite number`);
    }
  }
  if (rule.softLimit !== undefined && !rule.softAction) {
    throw new Error(`${rule.key}.softAction is required when softLimit is defined`);
  }
  if (rule.hardLimit !== undefined && !rule.hardAction) {
    throw new Error(`${rule.key}.hardAction is required when hardLimit is defined`);
  }
  const direction = rule.direction ?? "maximum";
  if (rule.softLimit !== undefined && rule.hardLimit !== undefined) {
    const invalid =
      direction === "maximum" ? rule.softLimit >= rule.hardLimit : rule.softLimit <= rule.hardLimit;
    if (invalid) throw new Error(`${rule.key} soft and hard limits are out of order`);
  }
  if (
    rule.consecutiveSoftLimit !== undefined &&
    (!Number.isInteger(rule.consecutiveSoftLimit) || rule.consecutiveSoftLimit < 1)
  ) {
    throw new Error(`${rule.key}.consecutiveSoftLimit must be a positive integer`);
  }
}

export function evaluateBudget(
  rule: BudgetRule,
  observed: number,
  priorConsecutiveSoftBreaches = 0,
): BudgetEvaluation {
  validateBudgetRule(rule);
  if (!Number.isFinite(observed) || observed < 0)
    throw new Error("observed must be non-negative and finite");
  if (!Number.isInteger(priorConsecutiveSoftBreaches) || priorConsecutiveSoftBreaches < 0) {
    throw new Error("priorConsecutiveSoftBreaches must be a non-negative integer");
  }
  const direction = rule.direction ?? "maximum";
  const directHardLimit =
    rule.hardLimit !== undefined && breached(direction, observed, rule.hardLimit);
  const softBreached =
    rule.softLimit !== undefined && breached(direction, observed, rule.softLimit);
  const consecutiveSoftBreaches = directHardLimit
    ? 0
    : softBreached
      ? priorConsecutiveSoftBreaches + 1
      : 0;
  const escalationLimit = rule.consecutiveSoftLimit ?? 3;
  const escalatedFromSoft =
    !directHardLimit && softBreached && consecutiveSoftBreaches >= escalationLimit;
  const level = directHardLimit || escalatedFromSoft ? "hard" : softBreached ? "soft" : "ok";
  return {
    key: rule.key,
    observed,
    level,
    ...(level === "soft" ? { action: rule.softAction } : {}),
    ...(level === "hard" ? { action: rule.hardAction ?? rule.softAction } : {}),
    directHardLimit,
    escalatedFromSoft,
    consecutiveSoftBreaches: escalatedFromSoft ? 0 : consecutiveSoftBreaches,
  };
}

function breached(direction: "maximum" | "minimum", observed: number, limit: number): boolean {
  return direction === "maximum" ? observed > limit : observed < limit;
}

function maximum(
  key: string,
  unit: BudgetRule["unit"],
  softLimit: number | undefined,
  hardLimit: number | undefined,
  softAction: string | undefined,
  hardAction: string | undefined,
): BudgetRule {
  return {
    key,
    unit,
    direction: "maximum",
    ...(softLimit === undefined ? {} : { softLimit, softAction }),
    ...(hardLimit === undefined ? {} : { hardLimit, hardAction }),
  };
}

function minimum(
  key: string,
  unit: BudgetRule["unit"],
  softLimit: number,
  hardLimit: number,
  softAction: string,
  hardAction: string,
): BudgetRule {
  return { key, unit, direction: "minimum", softLimit, hardLimit, softAction, hardAction };
}
