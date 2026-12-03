import { describe, expect, it, vi } from "vitest";
import { resolveSelectedAgentToolLoop } from "../src/handlers";

const configured = { providerId: "legacy" } as never;
const selected = { providerId: "selected" } as never;

describe("selected Agent Tool Loop resolution", () => {
  it("uses the current selected connection when a task has no snapshot", () => {
    const create = vi.fn(() => selected);
    const result = resolveSelectedAgentToolLoop(undefined, configured, {
      currentSelectedId: () => "workflow-ai-1",
      ownsProfile: (id): id is string => id === "workflow-ai-1",
      create,
    });

    expect(result).toBe(selected);
    expect(create).toHaveBeenCalledWith("workflow-ai-1", undefined);
  });

  it("keeps a task snapshot authoritative and passes its config hash", () => {
    const create = vi.fn(() => selected);
    const result = resolveSelectedAgentToolLoop(
      { profileId: "workflow-ai-1", configHash: "hash-1" },
      configured,
      {
        currentSelectedId: () => "workflow-ai-2",
        ownsProfile: (id): id is string => typeof id === "string" && id.startsWith("workflow-ai-"),
        create,
      },
    );

    expect(result).toBe(selected);
    expect(create).toHaveBeenCalledWith("workflow-ai-1", "hash-1");
  });

  it("does not borrow a current AI connection for a foreign snapshot", () => {
    const create = vi.fn(() => selected);
    const result = resolveSelectedAgentToolLoop(
      { profileId: "native-config", configHash: "hash-1" },
      configured,
      {
        currentSelectedId: () => "workflow-ai-1",
        ownsProfile: (id): id is string => id === "workflow-ai-1",
        create,
      },
    );

    expect(result).toBe(configured);
    expect(create).not.toHaveBeenCalled();
  });

  it("fails closed when a selected connection cannot build a loop", () => {
    expect(() =>
      resolveSelectedAgentToolLoop(undefined, undefined, {
        currentSelectedId: () => "workflow-ai-1",
        ownsProfile: () => true,
        create: () => undefined,
      }),
    ).toThrow("无法加载任务选定的 AI 连接");
  });
});
