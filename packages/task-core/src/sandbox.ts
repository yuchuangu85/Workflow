// File Sandbox（主设计 §14.2）：限定工作副本白名单写入，拒 .git 内与符号链接逃逸。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@mx/shared-ipc";

export class FileSandbox {
  constructor(private readonly allowedRoots: string[]) {}

  private resolve(relPath: string): { root: string; full: string } {
    const root = this.allowedRoots.find((r) => {
      const full = path.resolve(r, relPath);
      return full.startsWith(path.resolve(r) + path.sep) || full === path.resolve(r);
    });
    if (!root) throw new TypedError("E_SANDBOX_DENIED", "路径不在工作副本内: " + relPath);
    return { root, full: path.resolve(root, relPath) };
  }

  private assertSafe(full: string, root: string): void {
    const realRoot = fs.realpathSync(root);
    if (full.includes(path.join(".git"))) {
      throw new TypedError("E_SANDBOX_DENIED", "禁止写入 .git 目录");
    }
    // 符号链接逃逸：父目录 realpath 必须在 root 内。
    let dir = path.dirname(full);
    while (dir.length >= realRoot.length) {
      if (fs.existsSync(dir)) {
        const real = fs.realpathSync(dir);
        if (!real.startsWith(realRoot)) {
          throw new TypedError("E_SANDBOX_DENIED", "符号链接逃逸被拒绝: " + dir);
        }
        break;
      }
      dir = path.dirname(dir);
    }
  }

  write(relPath: string, content: string): void {
    const { root, full } = this.resolve(relPath);
    this.assertSafe(full, root);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  read(relPath: string): string {
    const { root, full } = this.resolve(relPath);
    this.assertSafe(full, root);
    if (!fs.existsSync(full)) throw new TypedError("E_NOT_FOUND", "文件不存在: " + relPath);
    return fs.readFileSync(full, "utf8");
  }
}

// zip-slip 防护：解压条目名校验（主设计 §8 N4）。
export function isSafeExtractPath(entryName: string): boolean {
  if (path.isAbsolute(entryName)) return false;
  if (entryName.includes(".." + path.sep) || entryName.includes("..")) return false;
  return true;
}
