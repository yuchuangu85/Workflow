import { createHash } from "node:crypto";

export interface LogicalLifecycleInventoryEntry {
  identity: string;
  createdAt: string;
  updatedAt: string;
  canonical: string;
}

export interface LogicalLifecycleInventory {
  itemCount: number;
  logicalBytes: number;
  oldestCreatedAt: string;
  newestUpdatedAt: string;
  generationDigest: string;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Aggregate sensitive rows in stable identity order, yielding so large stores do not block IPC. */
export async function summarizeLogicalLifecycleInventory(
  entries: Iterable<LogicalLifecycleInventoryEntry> | AsyncIterable<LogicalLifecycleInventoryEntry>,
  yieldEvery = 512,
): Promise<LogicalLifecycleInventory | null> {
  const digest = createHash("sha256");
  let itemCount = 0;
  let logicalBytes = 0;
  let oldestCreatedAt: string | undefined;
  let newestUpdatedAt: string | undefined;
  for await (const entry of entries) {
    if (itemCount > 0) digest.update("\n");
    digest.update(JSON.stringify([entry.identity, entry.canonical]));
    itemCount += 1;
    const entryBytes = Buffer.byteLength(entry.canonical, "utf8");
    if (!Number.isSafeInteger(logicalBytes + entryBytes)) {
      throw new Error("logical lifecycle inventory exceeds safe byte accounting");
    }
    logicalBytes += entryBytes;
    oldestCreatedAt =
      oldestCreatedAt === undefined || entry.createdAt < oldestCreatedAt
        ? entry.createdAt
        : oldestCreatedAt;
    newestUpdatedAt =
      newestUpdatedAt === undefined || entry.updatedAt > newestUpdatedAt
        ? entry.updatedAt
        : newestUpdatedAt;
    if (itemCount % yieldEvery === 0) await yieldToEventLoop();
  }
  if (itemCount === 0 || oldestCreatedAt === undefined || newestUpdatedAt === undefined)
    return null;
  return {
    itemCount,
    logicalBytes,
    oldestCreatedAt,
    newestUpdatedAt,
    generationDigest: digest.digest("hex"),
  };
}
