# Jira Cloud REST v3 live contract harness

`test/cloud-live.test.ts` is an **opt-in Jira Cloud REST v3 contract harness**. It is skipped unless `JIRA_CLOUD_LIVE=1` is set. It has no dependency additions and must not be used as a Jira Server/Data Center compatibility test.

## Scope

The default live test is read-only. It verifies an exact Jira Cloud site allowlist, authentication, a configured project and issue, comments, available transitions, a bounded project-scoped enhanced JQL search, paged project discovery, and workflow-status discovery. If the issue exposes an issue type, it also reads the project/type create metadata.

It intentionally does **not** transition an issue. A transition `POST` returns `204 No Content`, not a final issue representation, and Atlassian does not document a general idempotency-key contract for it. Transition coverage belongs in a separately approved sandbox scenario with post-write status polling.

The optional mutation test creates then updates one comment on a single dedicated sandbox issue. It intentionally leaves that one comment in place as a durable audit marker; it does not create issues, edit issue fields, attach files, delete data, or transition workflows.

## Preconditions

Use a dedicated Jira Cloud sandbox/test site and dedicated project/issue. A valid token still does not authorize a test run: the exact site must be named both as the target and in the allowlist.

```sh
export JIRA_CLOUD_LIVE=1
export JIRA_CLOUD_SITE_URL='https://example-sandbox.atlassian.net'
export JIRA_CLOUD_ALLOWED_SITES='https://example-sandbox.atlassian.net'
export JIRA_CLOUD_PROJECT_KEY='TEST'
export JIRA_CLOUD_ISSUE_KEY='TEST-123'
```

Choose exactly one authentication mode.

### Basic API-token mode

```sh
export JIRA_CLOUD_AUTH=basic
export JIRA_CLOUD_EMAIL='test-bot@example.com'
export JIRA_CLOUD_API_TOKEN='...'
pnpm --filter @jira/jira-client test -- cloud-live.test.ts
```

### OAuth bearer-token mode

Use the Jira Cloud ID discovered through Atlassian OAuth accessible-resources. The harness sends REST calls through the documented `api.atlassian.com/ex/jira/{cloudId}` API gateway while still requiring the human-readable Jira Cloud site URL in the exact allowlist.

```sh
export JIRA_CLOUD_AUTH=bearer
export JIRA_CLOUD_CLOUD_ID='your-cloud-id'
export JIRA_CLOUD_BEARER_TOKEN='...'
pnpm --filter @jira/jira-client test -- cloud-live.test.ts
```

Never place these values in source, checked-in `.env` files, test snapshots, CI logs, or shell history.

### Optional bounded discovery

The suite does not enumerate users or download attachment content by default. Set either variable only when that narrow read is needed:

```sh
# Bounded Jira user-search request (first page, at most 10 results).
export JIRA_CLOUD_USER_QUERY='test bot'

# Verifies only that this attachment ID belongs to JIRA_CLOUD_ISSUE_KEY; it does not download content.
export JIRA_CLOUD_ATTACHMENT_ID='10000'
```

The project key must be a simple Jira key (`[A-Za-z][A-Za-z0-9_]*`) because the harness constructs the bounded enhanced-search JQL `project = "<key>"`. It never interpolates a free-form JQL expression.

## Explicit mutation consent: comment round-trip only

The comment write test remains skipped unless one of its mutation variables is set. Once requested, every value below is mandatory and exact; any mismatch fails before the first write:

```sh
export JIRA_CLOUD_SANDBOX=1
export JIRA_CLOUD_MUTATION_ISSUE_KEY='TEST-123'
export JIRA_CLOUD_MUTATION_CONSENT='comment-roundtrip:https://example-sandbox.atlassian.net:TEST-123'
pnpm --filter @jira/jira-client test -- cloud-live.test.ts
```

The mutation issue key must equal `JIRA_CLOUD_ISSUE_KEY`. The consent string binds the operation to one site and one issue. Use a low-traffic test issue with fewer than 100 comments, because the harness refuses to mutate when its bounded verification page is full.

## Cloud-only and unverified boundaries

This test targets Jira Cloud REST v3 only. Jira Server and Data Center have different deployment, authentication, versioning, pagination, and endpoint-availability contracts; they are **unverified and unsupported by this harness**. Do not infer Server/DC support from a passing Cloud run.

A skipped live test proves nothing about tenant configuration, authorization, workflow state, custom fields, ADF rendering, or production safety. A successful sandbox run is Cloud-environment evidence only, not production approval.

## Official Atlassian sources

- [Jira Cloud REST API v3 introduction](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/) — current REST v3 contract and ADF-supported fields.
- [Jira Cloud basic authentication](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/) — email plus API token for Basic auth; password-based Basic auth is deprecated.
- [OAuth 2.0 (3LO) apps for Jira Cloud](https://developer.atlassian.com/cloud/jira/software/oauth-2-3lo-apps/) — bearer-token flow and `api.atlassian.com/ex/jira/{cloudId}` calls.
- [Issue transitions API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) — transition response and create-metadata contracts.
- [Issue search API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/) — enhanced `/search/jql` pagination and legacy `/search` deprecation.
- [Projects API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-projects/) and [workflow statuses API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-workflow-statuses/) — discovery endpoints.
- [Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/) — `Retry-After`, backoff, and retry-only-when-idempotent guidance.
- [Atlassian sandbox documentation](https://support.atlassian.com/organization-administration/docs/create-a-sandbox/) — isolated Cloud test environments.
