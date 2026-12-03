# Unified Application Skills

This contract extends the original Python-first Application Skill design. It does
not merge Application Skills with pipeline-bound Node Skills, and does not turn a
Markdown instruction into executable shell code.

For the current user-facing sequence, see [Project Functional Flows](project-functional-flows.md).
[The platform architecture](workflow-platform-architecture.md) separately identifies
the implemented owner-host/Skill boundary and the still-targeted generic workflow
engine; this Skill contract does not claim the latter has been delivered.

## Ownership and Entrances

One owner host per `MX_AGENT_HOME` owns the catalog, snapshots, trust, interpreters,
prepared environments, executions and artifacts. GUI IPC, CLI and stdio MCP use
the same registered application operations. A short-lived CLI command or MCP
connection does not own an accepted Skill run.

A GUI can attach to an existing authenticated host without creating another
runtime or borrowing CLI credentials. Desktop, CLI and MCP have separate tokens
and grants. Closing an attached GUI leaves the host intact. Closing the final
window of a desktop owner keeps that owner running; explicit application exit
drains work and releases ownership. This is not a separately supervised daemon.

Headless desktop access is read-only by default. To allow an attached GUI to
configure and execute Skills, explicitly set `MX_AGENT_DESKTOP_GRANTS` on the host.
The existing `--allow` and `--mcp-allow` flags control CLI/MCP grants independently.
Headless mode does not downgrade an OS-protected Vault. `--allow-file-vault` permits
the explicit file-key backend; it cannot decrypt or replace a GUI-protected key.

## Packages and Import

Built-in and imported packages share the standard package layout:

```text
SKILL.md
skill.json                 optional declared Tool extension
scripts/
references/
assets/
requirements.txt           optional pinned Python requirements
```

`applicationSkill.import` copies an explicit absolute host directory into managed
storage, validates it, publishes atomically, and registers a read-only Root. It
preserves binary assets and does not execute scripts or install dependencies.
Existing package namespaces and conflicting standard identities are not silently
overwritten. Symlinks, hard links, special files, escapes and non-portable path
components are rejected. Import is bounded to 2048 files, 256 directories, depth
16, 50 MiB per file and 200 MiB total.

Directory import is supported; archive/URL installation is not implemented.
A package without `skill.json` may provide instructions/resources, but does not
acquire an executable Tool. Compatibility warnings distinguish that from failure.

Built-in resources are shipped in both Electron resources and the relocatable CLI
bundle. `jira-log-downloader` uses a fixed host bridge to the packaged canonical Jira-agent Python JSON adapter (not an alternative native downloader); `offline-report` is an
offline Python example that reads its bundled reference and template and produces
an artifact. Built-ins do not receive implicit script trust.

## Invocation and Tool Execution

`applicationSkill.invoke` runs an Agent using one request-scoped Skill activation.
It can use the configured model Tool Loop or an explicitly selected SDK Profile.
It does not mutate a persistent Agent binding. The host limits catalog/loading to
the selected package; scripts still require current trust and prepared runtimes.

The current invocation path preflights every declared Tool before its first model
turn, even if the model ultimately uses only instructions. Packages declaring
scripts therefore require their Tool environments and grants to be ready for
`invoke`; instruction-only packages without declared Tools do not. Direct
activation/resource inspection is a separate read path, not an implicit execution.

`applicationSkill.runTool` executes one explicitly declared Tool without a model.
The operation does not accept a model Profile or arbitrary executable/command.
Both return a durable run receipt, not a claim of successful completion.

Tool declarations use `schemaVersion: 1`, a `scripts/*` entry, and input/output
JSON Schema. Optional fields are:

- `runtime`: `python` (default), `node`, or `shell`.
- `args`: literal argv values after the fixed script entry.
- `inputMode`: `json-envelope` (default), `json`, or `none`.
- `outputMode`: `json-envelope` (default), `json`, or `text`.
- `capabilities` and `idempotent`: existing explicit authorization/recovery flags.

No mode passes a generated command string to a shell. Plain JSON/text output does
not invent Artifact Handles. Envelope outputs declare artifact-relative paths,
which the Runner validates before issuing handles.

Python uses its existing explicit interpreter, venv and hash-locked offline
dependency preparation. Node/Shell use explicit absolute `runtime.node` and
`runtime.shell` interpreters, require `externalProcess` authority and explicit
preparation, and bind interpreter content/configuration into trust. Node currently
supports dependency-free packages; declared third-party dependencies fail with
`E_SKILL_DEPENDENCIES_UNAVAILABLE` rather than implicitly running npm. Shell is
unsupported on Windows. The container backend remains Python-only and does not
fall back to host execution. Trusted-local processes are not an OS sandbox.

