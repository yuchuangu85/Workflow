import { describe, expect, it } from "vitest";
import { agentPublicValue } from "../src/agent-public-value";

describe("Agent public privacy projection", () => {
  it("removes POSIX, drive, file URL, UNC and credentials without altering logical IDs", () => {
    const result = agentPublicValue({ paths: ["/private/var/workflow/data", "C:\\private\\data", "file:///private/secret.txt",
      "file://server/share/private", "\\\\server\\share\\private.txt", "\\\\?\\C:\\private\\data"],
      skillId: "root/anr-parser", evidenceRefs: ["log:main", "repo/src/Foo.kt"],
      reasoning: "private reasoning", apiKey: "private token", summary: "Bearer abcdefghijklmnop" });
    const text = JSON.stringify(result);
    for (const secret of ["/private", "secret.txt", "server", "private.txt", "private reasoning", "private token", "abcdefghijklmnop"])
      expect(text).not.toContain(secret);
    expect(result).toMatchObject({ skillId: "root/anr-parser", evidenceRefs: ["log:main", "repo/src/Foo.kt"] });
  });
});
