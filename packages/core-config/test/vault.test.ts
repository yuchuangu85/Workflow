import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { FileVault, isVaultRef, resolveVaultRefs } from "../src/vault";
import { TypedError } from "@jira/shared-ipc";

describe("FileVault（S1）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-vault-"));

  it("set/get/list/delete 往返正确且 list 不泄密", async () => {
    const v = new FileVault(dir);
    await v.set("jira-pat", "secret-pat-123");
    expect(await v.get("jira-pat")).toBe("secret-pat-123");
    expect(await v.list()).toEqual(["jira-pat"]);
    expect(fs.readFileSync(path.join(dir, "jira-pat.enc"), "utf8")).not.toContain("secret-pat-123");
    await v.delete("jira-pat");
    await expect(v.get("jira-pat")).rejects.toThrow(TypedError);
  });

  it("解析嵌套 vault:// 引用", async () => {
    const v = new FileVault(dir);
    await v.set("gw-key", "sk-abc");
    const resolved = await resolveVaultRefs(
      { env: { API_KEY: "vault://gw-key", URL: "https://x" }, list: ["vault://gw-key"] },
      v,
    );
    expect(resolved.env.API_KEY).toBe("sk-abc");
    expect(resolved.list[0]).toBe("sk-abc");
    expect(isVaultRef("vault://a-b.c")).toBe(true);
    expect(isVaultRef("plain")).toBe(false);
  });
});
