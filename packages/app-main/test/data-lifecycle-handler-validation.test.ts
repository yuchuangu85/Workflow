import { describe, expect, it } from "vitest";
import { validateManualCleanupConfirmPayload } from "../src/handlers";

const DIGEST = "a".repeat(64);
const HANDLE = "b".repeat(64);

function expectValidationError(payload: unknown): void {
  expect(() => validateManualCleanupConfirmPayload(payload)).toThrowError(
    expect.objectContaining({ code: "E_VALIDATION" }),
  );
}

describe("data lifecycle manual-cleanup IPC payload", () => {
  it("accepts the exact confirmed digest and opaque handles forwarded to the runtime", () => {
    expect(
      validateManualCleanupConfirmPayload({
        inventoryDigest: DIGEST,
        handles: [HANDLE],
        confirmed: true,
      }),
    ).toEqual({
      inventoryDigest: DIGEST,
      handles: [HANDLE],
      confirmed: true,
    });
  });

  it("rejects malformed confirmation payloads before they can reach lifecycle erasure", () => {
    for (const payload of [
      undefined,
      null,
      [],
      {},
      { inventoryDigest: "a".repeat(63), handles: [HANDLE], confirmed: true },
      { inventoryDigest: "A".repeat(64), handles: [HANDLE], confirmed: true },
      { inventoryDigest: DIGEST, handles: [], confirmed: true },
      { inventoryDigest: DIGEST, handles: ["b".repeat(63)], confirmed: true },
      { inventoryDigest: DIGEST, handles: [HANDLE, HANDLE], confirmed: true },
      { inventoryDigest: DIGEST, handles: [HANDLE], confirmed: false },
      { inventoryDigest: DIGEST, handles: [HANDLE], confirmed: "true" },
    ]) {
      expectValidationError(payload);
    }
  });
});
