import { randomUUID } from "node:crypto";
import { TypedError, type AgentBudget, type AgentProfileBinding, type AgentRequest } from "@jira/shared-ipc";
import type { AgentDescriptor, AgentResult } from "@jira/agent-runtime";
import type { AgentEntryView, AgentExecutionInput, AgentExecutionService } from "./agent-service";
import type { AgentActor, AgentAdapter, AgentRunService } from "./agent-run-service";
import { runtimeIdentityHash } from "./agent-runtime-checkpoint";

export interface LegacyAgentPortOptions {
  execution: AgentExecutionService;
  descriptors(): readonly (AgentDescriptor | AgentEntryView)[];
  profile(input: AgentExecutionInput): AgentProfileBinding;
  /** Pin the authoritative TaskEffects attempt; never supplied by a public Agent request. */
  businessEffectAttempt?(input: AgentExecutionInput): number | undefined;
  actor?: AgentActor;
  budget?: AgentBudget;
}
interface Binding { input: AgentExecutionInput; requestHash: string; results?: AgentResult[]; error?: unknown }
const defaults: AgentBudget = { maxCalls: 16, maxDepth: 3, maxParallel: 1, timeoutMs: 600_000 };
const defaultActor: AgentActor = { id: "workflow-local-user", capabilities: ["read", "control"], human: false };
function plain<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function definition(entry: AgentDescriptor | AgentEntryView): { id: string; version: string; digest: string } {
  const digest = runtimeIdentityHash("manifest" in entry ? { manifest: entry.manifest, binding: entry.binding } : entry);
  return { id: entry.id, version: `legacy-${digest}`, digest };
}
function businessInput(input: AgentExecutionInput): unknown {
  return plain({ taskId: input.taskId, ticket: input.ticket, evidence: input.evidence,
    sourceRepository: input.sourceRepository, history: input.history });
}

/**
 * The compatibility seam owns Jira DTO translation, not AgentPort. Executable authority,
 * recovery checkpoints, callbacks and raw business results stay in the host registry.
 * Each explicit expert gets a durable run; legacy internal handoffs remain owned by analyze().
 */
