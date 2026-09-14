import { describe, expect, it } from "vitest";
import {
  CHANNEL_NAME_PATTERN,
  CHANNELS,
  TOPICS,
  isIpcEnvelope,
  isIpcErrorCode,
  isSkillIdentityPayload,
  isSkillLevel,
} from "../src/index";

describe("shared-ipc 协议骨架（S0）", () => {
  it("所有 channel 常量符合 <域>.<动作> 命名", () => {
    const flat: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") {
        flat.push(v);
        return;
      }
      if (typeof v === "object" && v !== null) {
        for (const k of Object.keys(v as Record<string, unknown>)) {
          walk((v as Record<string, unknown>)[k]);
        }
      }
    };
    walk(CHANNELS);
    walk(TOPICS);
    expect(flat.length).toBeGreaterThan(50);
    for (const name of flat) expect(CHANNEL_NAME_PATTERN.test(name)).toBe(true);
  });

  it("isIpcErrorCode 校验错误码", () => {
    expect(isIpcErrorCode("E_GATE_REQUIRED")).toBe(true);
    expect(isIpcErrorCode("E_UNKNOWN")).toBe(false);
    expect(isIpcErrorCode(42)).toBe(false);
  });

  it("Node Skill scope payload 必须包含精确 level", () => {
    expect(isSkillLevel("builtin")).toBe(true);
    expect(isSkillLevel("user")).toBe(true);
    expect(isSkillLevel("project")).toBe(true);
    expect(isSkillLevel("workspace")).toBe(false);

    expect(isSkillIdentityPayload({ id: "commit.conventional", level: "builtin" })).toBe(true);
    expect(isSkillIdentityPayload({ id: "commit.conventional" })).toBe(false);
    expect(isSkillIdentityPayload({ id: "", level: "user" })).toBe(false);
    expect(isSkillIdentityPayload({ id: "commit.team", level: "workspace" })).toBe(false);
  });

  it("isIpcEnvelope 识别四类信封", () => {
    const meta = { ts: Date.now() };
    expect(
      isIpcEnvelope({ kind: "req", requestId: "r1", channel: "ticket.pull", payload: {}, meta }),
    ).toBe(true);
    expect(isIpcEnvelope({ kind: "res", requestId: "r1", ok: true, data: {}, meta })).toBe(true);
    expect(
      isIpcEnvelope({
        kind: "err",
        requestId: "r1",
        ok: false,
        error: { code: "E_TIMEOUT", message: "x" },
        meta,
      }),
    ).toBe(true);
    expect(
      isIpcEnvelope({ kind: "evt", eventId: "e1", topic: "task.done", payload: {}, meta }),
    ).toBe(true);
    expect(isIpcEnvelope({ kind: "req", requestId: "r1", channel: 1, payload: {}, meta })).toBe(
      false,
    );
  });
});
