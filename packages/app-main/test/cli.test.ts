import { describe, expect, it } from "vitest";
import { banner } from "../src/cli";

describe("CLI 骨架（S0）", () => {
  it("banner 包含包名与版本", () => {
    expect(banner()).toContain("@mx/app-main v0.1.0");
    expect(banner()).toContain("S0");
  });
});
