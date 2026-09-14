// Embedding provider 接口（主设计 §11.2 向量索引）：S10 LLM Client 注入真实实现。
import { TypedError } from "@jira/shared-ipc";

export interface EmbeddingOptions {
  signal?: AbortSignal;
}

export interface EmbeddingProvider {
  readonly model: string;
  readonly version: string;
  readonly dimensions: number;
  embed(texts: string[], options?: EmbeddingOptions): Promise<number[][]>;
}

// 确定性伪 embedding（测试与降级用）：字符哈希特征，保证同文同向量。
export class HashEmbeddingProvider implements EmbeddingProvider {
  readonly model: string = "hash";
  readonly version: string = "1";
  readonly dimensions: number = 128;

  async embed(texts: string[], options: EmbeddingOptions = {}): Promise<number[][]> {
    const checkAbort = (): void => {
      if (options.signal?.aborted) throw new TypedError("E_TIMEOUT", "embedding cancelled");
    };
    checkAbort();
    return texts.map((t) => {
      checkAbort();
      const v = new Array<number>(this.dimensions).fill(0);
      for (let i = 0; i < t.length; i += 1) {
        if (i % 1024 === 0) checkAbort();
        const idx = (t.charCodeAt(i) * 31 + i) % this.dimensions;
        v[idx] += 1;
      }
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / norm);
    });
  }
}
