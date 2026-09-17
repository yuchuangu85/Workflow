export const MEMORY_PRESSURE_RENDER_LIMIT = 100;

export function isMemoryDegradedAlert(payload: unknown): boolean | null {
  if (!payload || typeof payload !== "object") return null;
  const alert = payload as { jobId?: unknown; mainLevel?: unknown; rendererLevel?: unknown };
  if (alert.jobId !== "memory.watermark") return null;
  return (
    alert.mainLevel === "hard" || alert.rendererLevel === "soft" || alert.rendererLevel === "hard"
  );
}

export interface MemoryPressureWindow<T> {
  items: readonly T[];
  offset: number;
  total: number;
  hasPrevious: boolean;
  hasNext: boolean;
}

export function windowForMemoryPressure<T>(
  items: readonly T[],
  degraded: boolean,
  requestedOffset = 0,
): MemoryPressureWindow<T> {
  if (!degraded) {
    return { items, offset: 0, total: items.length, hasPrevious: false, hasNext: false };
  }
  const lastPageOffset = Math.max(
    0,
    Math.floor(Math.max(0, items.length - 1) / MEMORY_PRESSURE_RENDER_LIMIT) *
      MEMORY_PRESSURE_RENDER_LIMIT,
  );
  const offset = Math.min(
    lastPageOffset,
    Math.max(
      0,
      Math.floor(requestedOffset / MEMORY_PRESSURE_RENDER_LIMIT) * MEMORY_PRESSURE_RENDER_LIMIT,
    ),
  );
  return {
    items: items.slice(offset, offset + MEMORY_PRESSURE_RENDER_LIMIT),
    offset,
    total: items.length,
    hasPrevious: offset > 0,
    hasNext: offset + MEMORY_PRESSURE_RENDER_LIMIT < items.length,
  };
}

export function limitForMemoryPressure<T>(items: readonly T[], degraded: boolean): readonly T[] {
  return windowForMemoryPressure(items, degraded).items;
}
