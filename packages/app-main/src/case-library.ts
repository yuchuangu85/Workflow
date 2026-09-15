import type { AuditWriter, CaseDao, CaseSummaryInput } from "@jira/core-storage";

const CREATED_AT = "2026-09-15T00:00:00.000Z";

interface BuiltinPattern {
  slug: string;
  summary: string;
  rootCause: string;
  solution: string;
  tags: string[];
}

const DOMAINS: ReadonlyArray<{
  category: string;
  embedding: number[];
  patterns: readonly BuiltinPattern[];
}> = [
  {
    category: "crash",
    embedding: [1, 0, 0, 0, 0, 0, 0],
    patterns: [
      { slug: "null-state", summary: "Startup null-state crash", rootCause: "A callback observes state before initialization completes", solution: "Guard the callback with an explicit initialized state and cover the race", tags: ["crash", "startup", "null"] },
      { slug: "lifecycle-race", summary: "Lifecycle teardown race", rootCause: "Asynchronous work outlives its lifecycle owner", solution: "Cancel owned work during teardown and reject late callbacks", tags: ["crash", "lifecycle", "race"] },
      { slug: "native-boundary", summary: "Native boundary fatal error", rootCause: "Unchecked data crosses a native or process boundary", solution: "Validate the boundary payload and fail closed before invoking native code", tags: ["crash", "native", "boundary"] },
    ],
  },
  {
    category: "performance",
    embedding: [0, 1, 0, 0, 0, 0, 0],
    patterns: [
      { slug: "retry-loop", summary: "Unbounded retry consumes CPU", rootCause: "A failure path immediately retries without a cap or backoff", solution: "Apply bounded exponential backoff and expose terminal failure", tags: ["performance", "cpu", "retry"] },
      { slug: "main-thread-io", summary: "Main-thread I/O causes stalls", rootCause: "Blocking filesystem or network work runs on the UI thread", solution: "Move blocking work to an owned worker and report progress asynchronously", tags: ["performance", "latency", "io"] },
      { slug: "retained-cache", summary: "Cache growth increases memory pressure", rootCause: "Entries have no size bound or eviction policy", solution: "Add a measured size budget and deterministic eviction", tags: ["performance", "memory", "cache"] },
    ],
  },
  {
    category: "build",
    embedding: [0, 0, 1, 0, 0, 0, 0],
    patterns: [
      { slug: "stale-generated", summary: "Build consumes stale generated artifacts", rootCause: "A dependent package was not rebuilt after source changes", solution: "Declare the dependency edge and rebuild generated output before consumers", tags: ["build", "generated", "dependency"] },
      { slug: "platform-path", summary: "Build script assumes one platform path", rootCause: "Shell and path behavior is hard-coded for a single operating system", solution: "Use platform-neutral path APIs and test each supported target", tags: ["build", "path", "cross-platform"] },
      { slug: "missing-runtime-dependency", summary: "Packaged app misses a runtime dependency", rootCause: "A production import is declared only as a development dependency", solution: "Classify runtime dependencies correctly and verify the clean package", tags: ["build", "package", "dependency"] },
    ],
  },
  {
    category: "network",
    embedding: [0, 0, 0, 1, 0, 0, 0],
    patterns: [
      { slug: "timeout", summary: "Remote request never terminates", rootCause: "The client has no bounded timeout or cancellation", solution: "Set connect and request deadlines and propagate cancellation", tags: ["network", "timeout", "cancellation"] },
      { slug: "rate-limit", summary: "Remote service rate limit cascade", rootCause: "Concurrent retries ignore server throttling signals", solution: "Honor retry metadata and apply shared concurrency and retry budgets", tags: ["network", "rate-limit", "retry"] },
      { slug: "partial-response", summary: "Partial response is accepted as complete", rootCause: "Transport completion is confused with protocol success", solution: "Validate status, schema, pagination and integrity before committing state", tags: ["network", "protocol", "validation"] },
    ],
  },
  {
    category: "data",
    embedding: [0, 0, 0, 0, 1, 0, 0],
    patterns: [
      { slug: "partial-write", summary: "Interrupted write leaves inconsistent state", rootCause: "Related mutations are committed without a transaction or journal", solution: "Use an atomic transaction or recoverable journal with idempotent replay", tags: ["data", "atomicity", "recovery"] },
      { slug: "schema-drift", summary: "Stored data no longer matches the reader", rootCause: "Schema evolution lacks versioned migration and validation", solution: "Add an additive migration and reject unsupported future versions", tags: ["data", "schema", "migration"] },
      { slug: "unsafe-restore", summary: "Restore overwrites newer local state", rootCause: "Backup import replaces records without merge or integrity checks", solution: "Verify the manifest and merge with monotonic conflict rules", tags: ["data", "backup", "restore"] },
    ],
  },
  {
    category: "ui",
    embedding: [0, 0, 0, 0, 0, 1, 0],
    patterns: [
      { slug: "stale-request", summary: "Older UI response replaces newer state", rootCause: "Concurrent requests have no generation or cancellation guard", solution: "Track request generations and ignore stale completion", tags: ["ui", "concurrency", "state"] },
      { slug: "duplicate-action", summary: "Repeated user action creates duplicate work", rootCause: "The action is not idempotent and remains enabled while pending", solution: "Disable while pending and enforce a durable idempotency key", tags: ["ui", "idempotency", "task"] },
      { slug: "unmounted-update", summary: "Async completion updates an unmounted view", rootCause: "Component-owned effects are not cancelled during cleanup", solution: "Abort the effect and guard completion against disposal", tags: ["ui", "lifecycle", "async"] },
    ],
  },
  {
    category: "security",
    embedding: [0, 0, 0, 0, 0, 0, 1],
    patterns: [
      { slug: "path-escape", summary: "Untrusted path escapes an allowed root", rootCause: "The path is joined without canonical containment validation", solution: "Resolve the real path, reject symlinks where required and enforce root containment", tags: ["security", "path", "sandbox"] },
      { slug: "secret-log", summary: "Credential appears in diagnostic output", rootCause: "Nested error metadata bypasses redaction", solution: "Redact recursively at every persistence and export boundary", tags: ["security", "secret", "redaction"] },
      { slug: "capability-bypass", summary: "Privileged operation bypasses approval", rootCause: "A secondary execution path omits capability and gate enforcement", solution: "Centralize authorization at the trusted boundary and fail closed", tags: ["security", "capability", "approval"] },
    ],
  },
];

export const BUILTIN_CASES: readonly CaseSummaryInput[] = Object.freeze(
  DOMAINS.flatMap(({ category, embedding, patterns }) =>
    patterns.map((pattern) => ({
      id: `builtin-${category}-${pattern.slug}`,
      summary: pattern.summary,
      rootCause: pattern.rootCause,
      solution: pattern.solution,
      outcome: "verified",
      tags: pattern.tags,
      createdAt: CREATED_AT,
      evidenceSignature: `builtin:${category}:${pattern.slug}`,
      category,
      routeDecision: { primary: [category], source: "builtin" },
      quality: 3,
      source: "builtin" as const,
      embedding,
    })),
  ),
);

/** Idempotently makes an empty or partially initialized case library useful on first start. */
export function bootstrapBuiltinCaseLibrary(
  cases: Pick<CaseDao, "seed">,
  audit?: Pick<AuditWriter, "append">,
): number {
  const inserted = cases.seed(BUILTIN_CASES);
  if (inserted > 0) {
    audit?.append({
      actor: "system",
      action: "case.seeded",
      payload: { inserted, available: BUILTIN_CASES.length, source: "builtin" },
    });
  }
  return inserted;
}
