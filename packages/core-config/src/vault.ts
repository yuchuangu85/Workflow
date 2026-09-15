// Vault：凭证保管（主设计 §2 D8）。
// 文件内容使用 AES-256-GCM；桌面主进程必须通过系统保护器封装 32 字节主密钥。
// 安全约定（MCP 分册 §3.4）：真实值绝不入日志；list 只返回条目名。
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";

const VAULT_REF = /^vault:\/\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;
const MASTER_KEY_BYTES = 32;

export interface Vault {
  set(entry: string, value: string): Promise<void>;
  get(entry: string): Promise<string>;
  delete(entry: string): Promise<void>;
  list(): Promise<string[]>;
}

/** Host-provided OS keychain/safeStorage boundary. Implementations must not persist plaintext. */
export interface VaultKeyProtector {
  readonly name: string;
  protect(key: Buffer): Buffer;
  unprotect(protectedKey: Buffer): Buffer;
}

export interface FileVaultOptions {
  keyProtector?: VaultKeyProtector;
}

interface EntryFile {
  iv: string;
  tag: string;
  ciphertext: string;
}

function atomicWritePrivate(file: string, bytes: Buffer | string): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, bytes, { mode: 0o600 });
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function validMasterKey(key: Buffer, source: string): Buffer {
  if (key.length !== MASTER_KEY_BYTES) {
    throw new TypedError("E_AUTH", "vault 主密钥无效或无法解密", source);
  }
  return key;
}

function removePlaintextKey(file: string): void {
  if (!fs.existsSync(file)) return;
  try {
    const size = fs.statSync(file).size;
    if (size > 0) fs.writeFileSync(file, Buffer.alloc(size), { mode: 0o600 });
    fs.unlinkSync(file);
  } catch {
    throw new TypedError("E_AUTH", "无法移除旧版明文 vault 主密钥");
  }
}

export class FileVault implements Vault {
  private readonly legacyKeyPath: string;
  private readonly protectedKeyPath: string;
  private readonly dir: string;
  private readonly keyProtector?: VaultKeyProtector;
  private key: Buffer | undefined;

  constructor(vaultDir: string, options: FileVaultOptions = {}) {
    this.dir = vaultDir;
    this.legacyKeyPath = path.join(vaultDir, "vault.key");
    this.protectedKeyPath = path.join(vaultDir, "vault.key.safe");
    this.keyProtector = options.keyProtector;
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(vaultDir, 0o700);
  }

  private unwrapProtectedKey(): Buffer {
    if (!this.keyProtector) {
      throw new TypedError(
        "E_AUTH",
        "vault 主密钥已由系统安全存储保护，当前进程未提供解密后端",
      );
    }
    try {
      const key = validMasterKey(
        this.keyProtector.unprotect(fs.readFileSync(this.protectedKeyPath)),
        this.keyProtector.name,
      );
      // A prior migration may have wrapped the key but failed before deleting the legacy file.
      removePlaintextKey(this.legacyKeyPath);
      return key;
    } catch (error) {
      if (error instanceof TypedError) throw error;
      throw new TypedError(
        "E_AUTH",
        "系统安全存储无法解密 vault 主密钥",
        this.keyProtector.name,
      );
    }
  }

  private persistProtectedKey(key: Buffer): Buffer {
    const protector = this.keyProtector;
    if (!protector) return key;
    try {
      atomicWritePrivate(this.protectedKeyPath, protector.protect(key));
      const verified = validMasterKey(
        protector.unprotect(fs.readFileSync(this.protectedKeyPath)),
        protector.name,
      );
      if (!crypto.timingSafeEqual(key, verified)) {
        throw new TypedError("E_AUTH", "系统安全存储主密钥往返校验失败", protector.name);
      }
      removePlaintextKey(this.legacyKeyPath);
      return verified;
    } catch (error) {
      if (error instanceof TypedError) throw error;
      throw new TypedError("E_AUTH", "系统安全存储无法保护 vault 主密钥", protector.name);
    }
  }

  private loadKey(): Buffer {
    if (this.key) return this.key;
    if (fs.existsSync(this.protectedKeyPath)) {
      this.key = this.unwrapProtectedKey();
      return this.key;
    }
    if (fs.existsSync(this.legacyKeyPath)) {
      const legacy = validMasterKey(fs.readFileSync(this.legacyKeyPath), "legacy-file");
      this.key = this.persistProtectedKey(legacy);
      return this.key;
    }
    const fresh = crypto.randomBytes(MASTER_KEY_BYTES);
    if (this.keyProtector) {
      this.key = this.persistProtectedKey(fresh);
    } else {
      atomicWritePrivate(this.legacyKeyPath, fresh);
      this.key = fresh;
    }
    return this.key;
  }

  private entryFile(entry: string): string {
    if (!VAULT_REF.test("vault://" + entry)) {
      throw new TypedError("E_VALIDATION", "vault 条目名非法", entry);
    }
    return path.join(this.dir, entry + ".enc");
  }

  async set(entry: string, value: string): Promise<void> {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.loadKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const file: EntryFile = {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    atomicWritePrivate(this.entryFile(entry), JSON.stringify(file));
  }

  async get(entry: string): Promise<string> {
    const filePath = this.entryFile(entry);
    if (!fs.existsSync(filePath)) {
      throw new TypedError("E_NOT_FOUND", "vault 条目不存在", entry);
    }
    const file = JSON.parse(fs.readFileSync(filePath, "utf8")) as EntryFile;
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      this.loadKey(),
      Buffer.from(file.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(file.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(file.ciphertext, "base64")),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  }

  async delete(entry: string): Promise<void> {
    const filePath = this.entryFile(entry);
    if (!fs.existsSync(filePath)) {
      throw new TypedError("E_NOT_FOUND", "vault 条目不存在", entry);
    }
    fs.unlinkSync(filePath);
  }

  async list(): Promise<string[]> {
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith(".enc"))
      .map((f) => f.slice(0, -4));
  }
}

export function isVaultRef(v: string): boolean {
  return VAULT_REF.test(v);
}

// 递归解析对象中的 vault:// 引用（env/headers/apiKey/auth 等字段）。
export async function resolveVaultRefs<T>(value: T, vault: Vault): Promise<T> {
  if (typeof value === "string") {
    const m = VAULT_REF.exec(value);
    return m ? ((await vault.get(m[1])) as unknown as T) : value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(await resolveVaultRefs(item, vault));
    return out as unknown as T;
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = await resolveVaultRefs(v, vault);
    }
    return out as unknown as T;
  }
  return value;
}
