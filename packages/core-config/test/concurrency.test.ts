import { describe, expect, it } from "vitest";
import { KeyedSemaphore } from "../src/concurrency";

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("KeyedSemaphore", () => {
  it("admits strictly FIFO without barging and keeps release idempotent", async () => {
    const semaphore = new KeyedSemaphore();
    const firstRelease = await semaphore.acquire("provider", { limit: 1 });
    const order: number[] = [];
    const second = semaphore.acquire("provider", { limit: 1 }).then((release) => {
      order.push(2);
      return release;
    });
    const third = semaphore.acquire("provider", { limit: 1 }).then((release) => {
      order.push(3);
      return release;
    });

    firstRelease();
    const secondRelease = await second;
    expect(order).toEqual([2]);

    const fourth = semaphore.acquire("provider", { limit: 1 }).then((release) => {
      order.push(4);
      return release;
    });
    secondRelease();
    secondRelease();
    const thirdRelease = await third;
    expect(order).toEqual([2, 3]);
    thirdRelease();
    const fourthRelease = await fourth;
    expect(order).toEqual([2, 3, 4]);
    fourthRelease();
  });

  it("removes a cancelled waiter without consuming a slot or blocking followers", async () => {
    const semaphore = new KeyedSemaphore();
    const firstRelease = await semaphore.acquire("provider", { limit: 1 });
    const controller = new AbortController();
    const cancelled = semaphore.acquire("provider", { limit: 1, signal: controller.signal });
    const follower = semaphore.acquire("provider", { limit: 1 });

    controller.abort(new Error("cancelled while waiting"));
    await expect(cancelled).rejects.toThrow("cancelled while waiting");
    firstRelease();
    const followerRelease = await follower;
    followerRelease();
  });

  it("bounds queued waiters and recovers after a failure to enqueue", async () => {
    const semaphore = new KeyedSemaphore({ maxWaitersPerKey: 1 });
    const release = await semaphore.acquire("provider", { limit: 1 });
    const queued = semaphore.acquire("provider", { limit: 1 });
    await expect(semaphore.acquire("provider", { limit: 1 })).rejects.toThrow(/waiter/i);
    release();
    const queuedRelease = await queued;
    queuedRelease();
    const finalRelease = await semaphore.acquire("provider", { limit: 1 });
    finalRelease();
  });

  it("keeps independent keys independent", async () => {
    const semaphore = new KeyedSemaphore();
    const held = deferred<void>();
    const aRelease = await semaphore.acquire("a", { limit: 1 });
    const waitingA = semaphore.acquire("a", { limit: 1 }).then((release) => {
      held.resolve();
      release();
    });
    const bRelease = await semaphore.acquire("b", { limit: 1 });
    bRelease();
    expect(await Promise.race([held.promise.then(() => "a"), Promise.resolve("b")])).toBe("b");
    aRelease();
    await waitingA;
  });
});
