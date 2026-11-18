# External Workflow API and CLI

> Implementation snapshot: runnable examples and current-behavior notes describe the
> 2026-10-28 development workspace. Its external-host, CLI/MCP, Agent and runtime
> changes are separate from this documentation commit; check their implementation
> commits before treating these commands as shipped. Target platform contracts below
> remain unimplemented regardless of that snapshot.

> Reading boundary: **Host Ownership through Verification Boundary describe the
> current compatibility API**, including runnable CLI commands and the stdio MCP
> facade. **Target Application Contract and Three-Entry Parity describe approved
> architecture, not implemented or registered operations.** The target source of
> truth is [Workflow platform architecture](../architecture/workflow-platform-architecture.md),
> maintained by the main architecture workstream. This document does not create it.

The external stdio MCP server and CLI use the same application handlers, TaskRegistry,
Agents, task approvals, TaskEffects and audit records as the desktop GUI. They do not
implement another repair or log-download path.

## Jira Fix M1

`jira-fix@1` is opt-in, local-hosted analysis. It does not start the legacy task workflow.
Mounted GUI and CLI query the same owner. Their transports keep independent grants.

- `fix.start({ticketKey, commandId})` requires `control` and `read`. It returns a durable task summary, not a successful analysis. Retrying with the same subject/key and payload reuses the first task; a different ticket conflicts. The host chooses the source, evidence and analysis backend; no client paths, credentials, provider settings or write tools are accepted.
- `fix.list({ticketKey?})` returns the most recent 100 matching summaries. `fix.snapshot({taskId})` returns phase, revision, event high-water mark and available report/digests or bounded error. `fix.events({taskId, after?, limit?})` returns events, nextCursor and highWatermark; these three operations require only `read`. A client follows via snapshot plus durable events, not by rerunning the agent. A watch reaching a terminal phase is not necessarily a successful analysis (inspect `phase`).
- `analyzed` means the analysis stage completed; `blocked` means a prerequisite was not satisfied. No worktree, Git commit, push, Jira comment, transition or repair approval is part of this flow. Unsettled runs at owner restart become interrupted, not replayed. No multi-turn chat, attach shell or write actions in M1.

**Evidence scope.** On explicit start the owner reads the exact Jira ticket and its live attachment inventory via its configured Jira REST reader. All attachments must be non-empty UTF-8 `.log` / `.txt` files, at most 8, 256 KiB each, 512 KiB total, also subject to the host's smaller download/confirmation budgets. Mixed/unsupported files block the run before analysis; never follow ticket-body links or take client-supplied paths. Bytes are checked against inventory length, hashed and staged privately. Normal completion, errors and cancellation clean up the temporary stage; a hard process kill may leave a private staging directory. Public reports contain verified references and fixed diagnostic categories rather than raw log content. Missing or locked Jira credentials block rather than downgrade the Vault. Desktop can use its existing OS-protected Vault; attaching a desktop to a headless owner does not unlock that owner's Vault.

**Analysis backends.** By default no model receives ticket contents. Offline analysis is conservative: it handles a single supported Java crash log with verifiable fatal header, exception and source frame; it does not claim a business root cause, device reproduction, or general ANR diagnosis. A trusted operator may select a **local inference service** when starting the owner by setting both `MX_AGENT_FIX_MODEL_PROVIDER` (ID in `llm.providers`) and `MX_AGENT_FIX_MODEL_ORIGIN` (canonical origin, e.g. `http://127.0.0.1:12345`). The configured OpenAI-compatible API must use literal loopback, an explicit model, and the dedicated credential reference `vault://jira-fix-local-model`; provision only that model credential in the owner Vault. Both unset means offline. A partial, invalid, or changed binding never silently falls back. The service receives ticket text and supported logs for evidence-linked JSON stages; enable only for an approved **local** inference service, not a relay. No model tools, CLI provider or cloud fallback. Mapping, binary/archived evidence, ANR specialization and video are not enabled in this flow. Local fixture verification does not qualify any real model or Jira deployment.