export function createLegacyAgentPort(options: LegacyAgentPortOptions): {
  readonly adapters: AgentAdapter[];
  wrap(runs: AgentRunService): AgentExecutionService;
} {
  const actor = options.actor ?? defaultActor;
  const adapters = new Map<string, AgentAdapter>();
  const bindings = new Map<string, Binding>();
  const executingTasks = new Map<string, string>();
  const inflight = new Map<string, { hash: string; promise: Promise<AgentResult[]>; runId?: string; cancelled: boolean }>();
  function adapterFor(entry: AgentDescriptor | AgentEntryView): AgentAdapter {
    const pinned = definition(entry);
    const key = `${pinned.id}@${pinned.version}`;
    const found = adapters.get(key);
    if (found) return found;
    const adapter: AgentAdapter = {
      id: pinned.id, version: pinned.version,
      inputSchema: { type: "object", required: ["hostBindingId", "business"], additionalProperties: false,
        properties: { hostBindingId: { type: "string" }, business: { type: "object" } } },
      outputSchema: { type: "object", required: ["results"], additionalProperties: false,
        properties: { results: { type: "array", items: { type: "object" } } } },
      capabilities: { cancel: true, input: false, permission: false, resume: false, steer: false },
      async execute(request, context) {
        const bindingId = (request.input as { hostBindingId: string }).hostBindingId;
        const binding = bindings.get(bindingId);
        const current = options.descriptors().find(item => item.id === pinned.id &&
          (!("status" in item) || item.status === "enabled"));
        if (!binding || binding.requestHash !== runtimeIdentityHash(request))
          throw new TypedError("E_PERMISSION", "Legacy Agent invocation requires its live host binding");
        if (!current || definition(current).digest !== pinned.digest ||
          runtimeIdentityHash(options.profile(binding.input)) !== runtimeIdentityHash(request.profile))
          throw new TypedError("E_CONFLICT", "Legacy Agent definition/Profile changed before execution");
        if (executingTasks.has(binding.input.taskId))
          throw new TypedError("E_CONFLICT", "Previous task Agent termination is not confirmed");
        const stop = () => options.execution.cancelTask?.(binding.input.taskId);
        if (context.signal.aborted) throw new TypedError("E_CONFLICT", "Legacy Agent invocation cancelled before start");
        context.signal.addEventListener("abort", stop, { once: true });
        executingTasks.set(binding.input.taskId, bindingId);
        try {
          // Existing executor continues to own SDK, tools, handoffs and all write gates.
          const results = await options.execution.analyze(binding.input, [pinned.id]);
          if (context.signal.aborted) throw new TypedError("E_CONFLICT", "Legacy Agent invocation cancelled");
          binding.results = plain(results);
          return { results: plain(results) };
        } catch (error) { binding.error = error; throw error; }
        finally {
          context.signal.removeEventListener("abort", stop);
          if (executingTasks.get(binding.input.taskId) === bindingId) executingTasks.delete(binding.input.taskId);
        }
      },
    };
    adapters.set(key, adapter);
    return adapter;
  }
  function currentEntries(): (AgentDescriptor | AgentEntryView)[] {
    return options.descriptors().filter(item => !("status" in item) || item.status === "enabled");
  }
  return {
    get adapters() { return currentEntries().map(adapterFor); },
    wrap(runs) {
      const registered = new Set(currentEntries().map(entry => `${adapterFor(entry).id}@${adapterFor(entry).version}`));
      const wrapped: AgentExecutionService = {
        route: input => options.execution.route(input),
        analyze(input, selected) {
          if (!selected.length) return Promise.reject(new TypedError("E_VALIDATION", "Agent selection cannot be empty"));
          const entries = [...new Set(selected)].map(id => {
            const entry = currentEntries().find(item => item.id === id);
            if (!entry) throw new TypedError("E_NOT_FOUND", `Agent unavailable: ${id}`);
            return entry;
          });
          const hostInput = { ...input, runtimeExecutionId: input.runtimeExecutionId ?? randomUUID() };
          const profile = plain(options.profile(hostInput));
          const effectAttempt = options.businessEffectAttempt?.(hostInput);
          const business = businessInput(hostInput);
          const authorityHash = runtimeIdentityHash({ capabilities: input.applicationSkillTaskCapabilities,
            tools: input.approvedReadTools, gateway: input.workflowGatewayTaskCapabilities, gates: input.workflowGatewayApprovedGates });
          const hash = runtimeIdentityHash({ business, profile, authorityHash, effectAttempt, execution: hostInput.runtimeExecutionId,
            definitions: entries.map(definition) });
          const active = inflight.get(input.taskId);
          if (active) {
            if (active.hash !== hash) return Promise.reject(new TypedError("E_CONFLICT", "Task already owns another Agent invocation"));
            return active.promise;
          }
          if (executingTasks.has(input.taskId)) return Promise.reject(new TypedError("E_CONFLICT", "Previous task Agent termination is not confirmed"));
          const flight = { hash, cancelled: false, runId: undefined as string | undefined, promise: Promise.resolve([] as AgentResult[]) };
          flight.promise = Promise.resolve().then(async () => {
            const results = new Map<string, AgentResult>();
            for (const entry of entries) {
              if (flight.cancelled) throw new TypedError("E_CONFLICT", "Legacy Agent invocation cancelled");
              const adapter = adapterFor(entry);
              const key = `${adapter.id}@${adapter.version}`;
              if (!registered.has(key)) {
                const dynamic = runs as AgentRunService & { registerAdapter(adapter: AgentAdapter): void };
                if (typeof dynamic.registerAdapter !== "function")
                  throw new TypedError("E_CONFLICT", "Agent definition changed; runtime does not support host registration");
                dynamic.registerAdapter(adapter); registered.add(key);
              }
              const commandId = `legacy-${runtimeIdentityHash({ hash, agentId: entry.id })}`;
              const request: AgentRequest = {
                schemaVersion: 1, commandId, goal: "Analyze task evidence using the selected expert",
                definition: { id: adapter.id, version: adapter.version }, profile,
                inputSchemaVersion: 1, outputSchemaVersion: 1, input: { hostBindingId: commandId, business },
                budget: plain(options.budget ?? defaults),
                correlation: { businessRunId: input.taskId, stepId: "legacy-analysis" },
              };
              const binding = bindings.get(commandId) ?? { input: hostInput, requestHash: runtimeIdentityHash(request) };
              // Reconnected calls attach current host callbacks without serializing them.
              binding.input = hostInput; bindings.set(commandId, binding);
              const run = runs.start(request, actor);
              if (effectAttempt !== undefined) runs.bindBusinessRun(run.agentRunId,
                { businessRunId: input.taskId, attempt: effectAttempt }, actor);
              flight.runId = run.agentRunId;
              if (flight.cancelled) await runs.cancel(run.agentRunId, actor);
              const terminal = await runs.wait(run.agentRunId, actor);
              if (terminal.status !== "completed") {
                if (binding.error instanceof Error) throw binding.error;
                throw new TypedError("E_CONFLICT", terminal.error?.message ?? `Agent run ${terminal.status}; reconcile before retry`);
              }
              if (!binding.results) throw new TypedError("E_CONFLICT", "Raw business result unavailable after host restart; reconcile the persisted Agent receipt before a new invocation");
              for (const result of binding.results) results.set(result.agentId, plain(result));
            }
            return [...results.values()];
          }).finally(() => {
            if (inflight.get(input.taskId) === flight) inflight.delete(input.taskId);
            // Results are a bounded same-host compatibility cache, never a second execution authority.
            for (const key of bindings.keys()) {
              if (bindings.size <= 256) break;
              if (![...executingTasks.values()].includes(key)) bindings.delete(key);
            }
          });
          inflight.set(input.taskId, flight);
          return flight.promise;
        },
        cancelTask(taskId) {
          const active = inflight.get(taskId);
          if (active) {
            active.cancelled = true;
            if (active.runId) void runs.cancel(active.runId, actor).catch(() => {});
          } else options.execution.cancelTask?.(taskId);
        },
      };
      if (options.execution.acquireLogs) wrapped.acquireLogs = (...args) => options.execution.acquireLogs!(...args);
      if (options.execution.overrideRoute) wrapped.overrideRoute = (...args) => options.execution.overrideRoute!(...args);
      if (options.execution.commitRoutePreference) wrapped.commitRoutePreference = (...args) => options.execution.commitRoutePreference!(...args);
      if (options.execution.evidenceRefs) wrapped.evidenceRefs = (...args) => options.execution.evidenceRefs!(...args);
      return wrapped;
    },
  };
}
