// SourceIndexService：联合检索（主设计 §11.3 跨仓库定位）。
// 符号精确命中优先；语义向量召回兜底；blame 证据关联。
import * as fs from "fs";
import * as path from "path";
import { createLogger } from "@mx/shared-telemetry";
import { HashEmbeddingProvider, type EmbeddingProvider } from "./embedding";
import { blameLine, type BlameLine } from "./blame";
import { SymbolIndex, type SymbolEntry } from "./symbols";
import { VectorIndex } from "./vector";
import type { RepoManager } from "./manager";

const log = createLogger("source.index");

export interface LocateRequest {
  query: string;
  kind: "symbol" | "semantic";
  topK?: number;
  repos?: string[];
}

export interface Suspect {
  repoId: string;
  file: string;
  line: number;
  symbol?: string;
  score: number;
  hitBy: "symbol" | "semantic";
  evidence: string;
}

export interface SourceIndexServiceOptions {
  manager: RepoManager;
  embedding?: EmbeddingProvider;
  indexRoot?: string;
}

export class SourceIndexService {
  private readonly symbols = new SymbolIndex();
  private readonly vectors: VectorIndex;

  constructor(private readonly options: SourceIndexServiceOptions) {
    this.vectors = new VectorIndex(
      options.embedding ?? new HashEmbeddingProvider(),
      options.indexRoot ? path.join(options.indexRoot, "vectors.json") : undefined,
    );
  }

  // 构建/增量（head 未变跳过）与向量重建。
  async build(repoId: string): Promise<{ symbols: number; vectors: number }> {
    const status = this.options.manager.status(repoId);
    const root = status.mode === "local" ? status.path : status.path;
    const symbols = this.symbols.build(repoId, root, status.head);
    const entries = this.symbols.entries(repoId);
    const vectors = await this.vectors.build(repoId, entries, (file) =>
      this.readText(repoId, file),
    );
    log.info({ repoId, symbols, vectors }, "index built");
    return { symbols, vectors };
  }

  private readText(repoId: string, file: string): string | null {
    try {
      const status = this.options.manager.status(repoId);
      if (status.mode === "local") {
        const full = path.join(status.path, file);
        return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
      }
      return null; // 远程 none 的向量构建在 S10（有 embedding 后）扩展
    } catch {
      return null;
    }
  }

  async locate(req: LocateRequest): Promise<Suspect[]> {
    const repos = req.repos;
    if (req.kind === "symbol") {
      const hits = this.symbols.find({ symbol: req.query }, repos);
      return hits.slice(0, req.topK ?? 20).map((e) => this.toSuspect(e));
    }
    const vecHits = await this.vectors.search(req.query, req.topK ?? 20, repos);
    return vecHits.map((h) => ({
      repoId: h.doc.repoId,
      file: h.doc.file,
      line: h.doc.line,
      score: Number(h.score.toFixed(3)),
      hitBy: "semantic",
      evidence: h.doc.text.slice(0, 120),
    }));
  }

  private toSuspect(e: SymbolEntry): Suspect {
    return {
      repoId: e.repoId,
      file: e.file,
      line: e.line,
      symbol: e.symbol,
      score: 1,
      hitBy: "symbol",
      evidence: e.signature,
    };
  }

  // 回归关联：blame + ticketRefs（主设计 §11.3 第 3 步）。
  async blame(repoId: string, file: string, line: number): Promise<BlameLine> {
    const status = this.options.manager.status(repoId);
    return blameLine(status.path, file, line);
  }
}