## Jira Fix M2

M2 adds control over the same read-only analysis, **not** permission to repair or to write to Jira or Git.

- **Attach / reconnect.** `jira-agent fix attach TASK_ID` follows a snapshot and paged events from the owner. In a TTY it shows the exact commands offered at the displayed revision; Ctrl-C or `detach` disconnects without cancelling. With `--json`, attach is an observer, like `fix watch`: stdout contains NDJSON frames `{taskId,snapshot,events}`. Persist `events.nextCursor` after processing each page, then pass `--after N`. A temporary disconnect after initial attachment retries **reads** within `--timeout-ms` (default five minutes); initial host absence, invalid cursors and authorization errors are not permission to retry writes. A cursor beyond the task's watermark is rejected: check the task ID and snapshot before starting a fresh read.
- **Ordinary input.** Start with `--review` (API: `reviewBeforeFetch: true`) to enter `needs_input` **before** any evidence fetch. Omit it to keep the original start behavior. The option is part of the start command's idempotency check. `fix.answer` (`control`) may continue the read or stop it without downloading. This is not a model permission.
- **Permission.** When local inference is configured, the host verifies the evidence and enters `needs_permission` before sending it. `fix.permit` needs the caller's `approve` grant **and** an explicit native decision in the desktop owner's window. Returning from the native dialog without deciding does not consume the request; confirming a denial stops the analysis. A headless owner (including an attached GUI) cannot attest either decision: the request stays pending until expiry or explicit cancellation. No CLI flag, TTY or generic AgentRun command provides attestation.
- **Binding / conflicts.** Both responses require `{taskId,commandId,expectedRevision,requestId,requestRevision,intentHash,decision:boolean}`. Obtain these from the current snapshot (`revision`, `pending.requestId/revision/intentHash`); also inspect the prompt, expiry, `canRespond` and confirmation mode. Never substitute a fresh revision automatically. Pending decisions expire after 90 seconds or earlier if the parent run terminates. A stale version, consumed request or mismatched digest conflicts. Replaying an accepted command under the same authorized subject with identical content returns its stored receipt, not a second action. For a safe retry after response loss, scripts should choose `--command-id` **before** sending.
- **Cancellation / restart.** `fix.cancel({taskId,commandId,expectedRevision})` needs `control`. Its receipt contains the accepted revision, not a rollback guarantee. Observe the terminal snapshot: `cancelling` is not `cancelled`, and unconfirmed termination is `interrupted`. Owner crash recovery invalidates old pending requests and never reruns this analysis automatically. A new attempt requires an explicit start with a new ID.

```sh
jira-agent fix start MX-123 --review --command-id analysis-01
jira-agent fix attach TASK_ID                       # interactive terminal
jira-agent fix show TASK_ID --json                   # inspect revision and pending binding
jira-agent fix answer TASK_ID --revision N --request REQUEST_ID --request-revision R \
  --intent DIGEST --decision yes --command-id answer-01
jira-agent fix watch TASK_ID --after N --json         # N here is the last event cursor
```

## Jira Fix M3

`fix.writePlan` / `fix.writeStatus`（read）与 `fix.writeExecute`（approve + owner 原生确认）在同一宿主校验；分析快照不等于写入回执。见[受控写操作、启用条件和恢复边界](jira-fix-controlled-writes.md)。

## Jira Fix M4

`conversation.create/list/get/send/archive` 共享会话账本。`list/get` 是分页查询；`create/send/archive` 使用 commandId 去重，send/archive 还需要准确的会话 expectedRevision。send 的接纳回执不代表已回答。模型线程与历史接续不同，聊天不授权或执行任务动作。见[命令参数、权限与恢复](jira-fix-conversations.md)。


## Host Ownership

