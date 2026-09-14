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
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary"],
      thresholds: { statements: 0, branches: 0, functions: 0, lines: 0 },
    },
  },
});
