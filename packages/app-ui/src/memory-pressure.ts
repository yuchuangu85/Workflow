export const MEMORY_PRESSURE_RENDER_LIMIT = 100;

export function isMemoryDegradedAlert(payload: unknown): boolean | null {
  if (!payload || typeof payload !== "object") return null;
  const alert = payload as { jobId?: unknown; mainLevel?: unknown; rendererLevel?: unknown };
  if (alert.jobId !== "memory.watermark") return null;
  return (
    alert.mainLevel === "hard" || alert.rendererLevel === "soft" || alert.rendererLevel === "hard"
  );
}

export function limitForMemoryPressure<T>(items: readonly T[], degraded: boolean): readonly T[] {
  return degraded ? items.slice(0, MEMORY_PRESSURE_RENDER_LIMIT) : items;
}
