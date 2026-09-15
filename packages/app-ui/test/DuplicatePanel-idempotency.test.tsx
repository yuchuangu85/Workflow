import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { DuplicatePanel } from "../src/components/DuplicatePanel";

const result = {
  groups: [
    {
      id: "grp_MX-1_MX-2",
      representative: "MX-1",
      members: ["MX-1", "MX-2"],
      confidence: 0.92,
    },
  ],
  decisions: [],
  candidates: [],
};

function installCryptoStub(): void {
  const digest = vi.fn(async (_algorithm: AlgorithmIdentifier, data: BufferSource) => {
    const input = new Uint8Array(data as ArrayBuffer);
    const output = new Uint8Array(32);
    input.forEach((byte, index) => {
      output[index % output.length] = (output[index % output.length] + byte + index) % 256;
    });
    return output.buffer;
  });
  vi.stubGlobal("crypto", {
    randomUUID: vi.fn(() => "11111111-1111-4111-8111-111111111111"),
    subtle: { digest },
  });
}

function makeBridge(): {
  bridge: IpcBridge;
  confirmPayloads: Array<Record<string, unknown>>;
} {
  const confirmPayloads: Array<Record<string, unknown>> = [];
  let confirmAttempts = 0;
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      if (channel === "ticket.duplicate.find") return { ok: true, data: { jobId: "dup_1" } };
      if (channel === "ticket.duplicate.result") return { ok: true, data: result };
      if (channel === "ticket.duplicate.confirm") {
        confirmPayloads.push(payload as Record<string, unknown>);
        confirmAttempts += 1;
        if (confirmAttempts === 1) {
          return { ok: false, error: { code: "E_RETRY", message: "temporary failure" } };
        }
        return { ok: true, data: { ok: true } };
      }
      return { ok: true, data: {} };
    },
    on: (topic, handler) => {
      if (topic === "task.progress") {
        handler({ jobId: "dup_1", phase: "done", percent: 100, message: "完成：1 组" });
      }
      return () => undefined;
    },
  };
  return { bridge, confirmPayloads };
}

async function loadAndConfirm(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByText("开始查找"));
  });
  await screen.findByText(/重复组 #/);
  await act(async () => {
    fireEvent.click(screen.getByText("确认重复（写 duplicate 链接）"));
  });
  await vi.waitFor(() => {
    expect(screen.queryByText(/temporary failure/)).toBeTruthy();
  });
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("DuplicatePanel stable mutation key", () => {
  it("reuses the pending key after failure and remount, then clears it after success", async () => {
    installCryptoStub();
    const { bridge, confirmPayloads } = makeBridge();
    const first = render(
      <DuplicatePanel bridge={bridge} mode="byKey" baseKey="MX-1" onClose={vi.fn()} />,
    );

    await loadAndConfirm();
    expect(confirmPayloads).toHaveLength(1);
    expect(confirmPayloads[0].idempotencyKey).toBe("11111111-1111-4111-8111-111111111111");
    const pendingKeys = Object.keys(localStorage).filter((key) =>
      key.startsWith("mx.duplicate.pending."),
    );
    expect(pendingKeys).toHaveLength(1);
    expect(pendingKeys[0]).not.toContain("MX-1");

    first.unmount();
    render(<DuplicatePanel bridge={bridge} mode="byKey" baseKey="MX-1" onClose={vi.fn()} />);
    await act(async () => {
      fireEvent.click(screen.getByText("开始查找"));
    });
    await screen.findByText(/重复组 #/);
    await act(async () => {
      fireEvent.click(screen.getByText("确认重复（写 duplicate 链接）"));
    });

    await vi.waitFor(() => expect(confirmPayloads).toHaveLength(2));
    expect(confirmPayloads[1].idempotencyKey).toBe(confirmPayloads[0].idempotencyKey);
    await vi.waitFor(() => {
      expect(
        Object.keys(localStorage).filter((key) => key.startsWith("mx.duplicate.pending.")),
      ).toHaveLength(0);
    });
    expect(globalThis.crypto.randomUUID).toHaveBeenCalledTimes(1);
  });

  it("fails closed before IPC when the pending key cannot be persisted", async () => {
    installCryptoStub();
    const { bridge, confirmPayloads } = makeBridge();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    render(<DuplicatePanel bridge={bridge} mode="byKey" baseKey="MX-1" onClose={vi.fn()} />);

    await act(async () => {
      fireEvent.click(screen.getByText("开始查找"));
    });
    await screen.findByText(/重复组 #/);
    await act(async () => {
      fireEvent.click(screen.getByText("确认重复（写 duplicate 链接）"));
    });

    expect(await screen.findByText(/storage unavailable/)).toBeTruthy();
    expect(confirmPayloads).toHaveLength(0);
  });
});
