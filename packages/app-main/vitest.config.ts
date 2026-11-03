import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Main-process tests must exercise the workspace sources under test, not ignored/stale package dist output.
const workspaceSource = (packageName: string) =>
  fileURLToPath(new URL(`../${packageName}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@jira/agent-runtime": workspaceSource("agent-runtime"),
      "@jira/core-config": workspaceSource("core-config"),
      "@jira/task-core": workspaceSource("task-core"),
      "@jira/core-storage": workspaceSource("core-storage"),
      "@jira/jira-client": workspaceSource("jira-client"),
      "@jira/llm-client": workspaceSource("llm-client"),
      "@jira/shared-ipc": workspaceSource("shared-ipc"),
    },
  },
  test: {
    environment: "node",
    // Main tests spawn real SDK/Skill/Git fixtures; avoid unbounded process/memory fan-out.
    maxWorkers: 4,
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
