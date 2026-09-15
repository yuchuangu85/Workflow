import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Main-process tests must exercise the workspace sources under test, not ignored/stale package dist output.
const workspaceSource = (packageName: string) =>
  fileURLToPath(new URL(`../${packageName}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@jira/core-config": workspaceSource("core-config"),
      "@jira/task-core": workspaceSource("task-core"),
      "@jira/core-storage": workspaceSource("core-storage"),
      "@jira/jira-client": workspaceSource("jira-client"),
      "@jira/shared-ipc": workspaceSource("shared-ipc"),
    },
  },
  test: {
    environment: "node",
    // Real Python/Git acceptance tests run slower under V8 coverage instrumentation.
    testTimeout: 15_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary"],
      thresholds: { statements: 80, branches: 70, functions: 80, lines: 80 },
    },
  },
});
