import { CONVERSATION_SCHEMAS, FIX_OPERATION_SCHEMAS } from "./jira-fix-ipc";
import Ajv from "ajv";
import { AsyncLocalStorage } from "node:async_hooks";
import { AGENT_RUN_OPERATION_SCHEMAS } from "./agent-run-ipc";
import { runWithAuditActor, type AuditWriter, type ExternalAuditActor } from "@jira/core-storage";
import {
  assertIpcPayloadSchema,
  assertJsonSize,
  MAX_IPC_PAYLOAD_BYTES,
  MAX_IPC_RESPONSE_BYTES,
  TypedError,
  TICKET_CHAT_CHANNELS,
  TICKET_CHAT_MAX_PROMPT,
} from "@jira/shared-ipc";
import type { IpcMainHandlePort } from "./ipc-security";
import type { ExternalMcpTool } from "./external-mcp";

export const EXTERNAL_GRANTS = [
  "read",
  "control",
  "approve",
  "configure",
  "automatic",
  "maintenance",
] as const;
export type ExternalGrant = (typeof EXTERNAL_GRANTS)[number];
export interface ExternalOperationAuthority { actor: ExternalAuditActor; grants: readonly ExternalGrant[] }
const externalOperationAuthority = new AsyncLocalStorage<ExternalOperationAuthority>();
/** Available only within a trusted Registry.call; payload cannot set this authority. */
export function currentExternalOperationAuthority(): ExternalOperationAuthority | undefined {
  const authority = externalOperationAuthority.getStore();
  return authority && { actor: authority.actor, grants: [...authority.grants] };
}
type Schema = Record<string, unknown>;
export interface ExternalOperation extends ExternalMcpTool {
  grant: ExternalGrant;
}

