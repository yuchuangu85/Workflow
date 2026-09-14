// 符号索引（主设计 §11.2 AST 符号索引）：v1 用多语言正则扫描器（后续可换 tree-sitter）。
import * as fs from "fs";
import * as path from "path";
import { validateRepoRelativePath } from "./path-security";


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
    /(?:public|private|protected)?\s*[A-Za-z0-9_<>, ?[\]]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/g,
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

/** Parse source text; paths always belong to the repository, never the host. */
export function scanSymbols(repoId: string, file: string, content: string): SymbolEntry[] {
  const relative = validateRepoRelativePath(file);
  const ext = path.extname(relative);
  const entries: SymbolEntry[] = [];
  const seen = new Set<string>();
  // Line offsets avoid quadratic prefix splitting for large source files.
  const newlines: number[] = [];
  for (let i = 0; i < content.length; i++) if (content[i] === "\n") newlines.push(i);
  for (const template of EXT_PATTERNS[ext] ?? []) {
    const pattern = new RegExp(template.source, template.flags);
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      let lo = 0; let hi = newlines.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (newlines[mid] < match.index) lo = mid + 1; else hi = mid;
      }
      const line = lo + 1;
      const key = `${line}:${match[1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ repoId, file: relative, line, symbol: match[1], kind: ext,
        signature: match[0].trim().slice(0, 120) });
    }
  }
  return entries;
}

export function isSourceFile(file: string): boolean {
  return SUPPORTED_EXTS.has(path.extname(file));
}

export class SymbolIndex {
  private readonly bySymbol = new Map<string, SymbolEntry[]>();

  constructor(entries: SymbolEntry[] = []) {
    for (const entry of entries) {
      const list = this.bySymbol.get(entry.symbol) ?? [];
      list.push({ ...entry }); this.bySymbol.set(entry.symbol, list);
    }
  }

  /** Standalone synchronous scanner. Service uses staged, budgeted async builds. */
  build(repoId: string, root: string, head: string | null): number {
    void head; // A matching HEAD does not imply an unchanged working tree.
    const entries: SymbolEntry[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          if (["node_modules", ".git", "dist"].includes(e.name)) continue;
          walk(full);
        } else if (e.isFile() && isSourceFile(e.name)) {
          entries.push(...scanSymbols(repoId, path.relative(root, full).split(path.sep).join("/"), fs.readFileSync(full, "utf8")));
        }
      }
    };
    walk(root); // A failed read must not erase the last successful index.
    this.replace(repoId, entries);
    return entries.length;
  }

  replace(repoId: string, entries: SymbolEntry[]): void {
    for (const [symbol, list] of this.bySymbol) {
      const keep = list.filter((entry) => entry.repoId !== repoId);
      if (keep.length) this.bySymbol.set(symbol, keep); else this.bySymbol.delete(symbol);
    }
    for (const entry of entries) {
      const list = this.bySymbol.get(entry.symbol) ?? [];
      list.push({ ...entry }); this.bySymbol.set(entry.symbol, list);
    }
  }

  find(query: SymbolQuery, repos?: string[], limit = Infinity): SymbolEntry[] {
    const allowed = repos ? new Set(repos) : undefined;
    const hits: SymbolEntry[] = [];
    for (const entry of this.bySymbol.get(query.symbol) ?? []) {
      if (allowed && !allowed.has(entry.repoId)) continue;
      if (query.kind && entry.kind !== query.kind) continue;
      hits.push({ ...entry });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  entries(repoId?: string): SymbolEntry[] {
    return [...this.bySymbol.values()].flat().filter((e) => repoId === undefined || e.repoId === repoId)
      .map((e) => ({ ...e }));
  }
}
