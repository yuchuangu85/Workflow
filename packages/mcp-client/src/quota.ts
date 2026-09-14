import type { McpToolQuota } from "./types";

export interface ToolQuotaStore {
  /** Atomically consumes one call from a durable per-server UTC-day counter. */
  consumeDaily(input: {
    serverId: string;
    utcDate: string;
    limit: number;
  }): Promise<{ allowed: boolean; used: number }>;
}

export type QuotaDecision =
  { allowed: true } | { allowed: false; code: "E_QUOTA" | "E_QUOTA_STORE"; message: string };

const DEFAULT_QPS = 10;

interface StartReservation {
  id: number;
  at: number;
}

interface Bucket {
  starts: StartReservation[];
  nextId: number;
}

export class ToolQuotaController {
  private readonly buckets = new Map<string, Bucket>();

  async acquire(
    serverId: string,
    configured: McpToolQuota | undefined,
    store: ToolQuotaStore | undefined,
    now = Date.now(),
  ): Promise<QuotaDecision> {
    const qps = configured?.qps ?? DEFAULT_QPS;
    const bucket = this.bucket(serverId);
    bucket.starts = bucket.starts.filter((reservation) => now - reservation.at < 1000);

    if (bucket.starts.length >= qps) {
      return { allowed: false, code: "E_QUOTA", message: `服务器 ${serverId} 超过 QPS 限制` };
    }

    // Concurrency admission happens before this controller. Reserve QPS immediately before the
    // durable daily counter so waiting callers consume neither quota until they own a dispatch slot.
    const reservation: StartReservation = { id: ++bucket.nextId, at: now };
    bucket.starts.push(reservation);
    const rollback = (): void => {
      bucket.starts = bucket.starts.filter((candidate) => candidate.id !== reservation.id);
    };

    if (configured?.dailyLimit !== undefined) {
      if (!store) {
        rollback();
        return {
          allowed: false,
          code: "E_QUOTA_STORE",
          message: `服务器 ${serverId} 配置了每日配额但没有持久化 quotaStore`,
        };
      }
      let daily: { allowed: boolean; used: number };
      try {
        daily = await store.consumeDaily({
          serverId,
          utcDate: new Date(now).toISOString().slice(0, 10),
          limit: configured.dailyLimit,
        });
      } catch {
        rollback();
        return {
          allowed: false,
          code: "E_QUOTA_STORE",
          message: `服务器 ${serverId} 的每日配额存储不可用`,
        };
      }
      if (!daily.allowed) {
        rollback();
        return {
          allowed: false,
          code: "E_QUOTA",
          message: `服务器 ${serverId} 超过每日调用限制`,
        };
      }
    }

    return { allowed: true };
  }

  private bucket(serverId: string): Bucket {
    let bucket = this.buckets.get(serverId);
    if (!bucket) {
      bucket = { starts: [], nextId: 0 };
      this.buckets.set(serverId, bucket);
    }
    return bucket;
  }
}
