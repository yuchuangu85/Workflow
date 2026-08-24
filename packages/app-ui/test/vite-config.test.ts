// @vitest-environment node
import { describe, expect, it } from "vitest";
import config from "../vite.config";

describe("Vite production build", () => {
  it("uses relative asset URLs so Electron file:// pages can load the renderer", () => {
    expect(config).toMatchObject({ base: "./" });
  });
});
