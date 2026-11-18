import { describe, expect, it } from "vitest";
import { pinFixEventPage, type FixEvent, type FixEventPage } from "../src";

const event = (seq: number, taskId = "t"): FixEvent => ({
  schemaVersion: 1,
  taskId,
  seq,
  type: "stage",
  at: "2026-11-19T00:00:00Z",
});
const page = (items: FixEvent[], nextCursor: number, highWatermark: number): FixEventPage => ({
  events: items,
  nextCursor,
  highWatermark,
});
describe("pinning fix events to the snapshot read boundary", () => {
  it("retains the old cursor boundary so a concurrent write is not dropped", () => {
    expect(pinFixEventPage("t", 1, 2, page([event(2), event(3)], 3, 3))).toEqual(
      page([event(2)], 2, 2),
    );
    expect(pinFixEventPage("t", 2, 3, page([event(3)], 3, 3))).toEqual(page([event(3)], 3, 3));
  });
  it.each([
    page([event(1, "other")], 1, 2),
    page([event(2)], 2, 2),
    page([event(1), event(1)], 1, 2),
    page([event(1)], 2, 2),
    page([], 0, 2),
    page([event(1)], 1, 0),
  ])("refuses mismatched identity, gaps, duplicate or non-progressing pages", (data) => {
    expect(() => pinFixEventPage("t", 0, 1, data)).toThrow("Invalid fix event page");
  });
});