const string = { type: "string", minLength: 1, maxLength: 4096 };
const strings = { type: "array", items: string, minItems: 1, maxItems: 100 };
const object = (
  properties: Schema = {},
  required: string[] = [],
  additionalProperties = false,
): Schema => ({
  type: "object",
  properties,
  required,
  additionalProperties,
});
const taskId = { taskId: string };
const task = object(taskId, ["taskId"]);
const skillIdentifier = { ...string, maxLength: 256, pattern: "\\S" };
const skillInvocation = {
  skillId: { ...string, pattern: "\\S" },
  input: {},
  commandId: skillIdentifier,
};
const skillRun = object({ id: skillIdentifier }, ["id"]);
const schemas: Record<string, Schema> = {
  ...AGENT_RUN_OPERATION_SCHEMAS,
  ...FIX_OPERATION_SCHEMAS,
  ...CONVERSATION_SCHEMAS,
  "applicationSkill.list": object(),
  "applicationSkill.listProviders": object(),
  "applicationSkill.saveProvider": {
    ...object(
      {
        id: { ...skillIdentifier, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
        name: { ...skillIdentifier, maxLength: 200 },
        runtime: { enum: ["codex-sdk", "claude-agent-sdk"] },
        enabled: { type: "boolean" },
        model: { ...string, pattern: "\\S" },
        endpoint: { ...string, pattern: "\\S" },
        credentialRef: { ...string, pattern: "^vault://[A-Za-z0-9][A-Za-z0-9._-]*$" },
        apiKey: { type: "string", minLength: 1, maxLength: 8192, pattern: "\\S" },
      },
      ["id", "name", "runtime", "enabled"],
    ),
    not: { required: ["apiKey", "credentialRef"] },
  },
  "applicationSkill.import": object(
    { path: { ...string, pattern: "\\S" }, name: skillIdentifier },
    ["path"],
  ),
  "applicationSkill.invoke": object({ ...skillInvocation, profileId: skillIdentifier }, [
    "skillId",
    "input",
    "commandId",
  ]),
  "applicationSkill.runTool": object({ ...skillInvocation, toolName: skillIdentifier }, [
    "skillId",
    "input",
    "commandId",
    "toolName",
  ]),
  "applicationSkill.listRuns": object(),
  "applicationSkill.getRun": skillRun,
  "applicationSkill.runEvents": object(
    {
      id: skillIdentifier,
      afterSequence: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    },
    ["id"],
  ),
  "applicationSkill.cancelRun": skillRun,
  "applicationSkill.readArtifact": object(
    {
      id: skillIdentifier,
      handle: { ...string, pattern: "\\S" },
      offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      length: { type: "integer", minimum: 1, maximum: 1024 * 1024 },
    },
    ["id", "handle"],
  ),
  "task.create": object({ key: string, execution: { type: "object" } }, ["key"]),
  "task.repairPlan": object({ ...taskId, repositoryId: string, paths: { type: "array", minItems: 1, maxItems: 8, items: string }, commandId: string }, ["taskId", "repositoryId", "paths", "commandId"]),
  "task.repairApply": object({ ...taskId, planId: string, commandId: string }, ["taskId", "planId", "commandId"]),
  "task.queue": object({ keys: strings }, ["keys"]),
  "task.list": object({ filter: object({ group: string, ticketKey: string }) }),
  "task.get": task,
  "task.receipts": object({
    taskId: { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$" },
    cursor: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    limit: { type: "integer", minimum: 1, maximum: 100 },
  }, ["taskId"]),
  "task.records": task,
  "task.timeline.get": object(
    {
      ...taskId,
      afterId: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 500 },
    },
    ["taskId"],
  ),
  "task.abort": object({ ...taskId, reason: string }, ["taskId"]),
  "task.approve": object(
    {
      ...taskId,
      approvalId: string,
      decision: { enum: ["approve", "reject"] },
      payload: {},
      note: { type: "string", maxLength: 16384 },
    },
    ["taskId", "approvalId", "decision"],
  ),
  "task.overrideRoute": object({ ...taskId, agentIds: strings }, ["taskId", "agentIds"]),
  "ticket.get": object({ key: string }, ["key"]),
  "ticket.receipt": object({ idempotencyKey: { type: "string", minLength: 1, maxLength: 1024, pattern: "\\S" } }, ["idempotencyKey"]),
  "ticket.searchLocal": object(
    {
      query: { type: "string" },
      filter: { type: "object" },
      page: { type: "integer", minimum: 0 },
      pageSize: { type: "integer", minimum: 1, maximum: 200 },
      orderBy: string,
    },
    [],
    true,
  ),
  "ticket.searchJira": object(
    {
      mode: { enum: ["jql", "simple"] },
      projectName: string,
      jql: string,
      conditions: { type: "object" },
    },
    [],
    true,
  ),
  "config.get": object({ scope: { enum: ["user", "project"] } }, ["scope"]),
  "config.set": object({ scope: { enum: ["user", "project"] }, patch: { type: "object" } }, [
    "scope",
    "patch",
  ]),
  "vault.set": object({ entry: string, value: { type: "string", maxLength: 65536 } }, [
    "entry",
    "value",
  ]),
  "vault.delete": object({ entry: string }, ["entry"]),
  "report.getConfig": object(),
  "report.saveConfig": {
    ...object({ root: string, format: { enum: ["md", "html"] } }),
    minProperties: 1,
  },
  "report.preview": task,
  "report.export": object({ ...taskId, format: { enum: ["md", "html"] }, fileName: string }, ["taskId"]),
};
for (const name of [
  "pause",
  "resume",
  "retry",
  "takeOver",
  "moveToFront",
  "removeFromQueue",
  "pauseInQueue",
]) {
  schemas[`task.${name}`] = task;
}

const desktopTicketChat = new Set<string>(Object.values(TICKET_CHAT_CHANNELS));
const ticketChatIdentity = { ticketKey: string, sessionId: string };
Object.assign(schemas, {
  [TICKET_CHAT_CHANNELS.models]: object(),
  [TICKET_CHAT_CHANNELS.list]: object({ ticketKey: string }, ["ticketKey"]),
  [TICKET_CHAT_CHANNELS.create]: object({ ticketKey: string }, ["ticketKey"]),
  [TICKET_CHAT_CHANNELS.get]: object(ticketChatIdentity, ["ticketKey", "sessionId"]),
  [TICKET_CHAT_CHANNELS.start]: object({ ...ticketChatIdentity, requestId: string, profileId: string,
    content: { type: "string", maxLength: TICKET_CHAT_MAX_PROMPT }, model: string },
    ["ticketKey", "sessionId", "requestId", "profileId", "content"]),
  [TICKET_CHAT_CHANNELS.stop]: object({ ...ticketChatIdentity, requestId: string }, ["ticketKey", "sessionId", "requestId"]),
  [TICKET_CHAT_CHANNELS.rename]: object({ ...ticketChatIdentity, title: string }, ["ticketKey", "sessionId", "title"]),
  [TICKET_CHAT_CHANNELS.remove]: object(ticketChatIdentity, ["ticketKey", "sessionId"]),
});

const groups: Array<{ grant: ExternalGrant; operations: Array<[string, string]> }> = [
  {
    grant: "read",
    operations: [
      [TICKET_CHAT_CHANNELS.models, "List ticket-chat models for the attached desktop."],
      [TICKET_CHAT_CHANNELS.list, "List chat sessions for the attached desktop."],
      [TICKET_CHAT_CHANNELS.get, "Read the exact ticket chat for the attached desktop."],
      ["conversation.list", "List conversations for the exact Jira analysis task."],
      ["conversation.get", "Read the conversation and a bounded page of its recorded turns."],
      ["fix.list", "List previously accepted analysis-only Jira tasks."],
      ["fix.writePlan", "Preview one bounded write stage, its exact actions, patch scope and blockers. No approval or effect dispatch."],
      ["fix.writeStatus", "Read persisted per-effect receipts and unknown outcome barriers; no retry."],
      ["fix.snapshot", "Read one Jira analysis snapshot and report without starting work."],
      ["fix.events", "Read ordered public stage events after a cursor."],
      ["agentRun.catalog", "Read host-registered Agent adapter versions, schemas and proven capabilities."],
      ["agentRun.list", "List the current principal's durable Agent runs without executing them."],
      ["agentRun.get", "Read one authorized Agent run and terminal result; never replay execution."],
      ["agentRun.events", "Read durable Agent run events after a cursor."],
      ["agentRun.interactions", "Read pending Agent input and permission interactions."],
      ["agentRun.readArtifact", "Read a bounded, authorized Agent artifact by opaque run-bound identity."],
      ["task.list", "List live and persisted workflow tasks."],
      ["task.get", "Get task state, pending approval, automation and recovery status."],
      ["task.receipts", "Read workflow-owned capability receipts across task attempts; never approve, execute or resend effects."],
      [
        "task.timeline.get",
        "Read durable task events after an audit cursor; poll to follow progress.",
      ],
      ["task.records", "Read task audit records."],
      ["task.queueCounts", "Read workflow queue counts."],
      ["task.queueSnapshot", "Read queue order and pause state."],
      ["ticket.searchLocal", "Search locally cached Jira tickets."],
      ["ticket.searchJira", "Search the configured Jira source using JQL."],
      [
        "ticket.searchNaturalLanguage",
        "Translate a natural-language query through the configured search service.",
      ],
      ["ticket.get", "Get a Jira ticket and attachment metadata."],
      ["ticket.receipt", "Read the sanitized durable receipt for a Jira mutation key without network calls or replay."],
      ["ticket.duplicate.result", "Read a duplicate-search job result."],
      ["repo.list", "List configured source repositories and index status."],
      ["index.status", "Read source index status."],
      ["filter.list", "List saved ticket filters."],
      ["filter.export", "Export a saved filter as data."],
      ["skill.list", "List workflow skills."],
      ["skill.export", "Export a workflow skill manifest as data."],
      ["agent.list", "List workflow agents, including the log-download Agent."],
      ["agent.export", "Export an Agent manifest as data."],
      ["local-agent.list", "List imported local Agent profiles."],
      ["skillRoot.list", "List configured application Skill roots."],
      ["skillRoot.catalog", "Read the application Skill root catalog."],
      ["applicationSkill.list", "List application Skill metadata."],
      [
        "applicationSkill.listProviders",
        "List available application Skill Agent profiles and the host default.",
      ],
      ["applicationSkill.listRuns", "List application Skill executions."],
      ["applicationSkill.getRun", "Read an application Skill execution."],
      ["applicationSkill.runEvents", "Read application Skill execution events after a sequence."],
      [
        "applicationSkill.readArtifact",
        "Read a bounded base64 artifact chunk belonging to one Skill execution.",
      ],
      ["applicationSkill.readResource", "Read a resource from an existing Skill activation."],
      ["applicationSkill.reviewTrust", "Review application Skill trust requirements."],
      ["applicationSkill.checkPython", "Inspect configured Python availability."],
      ["archive.list", "List archived tasks and reports."],
      ["archive.get", "Read an archived task report."],
      ["report.getConfig", "Read the report output configuration."],
      ["report.preview", "View a task report in Markdown without exporting any file."],
      ["logs.query", "Query bounded structured application logs."],
      ["logDownload.list", "List acquired log artifacts."],
      ["logDownload.getConfig", "Read log-acquisition configuration."],
      ["download.engineStatus", "Read the attachment download engine status."],
      ["scheduler.status", "Read scheduler status."],
      ["config.get", "Read redacted application configuration."],
      ["vault.list", "List credential entry names, never values."],
      ["mcp.list", "List configured upstream MCP servers."],
      ["mcp.tools", "List upstream MCP tool metadata."],
      ["mcp.get", "Read redacted upstream MCP configuration."],
      ["mcp.builtins", "List upstream MCP templates."],
      ["jiraMcp.getConfig", "Read the configured Jira MCP source."],
      ["case.library.metrics", "Read case-library metrics."],
      ["case.cleanup.preview", "Preview case-library cleanup candidates."],
      ["case.cleanup.pending", "List pending case cleanup plans."],
      ["dataLifecycle.storageSummary", "Read application storage use."],
      ["dataLifecycle.manualCleanup.preview", "Preview manual storage cleanup."],
      ["dataLifecycle.workspaceCleanup.pending", "Read pending workspace cleanup plans."],
      ["upgrade.status", "Read local upgrade status."],
    ],
  },
  {
    grant: "control",
    operations: [
      [TICKET_CHAT_CHANNELS.create, "Create a ticket chat for the attached desktop."],
      [TICKET_CHAT_CHANNELS.start, "Start a model turn for the attached desktop."],
      [TICKET_CHAT_CHANNELS.stop, "Stop a model turn for the attached desktop."],
      [TICKET_CHAT_CHANNELS.rename, "Rename a ticket chat for the attached desktop."],
      [TICKET_CHAT_CHANNELS.remove, "Remove a ticket chat for the attached desktop."],
      ["conversation.create", "Open a persistent read-only conversation bound to an existing task."],
      ["conversation.send", "Accept a question at the observed revision. No business actions or approvals."],
      ["conversation.archive", "Archive an idle conversation, never its Jira task."],
      ["fix.answer", "Respond only to an ordinary Jira analysis input at the observed revision, not a permission."],
      ["fix.cancel", "Request cancellation of the exact Jira analysis task at the observed revision. Not rollback."],
      ["fix.start", "Analyze the selected ticket and its bounded text attachments locally. Never repair or write to Jira/Git."],
      ["agentRun.start", "Accept a versioned Agent command under host authorization and durable deduplication."],
      ["agentRun.cancel", "Cancel one owned Agent run and wait for bounded settlement."],
      ["agentRun.provideInput", "Respond to ordinary Agent input; this operation never grants permission approval."],
      [
        "task.create",
        "Create a workflow task. Default manual; automatic execution also requires the automatic grant and an exact per-task policy.",
      ],
      ["task.queue", "Queue up to 100 tickets with per-ticket results."],
      ["task.repairPlan", "Propose a bounded patch for completed analysis with native owner consent to send selected source to the configured local model."],
      ["task.pause", "Request pause at a safe task boundary."],
      ["task.resume", "Resume an actionable task through existing recovery checks."],
      [
        "task.abort",
        "Request task cancellation; inspect task.get until the in-flight node settles.",
      ],
      ["task.retry", "Retry only when existing task recovery/effect safeguards permit it."],
      ["task.takeOver", "Revoke automatic delegation and pause for explicit control."],
      ["task.overrideRoute", "Override Agent routing before analysis starts."],
      ["task.moveToFront", "Move a queued task to the front."],
      ["task.removeFromQueue", "Remove an eligible queued task."],
      ["task.pauseInQueue", "Pause an individual queued task."],
      ["task.pauseQueue", "Pause new queue admission."],
      ["task.resumeQueue", "Resume queue admission."],
      ["ticket.pull", "Pull Jira tickets into the local cache."],
      ["ticket.import", "Import ticket data through the existing importer."],
      ["ticket.refreshStatus", "Refresh ticket status from Jira."],
      ["ticket.duplicate.find", "Start duplicate analysis."],
      ["report.export", "Export into the configured report root; uses the saved format (HTML by default) unless specified."],
      ["diag.export", "Create a local redacted diagnostic archive; no upload."],
      ["repo.sync", "Synchronize a configured repository."],
      ["index.build", "Build a configured source index."],
      ["skill.testRender", "Render and validate a workflow Skill without task writes."],
      ["local-agent.discover", "Discover supported local Agent configurations."],
      ["local-agent.preview-import", "Preview a local Agent import and confirmation fields."],
      ["local-agent.test", "Test an imported or discovered local Agent profile."],
      ["applicationSkill.load", "Create a host-owned application Skill snapshot."],
      ["applicationSkill.testActivate", "Test application Skill activation."],
      [
        "applicationSkill.invoke",
        "Invoke an application Skill under existing trust and execution limits.",
      ],
      [
        "applicationSkill.runTool",
        "Run an application Skill tool under existing trust and execution limits.",
      ],
      ["applicationSkill.cancelRun", "Request cancellation of an application Skill execution."],
    ],
  },
  {
    grant: "approve",
    operations: [
      ["fix.writeExecute", "Request the native owner to confirm one exact reviewed stage. Never push; no automatic replay."],
      ["fix.permit", "Respond to one bound Jira analysis permission; true approval requires native human confirmation."],
      ["task.repairApply", "Request native owner confirmation for a reviewed patch, then verify only in isolation; no commits or Jira writes."],
      ["agentRun.respondPermission", "Respond to an exact Agent permission request; human-only decisions still require independent host attestation."],
      [
        "task.approve",
        "Decide one exact pending task approval using its approvalId. Node-specific payloads and all existing gates remain mandatory.",
      ],
      ["ticket.transition", "Request a Jira transition through the existing workflow gate."],
      ["ticket.comment", "Request a Jira comment through the existing workflow handler."],
      ["ticket.clone", "Request a Jira clone through existing approval safeguards."],
      ["ticket.duplicate.confirm", "Confirm a duplicate using existing approval safeguards."],
      [
        "mcp.callTool",
        "Call an upstream MCP tool; any native host confirmation is still required.",
      ],
    ],
  },
  {
    grant: "configure",
    operations: [
      ["config.set", "Update validated application configuration."],
      ["config.test", "Validate application configuration."],
      ["config.approveProject", "Approve an exact project configuration fingerprint."],
      ["vault.set", "Store a credential; never returns its plaintext."],
      ["vault.delete", "Remove a credential entry."],
      ["repo.add", "Register a local source repository."],
      ["repo.remove", "Remove a source repository configuration."],
      ["filter.save", "Save a ticket filter."],
      ["filter.delete", "Delete a saved filter."],
      ["filter.import", "Import filter data."],
      ["skill.save", "Save a workflow Skill."],
      ["skill.rebind", "Rebind a workflow Skill."],
      ["skill.delete", "Move a workflow Skill to trash."],
      ["skill.restore", "Restore a trashed workflow Skill."],
      ["skill.setDefault", "Set a default workflow Skill."],
      ["skill.setEnabled", "Enable or disable a workflow Skill."],
      ["skill.import", "Import a workflow Skill manifest."],
      ["applicationSkill.import", "Import an application Skill directory into managed storage."],
      [
        "applicationSkill.saveProvider",
        "Save an application Skill SDK profile; credentials stay in the Vault and never appear in the response.",
      ],
      ["agent.save", "Save an Agent manifest."],
      ["agent.delete", "Move an Agent to trash."],
      ["agent.restore", "Restore an Agent."],
      ["agent.import", "Import an Agent manifest."],
      ["agent.setEnabled", "Enable or disable an Agent."],
      ["agent.setSkillBinding", "Set an Agent Skill binding."],
      ["local-agent.import", "Import exact reviewed local Agent fields with a confirmation token."],
      ["local-agent.refresh", "Refresh an imported local Agent profile."],
      ["local-agent.remove", "Remove an imported local Agent profile."],
      ["skillRoot.save", "Save a validated application Skill root."],
      ["skillRoot.delete", "Remove an application Skill root."],
      ["skillRoot.rescan", "Rescan application Skill roots."],
      ["applicationSkill.grantTrust", "Grant exact reviewed application Skill trust."],
      ["applicationSkill.revokeTrust", "Revoke application Skill trust."],
      [
        "applicationSkill.prepareEnvironment",
        "Prepare an authorized application Skill environment.",
      ],
      [
        "applicationSkill.testTool",
        "Test an authorized application Skill tool under existing limits.",
      ],
      ["report.saveConfig", "Update the report output configuration."],
      ["logDownload.saveConfig", "Update log-acquisition configuration."],
      ["scheduler.setEnabled", "Enable or disable a scheduled service."],
      [
        "mcp.add",
        "Add an upstream MCP server. This is a trusted configuration capability, potentially enabling external processes.",
      ],
      ["mcp.update", "Update an upstream MCP server."],
      ["mcp.setSecret", "Store a secret for an upstream MCP server."],
      ["mcp.importConfig", "Import upstream MCP server configuration."],
      ["mcp.exportConfig", "Export redacted upstream MCP configuration."],
      ["mcp.remove", "Remove an upstream MCP server."],
      ["mcp.test", "Await an upstream MCP connection test."],
      ["mcp.reconnect", "Reconnect an upstream MCP server."],
      ["mcp.enableTool", "Enable an upstream tool."],
      ["mcp.disableTool", "Disable an upstream tool."],
      ["jiraMcp.saveConfig", "Configure the Jira MCP source."],
      ["jiraMcp.test", "Test the configured Jira MCP source."],
    ],
  },
  {
    grant: "maintenance",
    operations: [
      ["index.clear", "Clear a source index using existing generation safeguards."],
      ["skill.purge", "Permanently purge a trashed workflow Skill."],
      ["agent.purge", "Permanently purge a trashed Agent."],
      ["logDownload.delete", "Delete an acquired log artifact."],
      ["case.cleanup.create", "Create a backup-bound case cleanup plan."],
      ["case.cleanup.confirm", "Confirm an exact case cleanup plan."],
      ["case.cleanup.cancel", "Cancel a case cleanup plan."],
      ["dataLifecycle.workspaceCleanup.confirm", "Confirm exact workspace cleanup candidates."],
      ["dataLifecycle.workspaceCleanup.cancel", "Cancel exact workspace cleanup candidates."],
    ],
  },
];

export const EXTERNAL_OPERATIONS: readonly ExternalOperation[] = Object.freeze(
  groups.flatMap(({ grant, operations }) =>
    operations.map(([name, description]) => ({
      name,
      description,
      grant,
      inputSchema: schemas[name] ?? object({}, [], true),
      annotations: {
        readOnlyHint: grant === "read",
        destructiveHint: grant === "maintenance" || grant === "approve",
        openWorldHint: true,
      },
    })),
  ),
);

export function parseExternalGrants(value?: string | readonly string[]): ExternalGrant[] {
  const values =
    value === undefined
      ? []
      : typeof value === "string"
        ? value.split(",").map((v) => v.trim())
        : value;
  if (values.some((v) => !(EXTERNAL_GRANTS as readonly string[]).includes(v))) {
    throw new TypedError("E_VALIDATION", `权限必须是 ${EXTERNAL_GRANTS.join(",")}`);
  }
  return [...new Set<ExternalGrant>(["read", ...(values as ExternalGrant[])])];
}

const ajv = new Ajv({ allErrors: true, strict: false });
const validators = new Map(EXTERNAL_OPERATIONS.map((op) => [op.name, ajv.compile(op.inputSchema)]));

/** The external surface is an explicit business-operation allowlist, not arbitrary IPC. */
export class ExternalOperationRegistry implements IpcMainHandlePort {
  private readonly handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
  private audit?: AuditWriter;

  setAudit(audit: AuditWriter): void {
    this.audit = audit;
  }

  handle(channel: string, listener: (event: unknown, payload: unknown) => unknown): void {
    if (this.handlers.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
    this.handlers.set(channel, listener);
  }

  list(grants: readonly string[], actor?: ExternalAuditActor): ExternalMcpTool[] {
    return EXTERNAL_OPERATIONS.filter(
      (op) => grants.includes(op.grant) && this.handlers.has(op.name) &&
        (actor === "desktop" || !desktopTicketChat.has(op.name)),
    ).map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    }));
  }

  async call(
    name: string,
    input: Record<string, unknown>,
    actor: ExternalAuditActor,
    grants: readonly string[],
  ): Promise<unknown> {
    const operation = EXTERNAL_OPERATIONS.find((op) => op.name === name);
    const handler = this.handlers.get(name);
    if (!operation || !handler || (desktopTicketChat.has(name) && actor !== "desktop"))
      throw new TypedError("E_CHANNEL_UNKNOWN", `未公开的操作: ${name}`);
    if (!grants.includes(operation.grant))
      throw new TypedError("E_PERMISSION", `操作需要 ${operation.grant} 权限`);
    assertIpcPayloadSchema(input);
    assertJsonSize(input, MAX_IPC_PAYLOAD_BYTES, "外部请求");
    if (!validators.get(name)!(input))
      throw new TypedError("E_VALIDATION", ajv.errorsText(validators.get(name)!.errors));
    if (name === "task.create" && input.execution !== undefined) {
      const execution = input.execution as { mode?: unknown };
      if (execution?.mode !== "manual" && execution?.mode !== "analysis-only" && !grants.includes("automatic")) {
        throw new TypedError("E_PERMISSION", "自动执行需要 automatic 权限及逐任务授权策略");
      }
    }
    if (name === TICKET_CHAT_CHANNELS.get) {
      // Active desktop streaming uses bounded snapshot reads; do not add two audit rows per poll.
      const result = await handler(undefined, input);
      assertJsonSize(result, MAX_IPC_RESPONSE_BYTES, "外部响应");
      return result;
    }
    // Polling must not append to the very task timeline it is trying to drain.
    const targetTaskId = typeof input.taskId === "string" ? input.taskId : undefined;
    const taskId = operation.grant === "read" ? undefined : targetTaskId;
    const auditPayload = {
      operation: name,
      ...(operation.grant === "read" && targetTaskId ? { targetTaskId } : {}),
    };
    this.audit?.append({
      actor,
      action: "external.operation.requested",
      taskId,
      payload: auditPayload,
    });
    try {
      const result = await externalOperationAuthority.run({ actor, grants: [...grants] as ExternalGrant[] },
        () => runWithAuditActor(actor, () => handler(undefined, input)));
      assertJsonSize(result, MAX_IPC_RESPONSE_BYTES, "外部响应");
      this.audit?.append({
        actor,
        action: "external.operation.completed",
        taskId,
        payload: auditPayload,
      });
      return result;
    } catch (error) {
      this.audit?.append({
        actor,
        action: "external.operation.failed",
        taskId,
        payload: { ...auditPayload, code: error instanceof TypedError ? error.code : "E_INTERNAL" },
      });
      throw error;
    }
  }
}
