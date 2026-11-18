import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { analyzePreparedEvidence } from "@workflow/independent-jira-agent/managed";
import { TypedError, type AgentInteraction, type FixCancelRequest, type FixDecisionRequest, type FixControlReceipt, type FixPending, type AgentProfileBinding, type AgentRun, type FixPhase, type FixSnapshot, type FixEventPage, type FixTaskSummary } from "@jira/shared-ipc";
import type { JiraFixEvidence } from "./jira-fix-evidence";
import { agentPublicValue } from "./agent-public-value";
import type { AgentActor, AgentAdapter, AgentRunService, ManagedRunCommand } from "./agent-run-service";

/** Private port: never accept text, paths, URLs, profile selection or limits in public commands. */
export type JiraFixEvidenceLoader = (ticketKey: string, signal: AbortSignal, writePolicyHash?:string) => Promise<JiraFixEvidence>;

export const jiraFixDefinition = { id: "jira-fix", version: "1" } as const;
export const jiraFixProfile = { id: "host-jira-fix-readonly", revision: 1, configHash: "prepared-evidence-offline-v1" } as const;
type Invoke = NonNullable<Parameters<typeof analyzePreparedEvidence>[0]["invoke"]>;
export type JiraFixModelFactory = () => { profile: AgentProfileBinding; displayLabel?: string; invoke: Invoke } | undefined;
const unavailableProfile = { id: "host-jira-fix-model-unavailable", revision: 1, configHash: "invalid-managed-binding" };
export function activeJiraFixProfile(model?: JiraFixModelFactory): AgentProfileBinding {
  // Invalid opt-in is never equivalent to no opt-in. Admit a truthful blocked task that can be queried.
  try { return model?.()?.profile ?? jiraFixProfile; } catch { return unavailableProfile; }
}
function sameProfile(a: AgentProfileBinding, b: AgentProfileBinding) {
  return a.id === b.id && a.revision === b.revision && a.configHash === b.configHash;
}
// Preserve the original M1 start namespace; all M2 controls share it for subject-wide cross-operation conflict detection.
function commandKey(actor:AgentActor, commandId:string) {
  if (typeof commandId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(commandId))
    throw new TypedError("E_VALIDATION","Invalid command identity");
  return createHash("sha256").update(JSON.stringify([actor.id, commandId])).digest("hex");
}
const keyPattern = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const ticket = (value: string): string => {
  if (typeof value !== "string" || value.length > 120 || !keyPattern.test(value)) throw new TypedError("E_VALIDATION", "Invalid Jira ticket key");
  return value;
};
const errors = {
  E_FIX_STOPPED: "用户选择停止；未读取工单或下载附件。",
  E_FIX_REFUSED: "未授权将证据交给本机模型；未发送任何模型请求。",
  E_FIX_EXPIRED: "待办已过期；未继续执行。",
  E_FIX_EVIDENCE: "证据不足、类型不受支持或校验失败。",
  E_FIX_UNSUPPORTED: "缺少可靠证据或所需的专项分析能力。",
  E_FIX_PROFILE: "模型配置无效或运行期间已更改；未使用其他提供方。",
  E_FIX_MODEL: "分析未生成可验证的结果。",
  E_FIX_STAGING: "无法准备或清理私有证据目录。",
  E_AUTH: "未配置 Jira 读取凭据或 Vault 未解锁。",
  E_PERMISSION: "宿主未授权读取该证据。",
  E_NOT_FOUND: "工单或附件不存在，或该工单没有日志附件。",
  E_VALIDATION: "请核对工单及附件清单：仅支持最多 8 份非空 UTF-8 .log/.txt，身份和实际长度须与清单一致。",
  E_PAYLOAD_TOO_LARGE: "证据超过宿主读取限额。",
  E_TIMEOUT: "证据读取超时。",
  E_SERVER: "Jira 读取服务不可用。",
} as const;
type BlockCode = keyof typeof errors;
type Result = { outcome: "analyzed"; summary: string; report: string; evidence: FixSnapshot["evidence"] }
  | { outcome: "blocked"; code: BlockCode };
const safeErrorCode = (e: unknown): BlockCode | undefined => {
  const code = e && typeof e === "object" && "code" in e ? e.code : undefined;
  return typeof code === "string" && Object.hasOwn(errors, code) ? code as BlockCode : undefined;
};

