// Embedding provider 接口（主设计 §11.2 向量索引）：S10 LLM Client 注入真实实现。
export interface EmbeddingProvider {
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

// 确定性伪 embedding（测试与降级用）：字符哈希特征，保证同文同向量。
export class HashEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 128;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const v = new Array<number>(this.dimensions).fill(0);
      for (let i = 0; i < t.length; i += 1) {
        const idx = (t.charCodeAt(i) * 31 + i) % this.dimensions;
        v[idx] += 1;
      }
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / norm);
    });
  }
}
