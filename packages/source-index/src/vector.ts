// 向量索引（主设计 §11.2）：函数级切片（符号条目 + 内容窗口）、余弦检索、JSON 持久化。
import * as fs from "fs";
import * as path from "path";
import type { EmbeddingProvider } from "./embedding";
import type { SymbolEntry } from "./symbols";

export interface VecDoc {
  id: string;
  repoId: string;
  file: string;
  line: number;
  text: string;
  vector: number[];
}

export interface VecHit {
  doc: VecDoc;
  score: number;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return dot;
}

export class VectorIndex {
  private readonly docs = new Map<string, VecDoc>();

  constructor(
    private readonly provider: EmbeddingProvider,
    private readonly storeFile?: string,
  ) {
    if (storeFile && fs.existsSync(storeFile)) {
      const list = JSON.parse(fs.readFileSync(storeFile, "utf8")) as VecDoc[];
      for (const d of list) this.docs.set(d.id, d);
    }
  }

  async build(
    repoId: string,
    entries: SymbolEntry[],
    readContent: (file: string) => string | null,
  ): Promise<number> {
    const texts: Array<{ id: string; entry: SymbolEntry; text: string }> = [];
    for (const e of entries) {
      const content = readContent(e.file);
      const snippet = content
        ? content
            .split("\n")
            .slice(Math.max(0, e.line - 1), e.line + 8)
            .join("\n")
        : e.signature;
      texts.push({
        id: repoId + ":" + e.file + ":" + e.line,
        entry: e,
        text: e.signature + "\n" + snippet,
      });
    }
    const vectors = await this.provider.embed(texts.map((t) => t.text));
    for (let i = 0; i < texts.length; i += 1) {
      this.docs.set(texts[i].id, {
        id: texts[i].id,
        repoId,
        file: texts[i].entry.file,
        line: texts[i].entry.line,
        text: texts[i].text,
        vector: vectors[i],
      });
    }
    if (this.storeFile) {
      fs.mkdirSync(path.dirname(this.storeFile), { recursive: true });
      fs.writeFileSync(this.storeFile, JSON.stringify([...this.docs.values()]));
    }
    return texts.length;
  }

  async search(query: string, topK: number, repos?: string[]): Promise<VecHit[]> {
    const [qv] = await this.provider.embed([query]);
    const hits: VecHit[] = [];
    for (const doc of this.docs.values()) {
      if (repos && !repos.includes(doc.repoId)) continue;
      hits.push({ doc, score: cosine(qv, doc.vector) });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, topK);
  }

  get size(): number {
    return this.docs.size;
  }
}