/** Findings cross IPC, terminal and SQLite boundaries. Never render control sequences, URLs, private paths or credentials. */
function publicFinding(text: string): string {
  // Suppress the complete block, not just its header. Process lines independently to bound scanning.
  if (/-----BEGIN [^\n]*PRIVATE KEY-----/i.test(text)) return "[REDACTED]";
  const secretField = /\b(?:password|passwd|api[-_ ]?key|access[-_ ]?token|token|cookie|secret|authorization|credential)["']?\s*[:=]/i;
  const clean = stripVTControlCharacters(text)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "") // eslint-disable-line no-control-regex
    .replace(/https?:\/\/[^\s"'<>]+/gi, "<url>")
    .split("\n").map(line => secretField.test(line) ? "[REDACTED]" : line).join("\n")
    .replace(/(?:`|[[(])(?:\/(?!\/)[^\s`'"<>()[\]]+|[A-Z]:[\\/][^\s`'"<>()[\]]+)/g, " <host-path>");
  return String(agentPublicValue(clean));
}

export function createJiraFixAdapter(options: { loadEvidence: JiraFixEvidenceLoader; workRoot: string; model?: JiraFixModelFactory }): AgentAdapter {
  return {
    ...jiraFixDefinition, managedOnly: true,
    progressStages: ["fetch", "stage", "inspect", "crash", "general", "reconstruct", "report", "blocked"],
    inputSchema: { type: "object", required: ["ticketKey"], additionalProperties: false,
      properties: { ticketKey: { type: "string", maxLength: 120, pattern: keyPattern.source }, reviewBeforeFetch:{type:"boolean"}, writePolicyHash:{type:"string",pattern:"^[a-f0-9]{64}$"} } },
    outputSchema: { oneOf: [
      { type: "object", additionalProperties: false, required: ["outcome", "code"],
        properties: { outcome: { const: "blocked" }, code: { enum: Object.keys(errors) } } },
      { type: "object", additionalProperties: false, required: ["outcome", "summary", "report", "evidence"],
        properties: { outcome: { const: "analyzed" }, summary: { type: "string", maxLength: 4096 },
          report: { type: "string", maxLength: 32768 }, evidence: { type: "array", maxItems: 32, items: {
            type: "object", additionalProperties: false, required: ["id", "sha256"],
            properties: { id: { type: "string", maxLength: 128 }, sha256: { type: "string", pattern: "^[a-f0-9]{64}$" } },
          } } } },
    ] },
    capabilities: { cancel: true, input: true, permission: true, resume: false, steer: false },
    async execute(request, context): Promise<Result> {
      // No standalone execute(), shell, unscoped model, hooks or write-capable Jira client in this adapter.
      const ticketKey = ticket((request.input as { ticketKey: string }).ticketKey);
      if (!context.capabilities.includes("read")) throw new TypedError("E_PERMISSION", "Agent lacks read authority");
      context.signal.throwIfAborted();
      try {
        const bound = () => {
          let current: ReturnType<JiraFixModelFactory>;
          try { current = options.model?.(); } catch { throw Object.assign(new Error("Invalid local model binding"), {code:"E_FIX_PROFILE"}); }
          if (!sameProfile(current?.profile ?? jiraFixProfile, request.profile))
            throw Object.assign(new Error("Changed local model binding"), {code:"E_FIX_PROFILE"});
          return current;
        };
        const useModel = !!bound();
        if ((request.input as {reviewBeforeFetch?: boolean}).reviewBeforeFetch) {
          const proceed = await context.requestInput({kind:"input", prompt:`是否开始读取 ${ticketKey} 的工单和日志附件？停止不会下载附件。`,
            schema:{type:"boolean"}, ttlMs:90_000});
          if (proceed !== true) throw Object.assign(new Error("Fetch review stopped"), {code:"E_FIX_STOPPED"});
          context.signal.throwIfAborted();
          bound();
        }
        context.progress("fetch");
        const source = await options.loadEvidence(ticketKey, context.signal, (request.input as {writePolicyHash?:string}).writePolicyHash);
        context.signal.throwIfAborted();
        if (source.ticket.key !== ticketKey) throw new TypedError("E_VALIDATION", "Ticket identity mismatch");
        if (useModel) {
          const selected = bound();
          if (!selected) throw Object.assign(new Error("Model revoked"), {code:"E_FIX_PROFILE"});
          const evidence = source.evidence.map(({id,text,sha256}) => {
            if (createHash("sha256").update(text).digest("hex") !== sha256) throw new TypedError("E_VALIDATION", "Evidence digest mismatch");
            return {id,sha256};
          });
          // Bind exactly what may leave the host, not user/renderer supplied paths or an open-ended model capability.
          const intentHash = createHash("sha256").update(JSON.stringify({
            action:"fix.readonly.local-model-analysis.v1", taskId:request.correlation!.businessRunId, runId:context.agentRunId,
            ticketKey, ticketDigest:createHash("sha256").update(JSON.stringify(source.ticket)).digest("hex"), evidence,
            profile:request.profile
          })).digest("hex");
          const modelLabel = stripVTControlCharacters(selected.displayLabel ?? selected.profile.id)
            .replace(/[^a-zA-Z0-9 _/.:@[\]-]/g,"?").slice(0,256);
          const allowed = await context.requestInput({kind:"permission",humanOnly:true,intentHash,schema:{type:"boolean"},ttlMs:90_000,
            prompt:`允许将 ${ticketKey} 的标题、描述和 ${evidence.length} 份已核验日志发送给已绑定本机模型 ${modelLabel} 用于本次只读分析？不含写入权限。配置指纹：${request.profile.configHash}`});
          if (allowed !== true) throw Object.assign(new Error("Inference denied"), {code:"E_FIX_REFUSED"});
          bound(); context.signal.throwIfAborted();
        }
        const output = await analyzePreparedEvidence({ ticket: source.ticket, evidence: source.evidence,
          workRoot: options.workRoot, signal: context.signal, onProgress: context.progress,
          ...(useModel ? { invoke: ((input) => {
            context.signal.throwIfAborted();
            // Recheck before each outbound call, not just when the ticket was admitted.
            const current = bound();
            if (!current) throw new TypedError("E_PERMISSION", "Model binding revoked");
            return current.invoke(input);
          }) satisfies Invoke } : {}) });
        context.signal.throwIfAborted();
        // Expose derived findings and opaque references only, never the source envelope or evidence text.
        if (output.summary.length > 4096 || output.report.length > 32768) throw new TypedError("E_PAYLOAD_TOO_LARGE", "Report limit");
        const summary = publicFinding(output.summary);
        const report = publicFinding(output.report);
        context.progress("report");
        return { outcome: "analyzed", summary, report, evidence: output.evidence };
      } catch (error) {
        context.signal.throwIfAborted();
        const code = error instanceof Error && error.message === "E_AGENT_INPUT_EXPIRED" ? "E_FIX_EXPIRED" : safeErrorCode(error);
        if (!code) throw error; // AgentRunService publishes no raw adapter exception or stack.
        // An expired wait remains needs_input/permission until the actual run settles; no fabricated running event.
        if (code !== "E_FIX_EXPIRED") context.progress("blocked");
        return { outcome: "blocked", code };
      }
    },
  };
}

const queuedBindingDenied = (run: AgentRun) => run.status === "failed" && ["E_PERMISSION", "E_CONFLICT"].includes(run.error?.code ?? "");
const phase = (run: AgentRun): FixPhase => {
  if (queuedBindingDenied(run)) return "blocked";
  if (run.status === "completed") return (run.result as Result)?.outcome === "analyzed" ? "analyzed" : "blocked";
  if (["queued", "cancelled", "failed", "interrupted", "needs_input", "needs_permission", "cancelling"].includes(run.status)) return run.status as FixPhase;
  return "analyzing";
};
function summarize(run: AgentRun, ticketKey: string): FixTaskSummary {
  return { schemaVersion: 1, taskId: run.correlation!.businessRunId, agentRunId: run.agentRunId,
    ticketKey, phase: phase(run), revision: run.revision, updatedAt: run.updatedAt };
}
/** M1 fixes have exactly one read-only Agent invocation; its committed sequence is the task sequence. */
export class JiraFixService {
  private readonly confirmations = new Map<string,{identity:string; promise:Promise<FixControlReceipt>}>();
  constructor(private readonly agents: AgentRunService, private readonly model?: JiraFixModelFactory,
    private readonly confirm?: (interaction:AgentInteraction, decision:boolean) => Promise<boolean>,
    private readonly admissionPolicy?: (ticketKey:string) => string | undefined) {}
  start({ ticketKey, commandId, reviewBeforeFetch }: { ticketKey: string; commandId: string; reviewBeforeFetch?: boolean }, actor: AgentActor): FixTaskSummary {
    ticket(ticketKey);
    if (!actor.capabilities.includes("read") || !actor.capabilities.includes("control"))
      throw new TypedError("E_PERMISSION", "Fix start requires read and control");
    const key = commandKey(actor,commandId);
    const taskId = `fix-${key}`;
    // Pin the first admission even after the owner rotates model configuration. Never silently fork on retry.
    const [existing] = this.agents.managedBusinessRuns(jiraFixDefinition, actor, { businessRunId: taskId });
    if (existing) {
      if ((existing.input as { ticketKey: string }).ticketKey !== ticketKey || !!(existing.input as {reviewBeforeFetch?:boolean}).reviewBeforeFetch !== !!reviewBeforeFetch)
        throw new TypedError("E_CONFLICT", "Command identity reused with different content");
      return summarize(existing.run, ticketKey);
    }
    const profile = activeJiraFixProfile(this.model);
    const interactionBudget = (reviewBeforeFetch ? 90_000 : 0) + (profile.id !== jiraFixProfile.id ? 90_000 : 0);
    const writePolicyHash = this.admissionPolicy?.(ticketKey);
    const run = this.agents.startManaged({ schemaVersion: 1, definition: jiraFixDefinition, profile,
      commandId: `fix-start:${key}`, goal: "Analyze authorized Jira evidence; stop before repair.",
      correlation: { businessRunId: taskId, stepId: "analysis" }, inputSchemaVersion: 1, outputSchemaVersion: 1,
      input: { ticketKey, ...(writePolicyHash ? {writePolicyHash} : {}), ...(reviewBeforeFetch ? {reviewBeforeFetch:true} : {}) }, budget: { maxCalls: 1, maxParallel: 1, maxDepth: 0, timeoutMs: 180_000 + interactionBudget } }, actor);
    return summarize(run, ticketKey);
  }
  list({ ticketKey }: { ticketKey?: string }, actor: AgentActor): FixTaskSummary[] {
    return this.agents.managedBusinessRuns(jiraFixDefinition, actor, ticketKey === undefined ? {} : { inputFieldEquals:["ticketKey",ticket(ticketKey)] })
      .map(({run, input}) => summarize(run, (input as { ticketKey: string }).ticketKey));
  }
  private find(taskId: string, actor: AgentActor) {
    const [entry] = this.agents.managedBusinessRuns(jiraFixDefinition, actor, { businessRunId: taskId });
    if (!entry || !taskId) throw new TypedError("E_NOT_FOUND", "Fix task not found or inaccessible");
    return entry;
  }
  snapshot({taskId}: { taskId: string }, actor: AgentActor): FixSnapshot {
    const { run, input, highWatermark } = this.find(taskId, actor);
    const result = run.result as Result | undefined;
    const details = result?.outcome === "analyzed" ? { report: result.report, summary: result.summary, evidence: result.evidence }
      : { evidence: [], ...(result?.outcome === "blocked" ? { error: { code: result.code, message: errors[result.code] } }
        : queuedBindingDenied(run) ? { error: { code: "E_FIX_PROFILE", message: errors.E_FIX_PROFILE } }
        : run.error ? { error: { code: run.error.code, message: run.error.message } } : {}) };
    const interaction = ["needs_input","needs_permission"].includes(run.status) ? this.agents.managedPending(run.agentRunId,actor) : undefined;
    const pending: FixPending | undefined = interaction && {
      requestId:interaction.id, revision:interaction.revision, prompt:interaction.prompt, kind:interaction.kind,
      humanOnly:interaction.humanOnly, intentHash:interaction.intentHash, expiresAt:interaction.expiresAt,
      canRespond:interaction.kind === "input" ? actor.capabilities.includes("control") : !!this.confirm && actor.capabilities.includes("approve"),
      confirmation:interaction.kind === "input" ? "not-required" : this.confirm ? "owner-native" : "unavailable",
    };
    const { writePolicyHash } = input as { writePolicyHash?:string };
    return { ...summarize(run, (input as { ticketKey: string }).ticketKey), highWatermark, ...details,
      ...(writePolicyHash ? {writePolicyHash} : {}),
      canCancel: actor.capabilities.includes("control") && ["queued","running","needs_input","needs_permission"].includes(run.status),
      ...(pending ? {pending} : {}) };
  }
  private receipt(request:FixCancelRequest, operation:FixControlReceipt["operation"], acceptedRevision:number):FixControlReceipt {
    return {schemaVersion:1,taskId:request.taskId,commandId:request.commandId,operation,acceptedRevision};
  }
  private decision(request:FixDecisionRequest, operation:"answer"|"permit", actor:AgentActor):ManagedRunCommand {
    return {commandId:`fix-start:${commandKey(actor,request.commandId)}`, expectedRevision:request.expectedRevision, operation,
      decision:{requestId:request.requestId,revision:request.requestRevision,intentHash:request.intentHash,value:request.decision}};
  }
  answer(request:FixDecisionRequest, actor:AgentActor):FixControlReceipt {
    const {run} = this.find(request.taskId,actor);
    return this.receipt(request,"answer",this.agents.resolveManaged(run.agentRunId,this.decision(request,"answer",actor),{...actor,human:false}));
  }
  async permit(request:FixDecisionRequest, actor:AgentActor): Promise<FixControlReceipt> {
    const {run} = this.find(request.taskId,actor), command = this.decision(request,"permit",actor);
    const check = this.agents.checkManagedCommand(run.agentRunId,command,actor);
    if (check.accepted !== undefined) return this.receipt(request,"permit",check.accepted);
    if (!this.confirm || !check.pending) throw new TypedError("E_PERMISSION","需要宿主原生确认；待办未消费");
    const key = check.pending.id;
    const identity = JSON.stringify([actor.id,run.agentRunId,command]);
    const flight = this.confirmations.get(key);
    if (flight) {
      if (flight.identity !== identity) throw new TypedError("E_CONFLICT","该权限待办已有原生确认请求");
      return flight.promise;
    }
    const promise = Promise.resolve().then(async () => {
      const pending = check.pending!;
      const remaining = Date.parse(pending.expiresAt) - Date.now();
      if (remaining <= 0) throw new TypedError("E_CONFLICT", "待办已过期");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const confirmed = await Promise.race([
          this.confirm!(pending, request.decision),
          new Promise<never>((_,reject) => {
            timer = setTimeout(() => reject(new TypedError("E_CONFLICT","原生确认超时；待办已过期")), remaining);
          }),
        ]);
        if (!confirmed) throw new TypedError("E_PERMISSION","原生确认未通过；待办未消费");
      } finally { if (timer !== undefined) clearTimeout(timer); }
      return this.receipt(request,"permit",this.agents.resolveManaged(run.agentRunId,command,{...actor,human:true}));
    });
    this.confirmations.set(key,{identity,promise});
    try { return await promise; } finally { this.confirmations.delete(key); }
  }
  async cancel(request:FixCancelRequest, actor:AgentActor):Promise<FixControlReceipt> {
    const {run} = this.find(request.taskId,actor);
    const revision = await this.agents.cancelManaged(run.agentRunId,{commandId:`fix-start:${commandKey(actor,request.commandId)}`,expectedRevision:request.expectedRevision,operation:"cancel"},actor);
    return this.receipt(request,"cancel",revision);
  }
  events({taskId, after = 0, limit = 100}: { taskId: string; after?: number; limit?: number }, actor: AgentActor): FixEventPage {
    const { run, highWatermark } = this.find(taskId, actor);
    if (!Number.isSafeInteger(after) || after < 0 || after > highWatermark || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new TypedError("E_VALIDATION", "Invalid fix cursor or page limit");
    const rows = this.agents.events(run.agentRunId, after, actor).events.slice(0, limit);
    return { events: rows.map(({sequence: seq, at, type}) => ({schemaVersion: 1, taskId, seq, at, type})),
      nextCursor: rows.at(-1)?.sequence ?? after, highWatermark };
  }
}
