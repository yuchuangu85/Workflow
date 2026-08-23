// 符号索引（主设计 §11.2 AST 符号索引）：v1 用多语言正则扫描器（后续可换 tree-sitter）。
import * as fs from "fs";
import * as path from "path";
import { createLogger } from "@mx/shared-telemetry";

const log = createLogger("source.symbols");

export interface SymbolEntry {
  repoId: string;
  file: string;
  line: number;
  symbol: string;
  kind: string;
  signature: string;
}

export interface SymbolQuery {
  symbol: string;
  kind?: string;
}

const EXT_PATTERNS: Record<string, RegExp[]> = {
  ".kt": [
    /(?:class|interface|object|data class)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    /(?:fun|suspend fun)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  ],
  ".java": [
    /(?:class|interface|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    /(?:public|private|protected)?\s*[A-Za-z0-9_<>, ?\[\]]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/g,
  ],
  ".ts": [
    /export (?:class|interface|function|const)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    /(?:function|async function)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  ],
  ".tsx": [/export (?:default )?(?:function|class|const)\s+([A-Za-z_][A-Za-z0-9_]*)/g],
  ".swift": [/(?:class|struct|enum|protocol|func)\s+([A-Za-z_][A-Za-z0-9_]*)/g],
  ".py": [/^\s*(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm],
};

const SUPPORTED_EXTS = new Set(Object.keys(EXT_PATTERNS));

export class SymbolIndex {
  private readonly bySymbol = new Map<string, SymbolEntry[]>();
  private readonly builtHeads = new Map<string, string>();

  // 构建（local/shallow 全量扫描）；head 未变则跳过（增量判定）。
  build(repoId: string, root: string, head: string | null): number {
    if (this.builtHeads.get(repoId) === head) return 0;
    this.builtHeads.set(repoId, head ?? "");
    let count = 0;
    if (!fs.existsSync(root)) return 0;
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === "node_modules" || e.name === ".git" || e.name === "dist") continue;
          walk(full);
        } else if (e.isFile() && SUPPORTED_EXTS.has(path.extname(e.name))) {
          count += this.scanFile(repoId, full);
        }
      }
    };
    walk(root);
    log.debug({ repoId, count }, "symbol index built");
    return count;
  }

  private scanFile(repoId: string, file: string): number {
    const ext = path.extname(file);
    const patterns = EXT_PATTERNS[ext] ?? [];
    const content = fs.readFileSync(file, "utf8");
    const rel = file.replace(/\\/g, "/");
    let count = 0;
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(content)) !== null) {
        const symbol = m[1];
        const upto = content.slice(0, m.index);
        const line = upto.split("\n").length;
        const entry: SymbolEntry = {
          repoId,
          file: rel,
          line,
          symbol,
          kind: ext,
          signature: m[0].trim().slice(0, 120),
        };
        const list = this.bySymbol.get(symbol) ?? [];
        list.push(entry);
        this.bySymbol.set(symbol, list);
        count += 1;
      }
    }
    return count;
  }

  // O(1) 精确命中（堆栈符号 → 文件:行号）。
  find(query: SymbolQuery, repos?: string[]): SymbolEntry[] {
    const entries = this.bySymbol.get(query.symbol) ?? [];
    return entries.filter(
      (e) => (!repos || repos.includes(e.repoId)) && (!query.kind || e.kind === query.kind),
    );
  }

  entries(repoId: string): SymbolEntry[] {
    const out: SymbolEntry[] = [];
    for (const list of this.bySymbol.values()) {
      for (const e of list) if (e.repoId === repoId) out.push(e);
    }
    return out;
  }
}