## Provider Configuration

SDK Profile selection is separate from `llm.default`. `invoke.profileId` selects
an enabled Profile; omission uses the configured default. The host captures the
selected ID, revision and configuration hash before queueing and rejects a changed
Profile at dispatch. Model transport synchronization cannot overwrite SDK Profiles.

`applicationSkill.listProviders` exposes only public selection metadata.
`applicationSkill.saveProvider` configures a Codex/Claude SDK Profile and requires
`configure`. API keys are written only to the Vault and never returned or stored
in Profile JSON. Existing credentials can be preserved or explicitly referenced.
Model transport IDs cannot be overwritten as SDK Profiles.

SDK execution uses request-scoped providers and application-owned config homes.
It does not silently fall back to personal CLI OAuth/configuration. Codex receives
the selected model in its actual SDK configuration. Custom Codex endpoints must
support the Responses API; an OpenAI-compatible Chat Completions endpoint alone
does not establish Codex SDK compatibility. Claude uses its SDK protocol and an
explicit application credential/proxy. Real provider compatibility requires its
own acceptance evidence.

## Public Operations and Grants

The canonical names are present in the shared channel contract and external
operation catalog:

- `configure`: `applicationSkill.import`, `applicationSkill.saveProvider` and the
  existing trust, Root and environment-management operations.
- `control`: `applicationSkill.invoke`, `applicationSkill.runTool`,
  `applicationSkill.cancelRun`.
- `read`: `applicationSkill.listProviders`, `applicationSkill.listRuns`,
  `applicationSkill.getRun`, `applicationSkill.runEvents`,
  `applicationSkill.readArtifact`, and existing catalog/resource queries.

Installation/configuration authority is not required merely to execute a
previously authorized package. Adding `control` does not grant trust or secrets.
Payloads cannot self-assert capabilities, actors, output paths or approval.

CLI examples:

```sh
jira-agent application-skill import /absolute/path/to/package
jira-agent application-skill list
jira-agent application-skill providers
jira-agent application-skill provider-save --input -
jira-agent application-skill invoke root/package --params '{"query":"analyze"}' --profile app-codex
jira-agent application-skill run-tool root/package declared-tool --params '{"query":"analyze"}'
jira-agent application-skill runs
jira-agent application-skill get skill-run-UUID
jira-agent application-skill events skill-run-UUID --after-sequence 0
jira-agent application-skill artifact skill-run-UUID opaque-handle --offset 0 --length 262144
jira-agent application-skill cancel skill-run-UUID
```

Sensitive provider configuration should use stdin/file input, not shell-history
arguments. The generic `call` command and MCP tools expose the same operations.
Legacy `skill import` still imports a Node Skill manifest and is not this package
installer.

## Runs, Recovery and Artifacts

Runs progress through queued/running to completed/failed/cancelled/interrupted.
Their owner-host files are private and atomically replaced. A command identity
repeated with equivalent JSON returns its original receipt, including after a
restart; the same identity with different input, execution kind or requested
Profile is rejected. User input is not persisted in execution receipts.

New hosts mark unfinished work interrupted and never replay it automatically.
Changing a command ID is a new explicit execution, not automatic recovery.
Cancellation waits for the owned execution to settle. Native downloads without an
abort API are drained rather than prematurely reported as stopped.

State is published only after successful persistence. A storage failure stops new
admissions and yields an interrupted/unknown outcome, never false completion.
Host-confirmed tool receipts are checkpointed before returning results to the
Agent, so a later model failure does not erase completed tool identity/artifacts.
Invocation history keeps compact receipts: large individual tool result bodies
are marked truncated and stderr is not persisted there. Deterministic `runTool`
results retain their bounded output. Overall receipt size is bounded.

Artifacts are read only through a handle already present in the requested run's
host-confirmed result. `readArtifact` checks ownership, relative paths, regular
files, symlinks, inode identity and size, and returns bounded Base64 pages with
offset/length/EOF. GUI downloads consume those pages; model reply text never
authorizes a file read. Run events and GUI polling support clients that do not
share a push connection.

## Verification

Focused coverage includes complete-package import, real Python/Node/Shell,
content-bound grants, cancellation, storage-fault injection, Profile preservation,
SDK Gateway selection, CLI/MCP authorization and GUI interactions.

`application-skill-cross-entry.test.ts` exercises a real shared host, CLI/MCP
protocol adapters and host Python; it is not a native GUI test.
`test:skill-smoke` exercises the production Electron renderer, CLI/MCP, real Python,
an explicitly local model protocol fixture, artifact download, window closure and
headless attachment. Neither local fixture proves a SaaS account, real Jira,
container or three-platform installer qualification.
