import type { CaseLibraryMetrics } from "@jira/shared-ipc";
import { describe, expect, it, vi } from "vitest";
import { createCaseLibraryHandlers } from "../src/handlers";

const NOW = "2026-09-17T00:00:00.000Z";

const metrics: CaseLibraryMetrics = {
  generatedAt: NOW,
  recentHitWindowDays: 30,
  recentHitSince: "2026-08-18T00:00:00.000Z",
  totalCount: 4,
  builtinCount: 1,
  nonBuiltinCount: 3,
  bySource: { builtin: 1, auto: 2, manual: 1 },
  byStatus: { active: 2, needsReview: 1, excluded: 1 },
  byOutcome: { verified: 2, rejected: 1, aborted: 0, other: 1 },
  quality: { negative: 1, neutral: 1, positive: 2 },
  reviewRequiredCount: 1,
  totalHitCount: 8,
  recentlyHitCount: 2,
  timestamps: {
    oldestCreatedAt: "2026-01-01T00:00:00.000Z",
    newestCreatedAt: "2026-09-01T00:00:00.000Z",
    oldestUpdatedAt: "2026-02-01T00:00:00.000Z",
    newestUpdatedAt: "2026-09-16T00:00:00.000Z",
    oldestHitAt: "2026-07-01T00:00:00.000Z",
    newestHitAt: "2026-09-16T00:00:00.000Z",
  },
};

describe("case library metrics handlers", () => {
  it("delegates a read-only metrics snapshot with the injected clock", () => {
    const readMetrics = vi.fn(() => metrics);
    const handlers = createCaseLibraryHandlers({
      cases: { metrics: readMetrics },
      now: () => NOW,
    });

    expect(handlers.metrics()).toEqual(metrics);
    expect(readMetrics).toHaveBeenCalledOnce();
    expect(readMetrics).toHaveBeenCalledWith(NOW);
  });
});
