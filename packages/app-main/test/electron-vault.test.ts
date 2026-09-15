import { describe, expect, it, vi } from "vitest";
import { createElectronVaultKeyProtector } from "../src/electron-vault";

function storage(overrides: Record<string, unknown> = {}) {
  return {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => "gnome_libsecret" as const),
    encryptString: vi.fn((plain: string) => Buffer.from(`safe:${plain}`, "utf8")),
    decryptString: vi.fn((encrypted: Buffer) => encrypted.toString("utf8").slice(5)),
    ...overrides,
  };
}

describe("Electron vault key protector", () => {
  it("round-trips a master key through safeStorage without exposing raw bytes", () => {
    const port = storage();
    const protector = createElectronVaultKeyProtector(port, "darwin");
    const key = Buffer.alloc(32, 7);
    const encrypted = protector.protect(key);
    expect(encrypted.equals(key)).toBe(false);
    expect(port.encryptString).toHaveBeenCalledWith(key.toString("base64"));
    expect(protector.unprotect(encrypted)).toEqual(key);
  });

  it("fails closed when encryption is unavailable", () => {
    const protector = createElectronVaultKeyProtector(
      storage({ isEncryptionAvailable: vi.fn(() => false) }),
      "win32",
    );
    expect(() => protector.protect(Buffer.alloc(32))).toThrow(/safeStorage/);
  });

  it.each(["basic_text", "unknown"] as const)(
    "rejects insecure Linux backend %s",
    (backend) => {
      const protector = createElectronVaultKeyProtector(
        storage({ getSelectedStorageBackend: vi.fn(() => backend) }),
        "linux",
      );
      expect(() => protector.protect(Buffer.alloc(32))).toThrow(/系统密码管理器/);
    },
  );
});
