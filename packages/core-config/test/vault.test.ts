import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileVault,
  isVaultRef,
  resolveVaultRefs,
  type VaultKeyProtector,
} from "../src/vault";
import { TypedError } from "@jira/shared-ipc";

const roots: string[] = [];
function fixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-vault-"));
  roots.push(dir);
  return dir;
}

function protector(): VaultKeyProtector {
  return {
    name: "test-keychain",
    protect: (key) => Buffer.concat([Buffer.from("wrapped:"), key]),
    unprotect: (wrapped) => wrapped.subarray(Buffer.from("wrapped:").length),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("FileVault（S1）", () => {
  it("set/get/list/delete 往返正确且 list 不泄密", async () => {
    const dir = fixture();
    const v = new FileVault(dir);
    await v.set("jira-pat", "secret-pat-123");
    expect(await v.get("jira-pat")).toBe("secret-pat-123");
    expect(await v.list()).toEqual(["jira-pat"]);
    expect(fs.readFileSync(path.join(dir, "jira-pat.enc"), "utf8")).not.toContain(
      "secret-pat-123",
    );
    await v.delete("jira-pat");
    await expect(v.get("jira-pat")).rejects.toThrow(TypedError);
  });

  it("解析嵌套 vault:// 引用", async () => {
    const dir = fixture();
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

  it("通过系统保护器封装新主密钥，不生成明文 vault.key", async () => {
    const dir = fixture();
    const v = new FileVault(dir, { keyProtector: protector() });
    await v.set("token", "secret");
    expect(fs.existsSync(path.join(dir, "vault.key"))).toBe(false);
    const wrapped = fs.readFileSync(path.join(dir, "vault.key.safe"));
    expect(wrapped.subarray(0, 8).toString()).toBe("wrapped:");
    expect(await new FileVault(dir, { keyProtector: protector() }).get("token")).toBe("secret");
  });

  it("首次安全读取时迁移旧明文主密钥并保留已有条目", async () => {
    const dir = fixture();
    const legacy = new FileVault(dir);
    await legacy.set("token", "legacy-secret");
    expect(fs.existsSync(path.join(dir, "vault.key"))).toBe(true);

    const secured = new FileVault(dir, { keyProtector: protector() });
    expect(await secured.get("token")).toBe("legacy-secret");
    expect(fs.existsSync(path.join(dir, "vault.key"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "vault.key.safe"))).toBe(true);
  });

  it("受保护主密钥缺少系统后端或解密结果损坏时 fail closed", async () => {
    const dir = fixture();
    const secured = new FileVault(dir, { keyProtector: protector() });
    await secured.set("token", "secret");
    await expect(new FileVault(dir).get("token")).rejects.toThrow(/未提供解密后端/);

    const broken: VaultKeyProtector = {
      name: "broken-keychain",
      protect: (key) => key,
      unprotect: () => Buffer.alloc(4),
    };
    await expect(new FileVault(dir, { keyProtector: broken }).get("token")).rejects.toThrow(
      /主密钥无效/,
    );
  });
});
