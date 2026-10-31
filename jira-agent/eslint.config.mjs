import js from "@eslint/js";

export default [
  { ignores: ["download/**", ".worktrees/**", "node_modules/**", "skills/llm-anr/**"] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: "latest", sourceType: "module",
      globals: { process: "readonly", console: "readonly", Buffer: "readonly", URL: "readonly", fetch: "readonly", AbortController: "readonly", AbortSignal: "readonly", setTimeout: "readonly", clearTimeout: "readonly", structuredClone: "readonly", TextDecoder: "readonly" },
    },
  },
];