One process owns each `MX_AGENT_HOME`. A running desktop application can serve external
clients. Without the GUI, start a persistent foreground host in a separate terminal:

```sh
jira-agent host start --allow control,approve,configure,automatic
```

The process prints one JSON readiness record. It remains running across CLI commands
and MCP client sessions. `jira-agent host status` inspects it; `jira-agent host stop`
requests safe headless shutdown. SIGINT/SIGTERM also request shutdown. An admitted
operation and any in-flight task node must settle before the owner is released.
Shutdown is not a force-kill or rollback guarantee.

With no grants, `host start` is passive: no task restoration, scheduler startup, MCP
watcher, credential migration or automatic MCP subprocess startup. Local reads remain
available; remote MCP reads require an active/configured host. Giving either transport
`control` enables normal recovery and background services, just as desktop startup does.
Existing recovery rules still preserve approvals and block unknown write outcomes.

Desktop external access is read-only by default. Set `MX_AGENT_CLI_GRANTS` and
`MX_AGENT_MCP_GRANTS` before launching the GUI to grant additional access. A second headless
owner on the same home fails with `E_CONFLICT`. A desktop may attach to the existing owner
with its own desktop grants; it cannot take over the live owner or lend a headless owner
its native confirmation dialog. After owner replacement, reopen an attached desktop so it
authenticates the new instance. A definitely dead local PID can be reclaimed transactionally.

## Transport and Permissions

The host uses an authenticated local Unix socket or Windows named pipe, not a public
TCP listener. Connection metadata and separate CLI/MCP tokens are in
`<MX_AGENT_HOME>/runtime-host/owner.json`. On Unix, the directory is mode 0700 and the
file is mode 0600. Tokens are never returned by status, tools or CLI output. Processes
running as the same OS user remain inside the local trust boundary; this is not a
multi-user authentication service or a remote network API.

Grants are independent, with `read` always present:

- `read`: task/ticket queries, timeline, catalogs, redacted configuration and logs.
- `control`: create/control tasks, queue, pull/import tickets, synchronize/index sources,
  export reports and local diagnostics.
- `approve`: submit exact task decisions and existing gated Jira/MCP operations.
- `automatic`: additionally delegate automatic execution when creating a task. Requires
  `control` and a valid per-task execution policy; it does not manufacture that policy.
- `configure`: trusted administrative configuration, credentials, Skills, Agents and
  upstream MCP servers. This can enable external processes and is not a read permission.
- `maintenance`: selected existing cleanup/purge operations with their existing guards.

Only an explicit operation catalog is callable. The caller cannot choose an IPC channel
outside it or supply its own actor, grants or gate authority. Discovery on MCP lists only
operations allowed by both the host and facade. Request arguments never elevate grants.
CLI/MCP audit actors remain distinct from desktop human decisions.

Native directory pickers, opening OS paths, upgrade activation/native cleanup approval,
renderer log ingestion, arbitrary URL downloads, and raw event subscriptions are not
external operations. Their absence does not bypass their original host restrictions.
Log acquisition is driven through `task.create` and its log-authorization checkpoints,
so the existing log-download Agent still selects and downloads only authorized logs.

## CLI

Requires Node.js 22.5 or newer (`node:sqlite`). All external commands output JSON;
`task watch` outputs newline-delimited JSON pages. Errors go to stderr with a nonzero
exit status. `--json` is an output flag; `--params` supplies inline JSON arguments.

```sh
jira-agent operations
jira-agent ticket import MX-123
jira-agent task create MX-123
jira-agent task list --ticket MX-123
jira-agent task get TASK_ID
jira-agent task timeline TASK_ID --after-id 0 --limit 100
jira-agent task watch TASK_ID --timeout-ms 300000
jira-agent task approve TASK_ID --approval APPROVAL_ID --decision approve --input decision.json
jira-agent task pause TASK_ID
jira-agent task resume TASK_ID
jira-agent task take-over TASK_ID
jira-agent task abort TASK_ID --reason "Stop requested"
jira-agent queue status
jira-agent report export --task TASK_ID --format md
jira-agent diag export
```

