// Vault：凭证保管（主设计 §2 D8）。
// S1 落地文件后端（AES-256-GCM，keyfile 0600）；Electron safeStorage 后端在桌面形态接入时启用。
// 安全约定（MCP 分册 §3.4）：真实值绝不入日志；list 只返回条目名。
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";

const VAULT_REF = /^vault:\/\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

export interface Vault {
  set(entry: string, value: string): Promise<void>;
  get(entry: string): Promise<string>;
  delete(entry: string): Promise<void>;
  list(): Promise<string[]>;
}

interface EntryFile {
  iv: string;
  tag: string;
  ciphertext: string;
}

export class FileVault implements Vault {
  private readonly keyPath: string;
  private readonly dir: string;
  private key: Buffer | undefined;

  constructor(vaultDir: string) {
    this.dir = vaultDir;
    this.keyPath = path.join(vaultDir, "vault.key");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  }

  private loadKey(): Buffer {
    if (this.key) return this.key;
    if (!fs.existsSync(this.keyPath)) {
      const fresh = crypto.randomBytes(32);
      fs.writeFileSync(this.keyPath, fresh, { mode: 0o600 });
    }
    this.key = fs.readFileSync(this.keyPath);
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
    fs.writeFileSync(this.entryFile(entry), JSON.stringify(file), { mode: 0o600 });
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
