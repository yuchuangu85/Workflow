import type { VaultKeyProtector } from "@jira/core-config";
import { TypedError } from "@jira/shared-ipc";

export interface ElectronSafeStoragePort {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?():
    | "basic_text"
    | "gnome_libsecret"
    | "kwallet"
    | "kwallet5"
    | "kwallet6"
    | "unknown";
}

function assertSecureBackend(storage: ElectronSafeStoragePort, platform: NodeJS.Platform): void {
  if (!storage.isEncryptionAvailable()) {
    throw new TypedError("E_AUTH", "Electron safeStorage 当前不可用");
  }
  if (platform !== "linux") return;
  const backend = storage.getSelectedStorageBackend?.() ?? "unknown";
  if (backend === "basic_text" || backend === "unknown") {
    throw new TypedError("E_AUTH", "Linux 未提供可验证的系统密码管理器", backend);
  }
}

/** Adapt Electron safeStorage without making core-config depend on Electron. */
export function createElectronVaultKeyProtector(
  storage: ElectronSafeStoragePort,
  platform: NodeJS.Platform = process.platform,
): VaultKeyProtector {
  return {
    name: "electron-safeStorage",
    protect(key) {
      assertSecureBackend(storage, platform);
      return storage.encryptString(key.toString("base64"));
    },
    unprotect(protectedKey) {
      assertSecureBackend(storage, platform);
      const encoded = storage.decryptString(protectedKey);
      return Buffer.from(encoded, "base64");
    },
  };
}
