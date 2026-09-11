// Agent SPI（Agent 分册 §4.1 契约落地）：内核与 Agent 之间的唯一契约。
export type Category =
  "crash" | "anr" | "oom" | "network" | "perf" | "business" | "general" | string;

export interface MatchRule {
  allOf?: RuleClause[];
  anyOf?: RuleClause[];
}

export type RuleClause =
  | { field: "exceptionType"; in: string[] }
  | { field: "keyword"; in: string[] }
  | { field: "errorCode"; in: string[] }
  | { field: "stackPattern"; in: string[] }
  | { field: "source"; in: string[] };

export interface AgentRuntimeConfig {
  provider: string;
  mode?: "read-only" | "workspace-write";
}

export interface ToolPolicy {
  allow?: string[];
  deny?: string[];
  requiresApproval?: string[];
  /** Explicit Application Skill capability allow-list; absent defaults to Python only. */
  capabilities?: string[];
}

export interface AgentDescriptor {
  id: string;
  name: string;
  version: string;
  category: Category[];
  description: string;
  match: MatchRule;
  tools?: ToolPolicy;
  model?: { temperature?: number; maxTokens?: number; provider?: string };
  parallelizable: boolean;
  handoff: { accepts: string[]; emits: string[] };
  manifestVersion: number;
  /** Optional host-selected runtime; absent keeps the in-process Agent path. */
  runtime?: AgentRuntimeConfig;
  /** Prompt carried by declarative and builtin Agents. */
  prompt?: string;
}

export interface EvidenceBundle {
  exceptionType?: string[];
  keywords?: string[];
  errorCodes?: string[];
  stackFrames?: string[];
  source?: string[];
  summary?: string;
}

export interface TicketBrief {
  key: string;
  title: string;
  type?: string | null;
  description?: string | null;
  environment?: string | null;
}

export interface ReviewNote {
  at: string;
  actor: "human" | "ai";
  note: string;
}

export interface TokenBudget {
  remaining: number;
}

/** 本次 Agent 调度按需激活的只读 Skill；正文不进入审计，只记录来源与摘要。 */
export interface AgentSkillContext {
  id: string;
  name: string;
  description: string;
  version?: string;
  source: string;
  sha256: string;
  instructions: string;
}

export interface AgentContext {
  taskId: string;
  ticket: TicketBrief;
  evidence: EvidenceBundle;
  history?: ReviewNote[];
  budget?: TokenBudget;
  tools?: unknown;
  skills?: AgentSkillContext[];
}

export interface Hypothesis {
  id: string;
  statement: string;
  confidence: number;
  evidenceRefs: string[];
  excluded: boolean;
}

export interface Suspect {
  repoId: string;
  file: string;
  line: number;
  symbol?: string;
  hitBy: "symbol" | "semantic" | "blame";
  score: number;
  evidence: string;
}

export interface FixPlanDraft {
  strategy: string;
  summary: string;
  rootCause: string;
  files: string[];
  risk: string;
  testPlan: string;
}

export interface HandoffRequest {
  toAgentId: string;
  reason: string;
  payload: unknown;
}

export interface AgentResult {
  agentId: string;
  /** Runtime provenance retained for resume/audit and UI display. */
  runtime?: {
    providerId: string;
    runId: string;
    threadId?: string;
    status: "completed" | "failed" | "cancelled";
  };
  hypotheses: Hypothesis[];
  suspects: Suspect[];
  planDraft?: FixPlanDraft;
  handoffRequest?: HandoffRequest;
  confidence: number;
  evidenceRefs: string[];
}

export interface Agent {
  readonly descriptor: AgentDescriptor;
  activate?(runtime: unknown): Promise<void>;
  analyze(ctx: AgentContext): Promise<AgentResult>;
  deactivate?(): Promise<void>;
}

// Analyzer 执行器：declarative/plugin Agent 的 analyze 委托给它（S10 接入 LLM 实现）。
export interface Analyzer {
  analyze(agent: Agent, ctx: AgentContext): Promise<AgentResult>;
}

export interface MatchScore {
  agentId: string;
  score: number;
  hits: string[];
}
