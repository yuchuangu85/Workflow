import { describe, expect, it } from "vitest";
import {
  deepFreezePluginValue,
  toolAllowed,
  validatePluginDescriptor,
} from "../src/isolated-plugin-protocol";

const descriptor = {
  id: "plugin-agent",
  name: "Plugin Agent",
  version: "1.0.0",
  category: ["general"],
  description: "isolated",
  match: {},
  tools: {
    allow: ["shared", "descriptor-only", "approval"],
    deny: ["descriptor-deny"],
    requiresApproval: ["approval"],
  },
  parallelizable: true,
  handoff: { accepts: [], emits: [] },
  manifestVersion: 1,
};

describe("isolated plugin protocol policy", () => {
  it("binds descriptor identity to the trusted host expectation", () => {
    expect(validatePluginDescriptor(descriptor, "plugin-agent").id).toBe("plugin-agent");
    expect(() => validatePluginDescriptor(descriptor, "other-agent")).toThrow(/宿主期望/);
  });

  it("deep-freezes the descriptor clone and nested permission arrays", () => {
    const clone = validatePluginDescriptor(descriptor, "plugin-agent");
    expect(Object.isFrozen(clone)).toBe(true);
    expect(Object.isFrozen(clone.tools)).toBe(true);
    expect(Object.isFrozen(clone.tools?.allow)).toBe(true);
    expect(() => (clone.tools!.allow as string[]).push("widened")).toThrow();
    const context = deepFreezePluginValue({ nested: { values: ["immutable"] } });
    expect(Object.isFrozen(context.nested)).toBe(true);
    expect(Object.isFrozen(context.nested.values)).toBe(true);
  });

  it("defaults deny and requires both host and descriptor allow", () => {
    expect(toolAllowed(undefined, descriptor.tools, "shared")).toBe(false);
    expect(toolAllowed({ allow: ["shared"] }, undefined, "shared")).toBe(false);
    expect(toolAllowed({ allow: ["shared"] }, descriptor.tools, "shared")).toBe(true);
    expect(toolAllowed({ allow: ["host-only"] }, descriptor.tools, "host-only")).toBe(false);
    expect(toolAllowed({ allow: ["descriptor-only"] }, descriptor.tools, "descriptor-only")).toBe(
      true,
    );
  });

  it("applies host/descriptor deny and approval-required precedence", () => {
    expect(toolAllowed({ allow: ["*"] }, descriptor.tools, "descriptor-deny")).toBe(false);
    expect(toolAllowed({ allow: ["*"], deny: ["shared"] }, descriptor.tools, "shared")).toBe(false);
    expect(toolAllowed({ allow: ["*"] }, descriptor.tools, "approval")).toBe(false);
  });
});
