import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// @jira/* 渲染层直接走源码（vite/vitest 编译 TS，避免依赖包 CJS dist 的 interop 问题）。
const mxAlias: Record<string, string> = {};
for (const p of [
  "shared-ipc",
  "shared-telemetry",
  "core-config",
  "core-storage",
  "jira-client",
  "skill-engine",
  "report-engine",
  "duplicate-detector",
  "task-core",
  "agent-runtime",
  "source-index",
  "llm-client",
  "mcp-client",
]) {
  mxAlias["@jira/" + p] = fileURLToPath(new URL("../" + p + "/src/index.ts", import.meta.url));
}

export default defineConfig({
  // Electron loads the production renderer with file://, so generated asset URLs
  // must stay relative to dist/index.html instead of resolving from /assets.
  base: "./",
  plugins: [react()],
  resolve: { alias: mxAlias },
  server: { port: 5173 },
  build: { outDir: "dist" },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./test/setup.ts"],
  },
});
