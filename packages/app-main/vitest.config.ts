import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Main-process tests must exercise the workspace sources under test, not ignored/stale package dist output.
const workspaceSource = (packageName: string) =>
  fileURLToPath(new URL(`../${packageName}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@mx/core-config": workspaceSource("core-config"),
      "@mx/shared-ipc": workspaceSource("shared-ipc"),
    },
  },
  test: {
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary"],
      thresholds: { statements: 0, branches: 0, functions: 0, lines: 0 },
    },
  },
});
