export type SemaphoreRelease = () => void;

export interface KeyedSemaphoreAcquireOptions {
  limit?: number;
  signal?: AbortSignal;
}

export interface KeyedSemaphoreOptions {
  defaultLimit?: number;
  maxWaitersPerKey?: number;
}

interface Waiter {
  limit: number;
  signal?: AbortSignal;
  abort?: () => void;
  resolve(release: SemaphoreRelease): void;
  reject(error: unknown): void;
}

interface KeyState {
  active: number;
  waiters: Waiter[];
}

const DEFAULT_LIMIT = 1;
const DEFAULT_MAX_WAITERS_PER_KEY = 10_000;

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

/** Process-local, cancellation-aware FIFO concurrency control partitioned by stable string keys. */
export class KeyedSemaphore {
  private readonly states = new Map<string, KeyState>();
  private readonly defaultLimit: number;
  private readonly maxWaitersPerKey: number;

  constructor(options: KeyedSemaphoreOptions = {}) {
    this.defaultLimit = positiveInteger(options.defaultLimit ?? DEFAULT_LIMIT, "defaultLimit");
    this.maxWaitersPerKey = positiveInteger(
      options.maxWaitersPerKey ?? DEFAULT_MAX_WAITERS_PER_KEY,
      "maxWaitersPerKey",
    );
  }

  acquire(key: string, options: KeyedSemaphoreAcquireOptions = {}): Promise<SemaphoreRelease> {
    if (!key) return Promise.reject(new RangeError("key must not be empty"));
    const limit = positiveInteger(options.limit ?? this.defaultLimit, "limit");
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));

    const state = this.state(key);
    if (state.waiters.length === 0 && state.active < limit) {
      state.active += 1;
      return Promise.resolve(this.releaseFor(key, state));
    }
    if (state.waiters.length >= this.maxWaitersPerKey) {
      return Promise.reject(new RangeError(`semaphore waiter limit exceeded for key: ${key}`));
    }

    return new Promise<SemaphoreRelease>((resolve, reject) => {
      const waiter: Waiter = { limit, signal: options.signal, resolve, reject };
      if (options.signal) {
        waiter.abort = () => {
          const index = state.waiters.indexOf(waiter);
          if (index < 0) return;
          state.waiters.splice(index, 1);
          reject(abortReason(options.signal!));
          this.drain(key, state);
        };
        options.signal.addEventListener("abort", waiter.abort, { once: true });
      }
      state.waiters.push(waiter);
    });
  }

  private state(key: string): KeyState {
    let state = this.states.get(key);
    if (!state) {
      state = { active: 0, waiters: [] };
      this.states.set(key, state);
    }
    return state;
  }

  private releaseFor(key: string, state: KeyState): SemaphoreRelease {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.active = Math.max(0, state.active - 1);
      this.drain(key, state);
    };
  }

  private drain(key: string, state: KeyState): void {
    while (state.waiters.length > 0) {
      const waiter = state.waiters[0]!;
      if (state.active >= waiter.limit) break;
      state.waiters.shift();
      waiter.signal?.removeEventListener("abort", waiter.abort!);
      state.active += 1;
      waiter.resolve(this.releaseFor(key, state));
    }
    if (state.active === 0 && state.waiters.length === 0) this.states.delete(key);
  }
}
