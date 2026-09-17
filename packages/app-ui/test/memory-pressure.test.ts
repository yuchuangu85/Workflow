import { describe, expect, it } from "vitest";
import {
  isMemoryDegradedAlert,
  limitForMemoryPressure,
  MEMORY_PRESSURE_RENDER_LIMIT,
  windowForMemoryPressure,
} from "../src/memory-pressure";

describe("renderer memory pressure degradation", () => {
  it("enters and exits degraded mode only for structured memory watermark alerts", () => {
    expect(
      isMemoryDegradedAlert({ jobId: "memory.watermark", mainLevel: "ok", rendererLevel: "soft" }),
    ).toBe(true);
    expect(
      isMemoryDegradedAlert({ jobId: "memory.watermark", mainLevel: "hard", rendererLevel: "ok" }),
    ).toBe(true);
    expect(
      isMemoryDegradedAlert({ jobId: "memory.watermark", mainLevel: "ok", rendererLevel: "ok" }),
    ).toBe(false);
    expect(isMemoryDegradedAlert({ jobId: "disk.watermark" })).toBeNull();
  });

  it("caps rendered rows during pressure and restores the complete collection afterward", () => {
    const rows = Array.from({ length: 150 }, (_, index) => index);
    expect(limitForMemoryPressure(rows, true)).toHaveLength(MEMORY_PRESSURE_RENDER_LIMIT);
    expect(limitForMemoryPressure(rows, false)).toEqual(rows);
    const second = windowForMemoryPressure(rows, true, 100);
    expect(second.items).toEqual(rows.slice(100));
    expect(second).toMatchObject({ offset: 100, hasPrevious: true, hasNext: false });
  });
});