`task create` is manual by default. Automatic execution uses the existing exact
`TaskExecutionOptions` contract, including repository, branch, allowed files, log mode,
confidence/duration, commit/push and optional Jira transition scope:

```sh
jira-agent task create MX-123 --execution execution-policy.json
```

Every catalogued operation, including configuration, source indexing, Agent/Skill
management and upstream MCP management, is also callable through the generic command:

```sh
jira-agent call config.get --params '{"scope":"user"}'
jira-agent call config.set --input config-update.json
jira-agent call task.approve --input approval.json
jira-agent call task.receipts --params '{"taskId":"TASK_ID","cursor":0,"limit":50}'
jira-agent call ticket.receipt --params '{"idempotencyKey":"JIRA_MUTATION_KEY"}'
jira-agent call vault.set --input -
```

`--input -` reads JSON from stdin, keeping credentials out of argv. Payloads follow the
existing [IPC contract](ipc-protocol-spec.md); core workflow schemas are also included
in operation discovery. Unknown flags, malformed JSON and invalid core payloads fail
before the business handler executes.

`task.receipts` and `ticket.receipt` are implemented compatibility reads (2026-10-30),
also exposed as same-name MCP tools and secure GUI IPC. The former paginates the
original workflow ledger across attempts, including historical and no-Agent tasks;
the latter reads the original Jira mutation journal by exact namespace/key without
network or credential access. Results omit raw requests, private results and paths.
Consumed Gate proof is diagnostic, never a bearer grant. Historical approval/time
gaps stay explicit, pending remains `outcome_unknown`, and reads never authorize,
reconcile or resend a write. A missing journal record is not permission to retry.
See [AgentPort receipt contracts](agent-port-spec.md#4-能力与未知副作用). These reads
are not the target general-purpose `CommandReceipt` service described below.

`mcp list` and `skill list` retain an offline catalog fallback without starting a task
runtime. Mutating commands and report/diagnostic exports require a host. Upstream
`mcp test` is awaited and failures no longer report success before completion.

## External MCP

Start the application host first, then configure an MCP client:

```json
{
  "mcpServers": {
    "workflow": {
      "command": "jira-agent",
      "args": ["mcp", "serve"],
      "env": { "MX_AGENT_HOME": "/absolute/path/to/application-home" }
    }
  }
}
```

`mcp serve` is a stdio facade, not another host. Stdout contains newline-framed UTF-8
JSON-RPC only; application diagnostics use stderr. It supports initialize/initialized,
ping, tools/list, tools/call and notifications/cancelled. Negotiated versions are
2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05. Protocol errors and tool execution
failures remain distinct. Frames, outstanding requests and output queues are bounded.

Read-only is the facade default even if the host has more grants. To delegate task
control, both the host and facade must opt in:

```sh
# Host terminal, grants are independent between CLI and MCP.
jira-agent host start --allow control,approve,configure --mcp-allow control

# MCP client's command/args, or a protocol-aware stdio client.
jira-agent mcp serve --allow control
```

Approvals and automatic execution require additional explicit grants on both sides.
Do not grant `approve`, `automatic` or `configure` to an external model unless that
delegation is intentional. Cancelling an MCP request stops waiting for its response;
it does not mean a task was aborted or an admitted write was undone. Use `task.abort`
and query task state to observe settlement. A timeout/disconnect is not permission to
resend an unknown write; the facade never retries one automatically.

## Vault Boundary

Node cannot unwrap the desktop's Electron safeStorage key. Connect to the GUI host to
reuse those credentials. Headless mode does not create or downgrade a master key by
default. `--allow-file-vault` explicitly enables the existing file-key backend for a
separate headless home; its key is mode 0600 but is not OS-keychain protected. This flag
cannot decrypt or replace an existing GUI-protected key. Prefer the GUI host when OS
credential protection is required.

## Verification Boundary

Local protocol/permission tests and compiled subprocess smoke tests establish local
transport behavior. They do not establish real Jira/provider authentication, external
client compatibility, Windows pipe ACL qualification, or production write acceptance.

## Target Application Contract (Approved, Not Current API)

The [platform architecture](../architecture/workflow-platform-architecture.md) defines
an application layer shared by GUI, CLI and MCP adapters. Existing CLI commands,
`ExternalOperationRegistry`, IPC handlers and DTOs are compatibility adapters during
migration, not the definition of this future contract. The names below describe
target application semantics; they are not newly registered tools, CLI commands or
IPC channels. No public listener, multi-tenant service or network deployment is added.

### Module-Contributed Operation Definitions

Each business module contributes transport-neutral `OperationDefinition` values to
the application catalog. An operation must not extend an MCP tool type, depend on
Electron IPC DTOs, or take a renderer event as business authority. Transport adapters
translate requests, responses and errors at the boundary; they do not own business
rules or duplicate implementations.

The target shape follows architecture §4.1; it is not a source API:

```ts
interface OperationDefinition {
  name: string;
  version: number;
  kind: "command" | "query";
  inputSchema: SchemaRef;
  outputSchema: SchemaRef;
  errorSchema: SchemaRef;
  requiredCapabilities: CapabilityRequirement[];
  effects: EffectDeclaration[];
  interactionTypes: InteractionTypeRef[];
  completion: "immediate" | "activity";
}
```

Schema, capability, effect and interaction references here are neutral application
contracts, not imports from MCP or shared-ipc. Every definition must provide:

- Complete, resolvable input, output and application-error schemas, including nested
  fields, required/optional fields, bounds, unions, redaction and compatibility rules.
  A permissive `{}` fallback is not a complete business schema. Async acceptance,
  pending work, successful results and terminal failures must be distinguishable.
- An explicit operation version and schema evolution policy, independent of the MCP
  negotiated protocol version and IPC envelope version. Adapters must preserve the
  meaning of the selected operation version.
- Declared effects, including affected resource scope, local mutation, external
  writes, destructive behavior and retry/reconciliation constraints. MCP annotations
  are projections of these declarations, not authorization or execution guarantees.
- Required authority through `requiredCapabilities` and policy, including grants,
  resource scope, actor/decision requirements, delegated execution policy and gates.
  An Interaction additionally declares `requiredAuthority`. The application checks
  authority on admission and again at the protected effect boundary; DTO fields
  cannot grant it.

The host explicitly registers module definitions and handlers, checking conflicts,
dependencies and versions. Adapters derive their operation surfaces from that source.
GUI-specific views must have generic schema input/interaction/result coverage, so a
new business operation does not become unavailable merely for lack of a custom page.

### Static Catalog Versus Effective Capabilities

The static catalog describes module-contributed operation definitions and versions,
including capabilities unavailable in a particular session. Effective capabilities
are a separate, current evaluation for the authenticated caller: host/facade grants,
resource permissions, policy, credentials, runtime availability and current state.
Unavailable operations need structured reasons and applicable restrictions; catalog
membership never grants execution rights. Sensitive discovery metadata remains
permission-filtered, and every call is rechecked because discovery can become stale.

Current `jira-agent operations` prints the static catalog, while host/MCP discovery
filters by registered handlers and grants. Neither behavior is the target effective
capability model, nor evidence that complete schemas or any operation family below
already exist.

### Commands and Durable Receipts

A mutating application request uses the architecture's `CommandEnvelope` carrying
`commandId`, `operation`, `schemaVersion`, `input` and `correlationId`, plus
`subjectRef`, `expectedRevision` and `causationId` where applicable. The receiving
side computes `payloadHash` using versioned canonicalization that binds operation,
schema version, subject, revision and input, and persists it in the receipt. A
client-supplied hash is not a substitute for receiver computation or authority.
`expectedRevision` binds the affected resource or intent revision; operations on a
versioned subject must require it. A create or non-revisioned command specifies its
absence rule explicitly, rather than silently disabling concurrency checks. Actor
identity and effective authority come from a trusted `ActorContext`, not from input.

The receiving application durably records a `CommandReceipt` and the admission or
rejection decision. For admitted commands, receipt creation, deduplication and the
initial state/event or scheduling record are atomic within the receiving service's
consistency boundary, before effects execute or an acceptance response is sent;
unrelated modules need not join that transaction. The receipt exposes `commandId`,
`payloadHash`, `admission` and applicable `activityRef`, `interactionRefs`, `resultRef`
or typed `error`. The durable admission record binds operation/version, revisions,
resolved actor and timing; references lead to current results without confusing
receipt acceptance with activity completion.

- Deduplication is scoped to the application owner and authorized principal. The
  same `commandId` with the same operation/version, hash and revision binding returns
  the existing receipt without executing again, including after reconnect/restart.
  Reuse with different bound content is a conflict, not another command.
- Revision validation applies to initial execution; replay reads the original
  receipt instead of failing merely because that command already changed revision.
  Reading a receipt still requires current access to its resource and result.
- Accepted/running is not completed. Receipts and linked activities expose the
  eventual result or failure. Transport `requestId`, JSON-RPC id, audit entries and
  existing task-effect records are not substitutes for a general command receipt.
- After timeout/disconnect, query the receiving side by `commandId`; do not send a
  new command identity for an unknown write. Receipt retention/expiry must be
  explicit so a missing record never silently authorizes a replay.
- A receipt is not an exactly-once guarantee for an external system. Unknown external
  outcomes retain effect evidence and require reconciliation rather than blind retry.

### Persistent Interactions

The target `interaction.list`, `interaction.get` and `interaction.respond` semantics
cover durable business interactions, including those outside TaskRunner. An
`Interaction` survives restart and carries `id`, `subjectRef`, optional execution
link, `kind`, `requestSchema`, `responseSchema`, `revision`, `intentHash`,
`requiredAuthority` and `state`. Schema versions and expiry policy are explicit,
with `expiresAt` where applicable; a missing timestamp cannot silently remove an
expiry required by policy. Durable records retain creation/consumption evidence.
List/get are permission-filtered, paginated reads; responding requires separate,
current permission on that exact subject.

Kinds have different meanings and cannot be collapsed into a generic approve flag:

- **Selection** chooses among schema-constrained inputs. Changing the intended
  operation creates a new intent/revision and invalidates approvals for old content.
- **Feedback** supplies corrections or observations; it does not grant write authority.
- **VERIFY** records human acceptance and supporting evidence for the exact execution,
  artifacts and environment. Automated check results alone are not human VERIFY;
  acceptance is neither a safety approval nor delegated execution authority.
- **Safety approval** authorizes only the exact effects, scope and intent reviewed,
  subject to its required actor, policy and expiry. It is not implied by the other kinds.

A response binds the interaction identity, expected `revision`, `intentHash` and
schema-valid answer in a command. The receiver atomically rechecks pending status,
expiry, authority, revision and intent, consumes the interaction once, and records
the response/receipt before resuming dependent work. Expired, superseded, cancelled
or already-consumed interactions cannot authorize another effect. An identical
command replay returns its receipt; another response cannot consume it again.
Persisted list/get exposes pending/resolved/expired/invalidated state, with reasons
for cancellation or supersession, rather than relying on a transient GUI card.
CLI may prompt or submit structured responses; MCP returns an interaction reference
and response schema without requiring an optional MCP interaction extension.

### Activities, Events and Cancellation

Target `activity.get`, `activity.events` and `activity.cancel` semantics apply to
all long-running application work, not only tasks. Acceptance returns an
`activityRef`; get returns a durable snapshot with revision, state, timestamps,
interaction/artifact links and a typed result or error. Queued/running/waiting and
cancellation-requested are nonterminal. Succeeded, failed and cancelled are explicit
terminal outcomes; failure must not look like indefinitely pending `null`, and
terminal results do not revert to running on restart. Interrupted and outcome_unknown
remain distinguishable recovery/outcome states, not invented success or safe retry.
Business delivery results and management status remain separate, including partial
success such as Git delivered but Jira update outstanding.

Events are durable, ordered within their declared activity scope, paginated and
resumable with an opaque cursor and high-watermark. Consumers can deduplicate replay,
recover after reconnect and find terminal state even without a live subscription.
Retention or an invalid/expired cursor yields an explicit gap/resync result, not a
misleading empty success. Event and snapshot reads use the same resource authority.

`activity.cancel` records a cancellation request with a receipt. Capability/state
checks may reject an unsupported cancellation. An accepted request is not proof of
business abortion, rollback or a cancelled terminal state: already-admitted writes
must settle and the activity may still succeed or fail. MCP request cancellation,
CLI interruption and renderer unsubscribe only end transport waiting. Business
cancellation is a separately authorized action; clients query the activity until its
actual outcome is known. Unknown effects remain reconciliation-required.

### Explicit Workflow Branches and Outcome Reports

The [platform architecture](../architecture/workflow-platform-architecture.md) §7.4-7.6
is authoritative for target branch semantics. Missing logs, required input, plan
revision, validation failure, partial delivery and unknown writes are durable,
explicit branches, not inferred from a chat message or transport error. Activity
snapshots/events expose branch identity/revision, reason and source execution,
interaction/effect references and permission-filtered legal continuations. GUI,
CLI and MCP respond through the same version-bound application commands; they
cannot choose an arbitrary restart node or edit the execution cursor.

- Missing logs distinguish absence, permission denial and acquisition failure.
  Supplying authorized inputs or importing controlled artifacts can continue the
  flow; proceeding without logs requires an explicitly permitted branch/decision.
- New input or plan versions invalidate affected downstream completion conditions
  and approvals. Old responses and checks cannot satisfy a new repair iteration.
- Validation failures distinguish code defects, environment failures, cancellation,
  insufficient evidence and unknown effects. Only proven-safe checks may use bounded
  retries; unknown writes use read-only reconciliation, never ordinary write retry.
- Partial delivery lists completed, pending, failed and unknown outcomes separately.
  Continue only the incomplete safe work; ending a run as partial is not full success.
  Terminal runs require a linked remediation flow, not an implicit resume.
- All admitted runs persist an outcome/report obligation on failure, settled abortion
  or partial completion as well as success. Clients can read the same redacted outcome
  summary, report status, artifact and unresolved-item references. A report-generation
  failure is separate from the primary business result and remains recoverable.

Reconciliation must distinguish proven completion, authoritatively proven no effect
and still-unknown/conflicting evidence. A missing lookup is not proof of no effect;
even proven non-application uses the module's dedicated recovery decision, not an
automatic pending/retry reset. New command IDs, attempts, approvals or transports
cannot clear an unknown-effect barrier. Interim reports during waiting/reconciliation
remain explicitly provisional and never establish final success.

These are target schemas and behavior, not newly registered tools or runnable CLI
commands. Existing task APIs and retry restrictions remain the compatibility behavior
until the platform contracts and branch handlers are implemented and verified.

### Artifact References and Controlled Transfer

An `ArtifactRef` identifies an application-owned or explicitly imported artifact,
not an arbitrary filesystem path. Its core metadata includes immutable identity,
`type`, `schemaVersion`, `digest` with algorithm, `size`, `producerExecutionRef`,
`provenanceRefs` and `classification`. Typed metadata also describes display/file
name, media type, creation time, source and producing operation/version,
command/activity and task where applicable, plus access/retention rules. Knowing an
id or digest grants no access.

Target artifact list/get/read/import/export operations recheck authority and content
identity, enforce bounded reads/streams and validate imported type, size and digest before
publishing a reference. Provenance must distinguish imported data from generated
results. Export uses an authorized destination handle or configured root, with
containment, symlink, overwrite and effect checks. Any host path retained for display
or compatibility is not a reusable read/write capability. Arbitrary caller-supplied
paths are not the application contract, and vault secrets are not exportable artifacts.

## Three-Entry Parity (Target)

Under equivalent authenticated identity, resource scope, grants and policy, GUI,
CLI and MCP must expose equivalent business capability and outcomes through the same
application operations. This includes configuration/business inputs, selection,
feedback, VERIFY, permitted safety decisions, activity recovery and artifact transfer.
Equivalent capability does not require identical widgets, tool names or transport
framing. Permission denial and unavailable-capability reasons must remain consistent.

CLI and MCP do not automatically become `human`, even with `approve`; a GUI request
also cannot self-assert human authority. When a policy requires a human decision,
the application must validate a trusted responder and intent-bound decision proof.
A non-GUI completion path must support that requirement without trusting a boolean,
actor label or model-generated claim. An unattended model still fails closed if it
lacks the required authority; parity does not weaken approval or vault boundaries.

Directory pickers, OS open/reveal and similar desktop conveniences may remain
GUI-only. The business input, approval or artifact operation behind them must have
a structured, authorized non-GUI path; a modal, native confirmation dialog or save
picker cannot be the only way to finish a business workflow.

## Current Compatibility Gaps (Not Fixed by This Document)

Application Skill executions now have their own implemented durable operations,
separate from the generic activity migration below. See
[Unified Application Skills](../architecture/unified-application-skills.md) for
the exact import/invoke/run/get/events/cancel/artifact/Profile contract and grants.
This does not close unrelated workflow/report/maintenance parity gaps.

- **Report destination schema:** `handlers.ts` currently accepts optional `destDir`
  within the validated report root. The `report.export` schema in
  `external-operations.ts` declares only `taskId`, `format` and `fileName`, rejecting
  `destDir` as an additional property. The IPC inventory now reflects the actual
  `destDir?` input and synchronous `{ path, fileName }` result; the external schema
  still needs implementation changes.
  Default CLI export remains available; explicit destination input is not currently
  a consistent three-entry contract. This is a schema/adapter repair, not permission
  to accept arbitrary paths or a claim that ArtifactRef transfer is implemented.
- **Non-task asynchronous outcomes:** some existing jobs return a `jobId` and report
  failure only through transient `task.progress`. For example, duplicate-search
  results are held in memory and `ticket.duplicate.result` returns `null` both while
  pending and after failure (also for an unknown/lost job). A successful launch is
  not successful completion, and `task.timeline.get` does not supply durable outcomes
  for every non-task job. Durable terminal failure/pending distinction and generic
  activity get/events/cancel remain migration gaps; an awaited `mcp.test` does not
  establish that all asynchronous operations have this property.
- **Native confirmation:** upgrade/cleanup and some import/export flows still rely
  on host-native confirmation or picker callbacks and are excluded or unavailable
  externally. Their fail-closed guards must remain until a trusted, scoped non-GUI
  interaction/transfer path exists. Grants or `confirmed: true` cannot replace that
  proof. These are unresolved parity gaps, not a GUI-only exemption for business
  approval or a reason to expose currently blocked maintenance operations.
- **Contract migration:** existing grants, filtered discovery, task approvals,
  timeline and effect safeguards are current behavior, not evidence of complete
  OperationDefinitions, command receipts, generic interactions/activities or
  ArtifactRefs. New operation families require implementation, adapter registration
  and contract/security validation before being documented as runnable.
