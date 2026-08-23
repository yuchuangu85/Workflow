import { describe, expect, it } from "vitest";
import { HandoffController } from "../src/handoff";

const caps = {
  crash: { accepts: [], emits: ["network", "memory"] },
  network: { accepts: ["crash"], emits: ["business"] },
  business: { accepts: ["network"], emits: [] },
};

describe("HandoffController（S12）", () => {
  it("合法移交", () => {
    const hc = new HandoffController();
    const r = hc.request("crash", "network", caps, ["crash"], "根因在网络");
    expect(r.accepted).toBe(true);
    expect(r.chain).toEqual(["crash", "network"]);
  });

  it("emits 未声明拒绝", () => {
    const hc = new HandoffController();
    expect(hc.request("crash", "business", caps, ["crash"]).accepted).toBe(false);
  });

  it("链长超限拒绝（≤3）", () => {
    const hc = new HandoffController(3);
    const r = hc.request("network", "business", caps, ["crash", "network", "x"]);
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain("超限");
  });
});
