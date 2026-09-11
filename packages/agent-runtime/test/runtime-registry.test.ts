import { describe, expect, it, vi } from "vitest";
import { AgentRuntimeRegistry, type AgentRuntimeProvider } from "../src/runtime";

function provider(id: string): AgentRuntimeProvider {
  return {
    id,
    execute: vi.fn(),
    cancel: vi.fn(),
  };
}

describe("AgentRuntimeRegistry", () => {
  it("registers, lists, resolves and unregisters providers", () => {
    const registry = new AgentRuntimeRegistry();
    registry.register(provider("zeta"));
    registry.register(provider("alpha"));

    expect(registry.list()).toEqual(["alpha", "zeta"]);
    expect(registry.require("alpha").id).toBe("alpha");

    registry.unregister("alpha");
    expect(registry.get("alpha")).toBeUndefined();
  });

  it("fails closed on duplicate or missing providers", () => {
    const registry = new AgentRuntimeRegistry();
    registry.register(provider("codex-local"));

    expect(() => registry.register(provider("codex-local"))).toThrow("id 重复");
    expect(() => registry.require("missing")).toThrow("provider 不存在");
  });
});
