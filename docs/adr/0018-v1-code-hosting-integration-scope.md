---
status: accepted
---

# ADR-018: Keep code-hosting platform integrations out of v1

- **Date:** 2026-09-15

## Context

The product documents listed GitLab REST, GitHub REST, and Gerrit review submission as planned capabilities. A source audit found no implementation for those targets: the only external REST client is the Jira client, while `RepairRuntime` performs a provider-neutral push to `refs/heads/*` and reads that branch back. There is no GitLab `/api/v4` client, GitHub Pull Requests client, Gerrit `refs/for/*` push, Change-Id management, or corresponding real-platform test suite.

Keeping endpoint tables and milestone claims without executable contracts would make the v1 scope ambiguous and invite mock-backed or empty-adapter implementations that do not provide a usable product capability.

## Decision

Workflow v1 supports Jira REST plus an approved, provider-neutral Git push to a normal remote branch. GitLab/GitHub platform APIs, automatic MR/PR creation or lookup, and Gerrit review submission are removed from v1 product targets. This is a scope decision, not a claim that those integrations are implemented, partially implemented, or covered by the generic Git push.

A future proposal may reintroduce one platform at a time only after it defines and verifies all of the following:

1. **Authentication:** the platform's supported least-privilege credential type and scopes, Vault storage, redaction, expiry/revocation behavior, and permission-error mapping. Gerrit must additionally define the trusted SSH/HTTP credential path and Change-Id hook provenance.
2. **Pagination:** the official platform pagination contract, complete traversal, cancellation, rate-limit handling, and tests for multiple pages and concurrent remote changes.
3. **Idempotency and reconciliation:** a durable operation key; preflight and post-failure lookup by source/target identity; no generic write retry; explicit handling of ambiguous outcomes. Gerrit must prove uniqueness through Change-Id and remote readback.
4. **Real-platform tests:** an isolated sandbox with real credentials covering authentication, at least two pages of results, create/query, duplicate invocation, ambiguous failure recovery, insufficient permissions, rate limiting, and cleanup. Mocks remain supplementary and cannot satisfy acceptance.
5. **Product integration:** accepted configuration Schema, approval and audit events, UI states, errors, support matrix, rollback behavior, and a new accepted ADR/milestone update.

Until those gates pass, the repository must not add placeholder clients, no-op adapters, simulated success responses, or documentation that presents the integrations as planned v1 work.

## Consequences

- The v1 endpoint inventory is limited to Jira REST; ordinary Git transport remains documented separately.
- The existing generic branch push can target any compatible Git remote but exposes no provider-specific behavior.
- Product and test scope become truthful to the current implementation, while future integrations have explicit security, correctness, and acceptance gates.
- Reintroducing a platform is a new product increment rather than completion of a latent v1 promise.

## Related documents

- [`docs/contracts/rest-api-endpoints.md`](../contracts/rest-api-endpoints.md), §3
- [`docs/architecture/jira-agent-client-design.md`](../architecture/jira-agent-client-design.md), §12.3 and §17
- [`docs/adr/README.md`](./README.md)
