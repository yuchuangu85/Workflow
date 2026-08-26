import { describe, expect, it } from "vitest";
import { GateManager } from "../src/gate";
import { TypedError } from "@mx/shared-ipc";

describe("Gate（S12）", () => {
  it("请求/审批/驳回 + 重复处理拒绝", () => {
    const gate = new GateManager();
    const rec = gate.request("t1", "G1", { diff: "x" });
    expect(rec.status).toBe("pending");
    expect(gate.approve(rec.approvalId, "ok").status).toBe("approved");
    expect(() => gate.reject(rec.approvalId)).toThrow(TypedError);
  });

  it("TTL 过期拒绝（E_GATE_REQUIRED）", () => {
    let now = 1000;
    const gate = new GateManager({ approvalTtlSeconds: 10, now: () => now });
    const rec = gate.request("t1", "G4", {});
    now = 1000 + 11 * 1000;
    expect(() => gate.approve(rec.approvalId)).toThrow(TypedError);
  });

  it("日志下载与分析确认和四道审批门禁均独立记录", () => {
    const gate = new GateManager();
    for (const k of [
      "LOG_DOWNLOAD_DECISION",
      "LOG_DOWNLOAD",
      "LOG_ANALYSIS",
      "SOURCE_CONFIG",
      "SOURCE_SELECT",
      "SOURCE_LOCATE_CONFIRM",
      "G1",
      "G2",
      "G3",
      "G4",
    ] as const) {
      expect(gate.request("t1", k, {}).kind).toBe(k);
    }
  });
});
