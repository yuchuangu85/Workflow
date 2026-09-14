import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { RepoManager } from "../src/manager";
import { SourceIndexService } from "../src/service";
import { HashEmbeddingProvider } from "../src/embedding";

// Explicit scale acceptance, not part of the quick developer loop.
it.runIf(process.env.WORKFLOW_SOURCE_INDEX_SCALE === "1")("200001 real source paths: symbol-only default, bounded RSS and symbol lookup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-index-scale-"));
  try {
    const repo = path.join(root, "repo"); fs.mkdirSync(repo);
    const empty = path.join(root, "empty"); fs.writeFileSync(empty, "");
    // Hardlinks keep fixture disk usage low while exercising 200001 real directory entries/reads.
    for (let dir = 0; dir < 100; dir++) {
      const dirPath = path.join(repo, `d${dir}`); fs.mkdirSync(dirPath);
      for (let file = 0; file < 2000; file++) fs.linkSync(empty, path.join(dirPath, `f${file}.kt`));
    }
    fs.writeFileSync(path.join(repo, "needle.kt"), "class ScaleNeedle {}\n");
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([{ id: "scale", kind: "local", path: repo }]);
    const embedding = new HashEmbeddingProvider(); let calls = 0;
    const service = new SourceIndexService({ manager, indexRoot: path.join(root, "index"), embedding: {
      model: embedding.model, version: embedding.version, dimensions: embedding.dimensions,
      embed: async (texts) => { calls++; return embedding.embed(texts); },
    } });
    const start = performance.now(); const result = await service.build("scale");
    const buildMs = performance.now() - start;
    const locateStart = performance.now(); const hits = await service.locate({ kind: "symbol", query: "ScaleNeedle" });
    const locateMs = performance.now() - locateStart;
    expect(result.files).toBe(200001); expect(result.symbolOnly).toBe(true);
    expect(result.vectors).toBe(0); expect(calls).toBe(0); expect(hits).toHaveLength(1);
    expect(locateMs).toBeLessThan(50); expect(process.memoryUsage().rss).toBeLessThan(1024 ** 3);
    console.info(JSON.stringify({ acceptance: "source-index-scale", files: result.files, buildMs, locateMs, rssBytes: process.memoryUsage().rss, vectors: result.vectors }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 180000);
