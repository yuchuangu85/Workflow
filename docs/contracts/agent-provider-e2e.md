# Real-provider Agent Tool/MCP E2E contract

> Status: opt-in acceptance harness contract, added 2026-09-16. These tests exercise paid/external provider calls and are never part of the default credential-free test path.

## Scope and evidence claim

The harnesses under `packages/agent-runtime/test/*-provider.e2e.test.ts` run the existing `CodexSdkRuntime` and `ClaudeAgentSdkRuntime` against a real configured provider. They prove only the following bounded contract:

1. the provider completed a real SDK turn;
2. the provider caused the host-owned `WorkflowGatewayServer` to invoke the allow-listed `source.read` route with the expected task/run identity;
3. the gateway exposed no write-capable route, the runtime used `read-only`, and the complete temporary workspace snapshot was unchanged;
4. a bounded runtime timeout and test cleanup cancellation are installed; and
5. emitted acceptance evidence contains no credential, gateway token, prompt, tool result body, absolute temporary path, or raw provider response.

A passing run is **not** evidence of general model quality, arbitrary MCP compatibility, write-tool safety, provider availability outside that run, billing behavior, or production release readiness.

## Default behavior

Both suites use Vitest conditional skipping. Ordinary `pnpm --filter @jira/agent-runtime test` runs require no provider credential and skip the real-provider cases unless the matching opt-in variable is exactly `1`.

| Provider harness | Explicit opt-in         | Dedicated credential          |
| ---------------- | ----------------------- | ----------------------------- |
| Codex SDK        | `WORKFLOW_E2E_CODEX=1`  | `WORKFLOW_E2E_CODEX_API_KEY`  |
| Claude Agent SDK | `WORKFLOW_E2E_CLAUDE=1` | `WORKFLOW_E2E_CLAUDE_API_KEY` |

Setting an opt-in without its dedicated credential is a configuration failure, not a skip. The harnesses do not read `OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, consumer OAuth/login state, or the user's normal Codex/Claude configuration directory.

## Optional provider inputs

| Variable                       | Meaning                                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `WORKFLOW_E2E_CODEX_BASE_URL`  | Optional Codex/OpenAI-compatible provider endpoint passed through `CodexSdkRuntime.baseUrl`.                               |
| `WORKFLOW_E2E_CODEX_MODEL`     | Optional Codex model config override.                                                                                      |
| `WORKFLOW_E2E_CLAUDE_BASE_URL` | Optional explicit Claude-compatible local/proxy endpoint; when set, the runtime uses its reviewed `local-proxy` auth form. |
| `WORKFLOW_E2E_CLAUDE_MODEL`    | Optional Claude model passed through `ClaudeAgentSdkRuntime.model`.                                                        |

Example invocations:

```bash
WORKFLOW_E2E_CODEX=1 \
WORKFLOW_E2E_CODEX_API_KEY='credential-from-an-isolated-test-secret' \
pnpm --filter @jira/agent-runtime test -- codex-provider.e2e.test.ts

WORKFLOW_E2E_CLAUDE=1 \
WORKFLOW_E2E_CLAUDE_API_KEY='credential-from-an-isolated-test-secret' \
pnpm --filter @jira/agent-runtime test -- claude-provider.e2e.test.ts
```

Use a separately scoped test credential with provider-side spend/rate limits. Do not paste credentials into source files, shell history committed to the repository, issue text, test snapshots, or CI artifacts.

## Test-source TypeScript validation

`packages/agent-runtime/tsconfig.json` intentionally compiles production `src/` only. Validate these E2E sources directly, without changing shared TypeScript configuration, before relying on the package test result:

```bash
pnpm exec tsc --noEmit --target ES2022 --lib ES2022 --module CommonJS --moduleResolution Node --strict --noImplicitAny --strictNullChecks --noUnusedLocals --noUnusedParameters --esModuleInterop --skipLibCheck \
  packages/agent-runtime/test/codex-provider.e2e.test.ts \
  packages/agent-runtime/test/claude-provider.e2e.test.ts
```

This direct compiler path catches E2E callback and import contract errors even though the package production `typecheck` excludes `test/`. It neither runs providers nor requires the opt-in environment variables.

## Safety and cleanup

Each opted-in case:

- creates a unique temporary workspace containing only `contract.txt`;
- makes the fixture file and workspace read-only before provider execution;
- creates a separate temporary Codex home or Claude config directory instead of inheriting the user's normal state;
- starts the existing loopback-only gateway with the sole allow-listed route `source.read` and the sole capability `read`;
- requests the existing runtime's read-only policy and a sole read-capability gateway route; Codex approvals are `never` and Codex network/web search are disabled, while Claude uses its strict MCP/tool policy with write, shell, network, plugin, and unreviewed MCP/config inputs denied;
- applies a 90-second runtime timeout, a shorter gateway-call timeout, and a slightly larger Vitest timeout;
- calls runtime cancellation during cleanup before stopping the gateway; and
- restores temporary directory permissions and recursively removes all temporary state.

The host handler, not model prose, is the source of truth for tool use. It records the gateway-authenticated task/run identity and returns a deterministic marker. The test fails if the handler was not called exactly once, if a different path was requested, if the final response lacks the marker, or if any workspace entry (including Codex's temporary `.git` repository) changed.

For Codex, the harness proves an authenticated `source.read` invocation and an unchanged workspace. Its buffered runtime API does not report all Codex tool items, so the harness does **not** claim that Codex exclusively avoided shell or other built-in read-capable tools. The only exclusivity assertion is the host gateway's one-route, read-only exposure.

## Redacted evidence boundary

The only intentional console evidence is a compact JSON object containing provider id, completion status, whether a provider thread/session id existed, route name, route call count, sandbox mode, workspace-unchanged status, and event type names. Thread/session values, usage, response text, prompts, tool input bodies, tool output bodies, credentials, gateway tokens, and temporary paths are excluded.

The tests additionally serialize in-memory runtime results/events and assert that neither the dedicated credential nor the gateway bearer token appears. Provider SDK or process stderr is not captured into acceptance evidence by these harnesses.

## SDK constraints

- `CodexSdkRuntime` uses the Codex SDK's subprocess environment replacement and direct `apiKey` option. The harness supplies an isolated `HOME`/`CODEX_HOME`, but the current runtime does not expose SDK streamed item events; provider-issued tool use is therefore proven at the authenticated host gateway handler, not by a Codex runtime `item` event.
- `ClaudeAgentSdkRuntime` supports only its reviewed API-key or explicit local-proxy auth forms in this harness. Consumer OAuth/login state is intentionally unsupported. Its runtime startup contract must report the strict task MCP/tool configuration; inherited user/project MCP, plugins, hooks, skills, or built-in effect tools cause failure.
- Neither harness forwards arbitrary proxy, cloud-provider, custom-CA, or ambient environment variables. Environments requiring those inputs need a separately reviewed extension rather than weakening credential isolation.
