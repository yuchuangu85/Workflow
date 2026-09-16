---
status: accepted
---

# ADR-019: Restrict CC Switch integration to an explicit loopback Local Proxy

- **Date:** 2026-09-16

## Context

Workflow needs a safe way to use a provider route chosen through CC Switch without treating CC Switch implementation details as an application API. The currently documented CC Switch surfaces have materially different contracts:

- its Data Management export/import produces a `cc-switch-export-{timestamp}.sql` backup, but no versioned export schema or compatibility guarantee is published;
- no public management REST/OpenAPI/SDK contract is documented for listing providers, changing active providers, or administering CC Switch;
- its documented Proxy Service accepts ordinary supported client protocols through a loopback listener (default `127.0.0.1:15721`), including a Codex-compatible `/v1` base URL;
- `ccswitch://v1/import` is a user-facing deep-link handoff, not a management API, and URI payloads are an unsafe place for credentials.

Workflow already owns a normalized `ProviderProfileStore` with user-confirmed `local-proxy` profiles, loopback-only endpoint validation, vault references rather than copied secrets, immutable task snapshots, outbound auditing, and tests proving that this path never reads CC Switch's private SQLite database.

## Decision

Workflow v1 supports CC Switch only through an explicitly user-confirmed **loopback Local Proxy Profile**. Workflow configures its own normal provider client with the chosen local base URL; it does not administer CC Switch.

The following are out of scope and must remain rejected:

1. parsing, generating, importing, or mutating `cc-switch-export-*.sql` backups;
2. direct reads or writes of `~/.cc-switch/cc-switch.db` or any private database tables;
3. Tauri IPC, undocumented localhost routes, source-derived endpoints, or reverse-engineered control APIs;
4. automatic discovery or takeover of a proxy endpoint without user confirmation;
5. non-loopback proxy endpoints;
6. CC Switch deep-link payloads that contain API keys, OAuth material, or other secrets.

The Local Proxy Profile must retain Workflow's existing safeguards: loopback host validation, explicit profile source/revision/hash, vault-only credential references, task-time snapshotting, outbound audit records, and normal provider transport validation. The profile must not claim that Workflow has discovered, exported, imported, or managed CC Switch configuration.

A future CC Switch management or export adapter may be proposed only if CC Switch publishes a versioned, supported public contract with documented schemas, authentication, error behavior, compatibility policy, and test fixtures. That proposal requires a new ADR and an isolated real-instance acceptance suite.

## Consequences

- The supported integration is useful for users who intentionally enable CC Switch's documented local proxy, while remaining decoupled from its private persistence model.
- Workflow does not create brittle SQL parsers or undocumented control-plane clients merely to satisfy an integration label.
- The v1 compatibility claim is precise: **Local Proxy routing is supported; CC Switch administration and SQL-backup interchange are not.**
- The existing `configured-agent-tool-loop` and provider-profile tests remain the repository evidence for the Workflow side; an actual CC Switch instance is still required for any version-specific external compatibility claim.

## Related documents

- [CC Switch Proxy Service](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/4-proxy/4.1-service.md) (official documentation)
- [CC Switch Configuration Files](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/5-advanced/5.1-configuration-files.md) (official documentation)
- [CC Switch Security Policy](https://github.com/farion1231/cc-switch/blob/main/SECURITY.md) (official documentation)
- [`docs/planning/implementation-todo.md`](../planning/implementation-todo.md), TODO-P1-11
- [`packages/core-config/src/provider-profile.ts`](../../packages/core-config/src/provider-profile.ts)
- [`packages/app-main/test/configured-agent-tool-loop.test.ts`](../../packages/app-main/test/configured-agent-tool-loop.test.ts)
